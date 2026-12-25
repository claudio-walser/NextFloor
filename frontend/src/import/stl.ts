// Import of one floor from an STL model (CAD, SketchUp, Blender, OpenSCAD): the mesh is cut horizontally to find the walls, the
// spaces they close off become rooms along the wall centre lines, and vertical rays through the walls find doors and windows.
//
// Steps: parse (binary or ASCII) → metres with the plan's axes (x right, z down the plan, h up from the model's lowest point) →
// the wall band (the heights where a cut through the model is walls, not a slab) → a raster of the walls just under the ceiling,
// where lintels close the doors → the empty areas it leaves are the rooms, the wall cells are shared out between the rooms and the
// outside, so each room's outline runs along the middle of its walls → each room edge is probed for gaps in the wall: one from the
// floor up is a door, one higher up a window. The model needs closed solids (what CAD programs export); the floor is replaced, not merged.

import { emptyBuilding, newFloor, normalizeBuilding, uid, type Floor, type Opening, type Room, type Vec2 } from "../model.ts";

export interface StlReport {
  rooms: number;
  doors: number;
  windows: number;
  /** Wall height found between the floor and the ceiling (m). */
  height: number;
}

/** Triangles as a flat list: x, y, z of three corners each. */
export function parseStl(data: Uint8Array): Float32Array {
  if (data.length >= 84) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const n = view.getUint32(80, true);
    if (n > 0 && 84 + 50 * n === data.length) {
      const out = new Float32Array(n * 9);
      for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) out[i * 9 + k] = view.getFloat32(84 + i * 50 + 12 + k * 4, true);
      return out;
    }
  }
  const text = new TextDecoder().decode(data);
  if (!/^\s*solid/i.test(text)) throw new Error("stl_invalid");
  const num = "([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)";
  const re = new RegExp(`vertex\\s+${num}\\s+${num}\\s+${num}`, "g");
  const values: number[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) values.push(Number(m[1]), Number(m[2]), Number(m[3]));
  const usable = values.length - (values.length % 9);
  if (!usable) throw new Error("stl_empty");
  return Float32Array.from(values.slice(0, usable));
}

/** Metres per model unit: the one that makes the model's height a storey (OpenSCAD and CAD exports are mostly millimetres). */
export function unitOf(height: number, footprint: number): number {
  const units = [0.001, 1, 0.01, 0.0254];
  return units.find((u) => height * u >= 1.8 && height * u <= 8) ?? units.find((u) => footprint * u >= 3 && footprint * u <= 200) ?? 1;
}

/** The mesh in plan coordinates: [x, z, h] per corner, h from the lowest point up. */
function toPlan(raw: Float32Array): Float64Array {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < raw.length; i++) {
    const a = i % 3;
    if (raw[i] < min[a]) min[a] = raw[i];
    if (raw[i] > max[a]) max[a] = raw[i];
  }
  const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  // Z up as STL has it; when y is clearly the flattest axis and z is not, the model was exported with Y up (glTF habits)
  const yUp = ext[1] < ext[0] && ext[1] < ext[2] * 0.8;
  const u = unitOf(yUp ? ext[1] : ext[2], Math.max(ext[0], yUp ? ext[2] : ext[1]));
  const out = new Float64Array(raw.length);
  for (let i = 0; i < raw.length; i += 3) {
    out[i] = raw[i] * u;
    // the plan's z runs down the drawing: mirrored y with Z up; with Y up the model's z already points towards the viewer
    out[i + 1] = yUp ? raw[i + 2] * u : -raw[i + 1] * u;
    out[i + 2] = ((yUp ? raw[i + 1] : raw[i + 2]) - (yUp ? min[1] : min[2])) * u;
  }
  return out;
}

type Seg = [number, number, number, number];

/** Where the triangles cross the height h: segments oriented so that the solid is on one side (the same side for all). */
function slice(m: Float64Array, h: number): Seg[] {
  const segs: Seg[] = [];
  for (let i = 0; i < m.length; i += 9) {
    const hs = [m[i + 2] - h, m[i + 5] - h, m[i + 8] - h];
    if ((hs[0] > 0 && hs[1] > 0 && hs[2] > 0) || (hs[0] <= 0 && hs[1] <= 0 && hs[2] <= 0)) continue;
    const pts: number[] = [];
    for (let k = 0; k < 3; k++) {
      const j = (k + 1) % 3;
      if (hs[k] > 0 !== hs[j] > 0) {
        // always from the lower corner: the two triangles sharing an edge then get exactly the same point, and the rows fill right
        const [lo, hi] = hs[k] < hs[j] ? [k, j] : [j, k];
        const t = hs[lo] / (hs[lo] - hs[hi]);
        pts.push(m[i + lo * 3] + t * (m[i + hi * 3] - m[i + lo * 3]), m[i + lo * 3 + 1] + t * (m[i + hi * 3 + 1] - m[i + lo * 3 + 1]));
      }
    }
    if (pts.length !== 4) continue;
    // the face normal's horizontal part decides the direction: up × normal runs along the cut with the solid on its left
    const [ax, ay, az] = [m[i + 3] - m[i], m[i + 4] - m[i + 1], m[i + 5] - m[i + 2]];
    const [bx, by, bz] = [m[i + 6] - m[i], m[i + 7] - m[i + 1], m[i + 8] - m[i + 2]];
    const nx = ay * bz - az * by;
    const ny = az * bx - ax * bz;
    const along = (pts[2] - pts[0]) * -ny + (pts[3] - pts[1]) * nx;
    segs.push(along >= 0 ? [pts[0], pts[1], pts[2], pts[3]] : [pts[2], pts[3], pts[0], pts[1]]);
  }
  return segs;
}

/** Area of the solid in a cut (m²). */
const cutArea = (segs: readonly Seg[]): number => Math.abs(segs.reduce((s, [ax, ay, bx, by]) => s + ax * by - ay * bx, 0) / 2);

/** The heights of the walls: from the top of the floor slab to the underside of the ceiling (the longest run of thin cuts). */
export function wallBand(m: Float64Array): { floor: number; ceiling: number } {
  let top = 0;
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.length; i += 3) {
    top = Math.max(top, m[i + 2]);
    box[0] = Math.min(box[0], m[i]);
    box[1] = Math.min(box[1], m[i + 1]);
    box[2] = Math.max(box[2], m[i]);
    box[3] = Math.max(box[3], m[i + 1]);
  }
  const footprint = (box[2] - box[0]) * (box[3] - box[1]);
  const step = 0.02;
  let best: [number, number] | null = null;
  let start: number | null = null;
  for (let h = step / 2; h < top + step; h += step) {
    const a = h < top ? cutArea(slice(m, h)) : 0;
    // a slab covers most of the footprint, a cut through the walls only a small part of it
    const wall = a > footprint * 0.003 && a < footprint * 0.5;
    if (wall && start === null) start = h;
    if (!wall && start !== null) {
      if (!best || h - start > best[1] - best[0]) best = [start, h - step];
      start = null;
    }
  }
  if (!best || best[1] - best[0] < 1.5) throw new Error("stl_no_walls");
  return { floor: Math.max(0, best[0] - step / 2), ceiling: Math.min(top, best[1] + step / 2) };
}

interface Grid {
  x0: number;
  z0: number;
  cell: number;
  w: number;
  h: number;
}

/**
 * The cells (1) where a cut at height h is solid: in each row, where the oriented outline crossings wind around (non-zero, so that
 * overlapping solids, as SketchUp or Blender export them, count once); only the outline itself where the mesh is open.
 */
function cutMask(m: Float64Array, grid: Grid, h: number): Uint8Array {
  const { cell } = grid;
  const mask = new Uint8Array(grid.w * grid.h);
  const segs = slice(m, h);
  const rows: [number, number][][] = Array.from({ length: grid.h }, () => []);
  for (const [ax, az, bx, bz] of segs) {
    const [lo, hi] = az < bz ? [az, bz] : [bz, az];
    const dir = bz > az ? 1 : -1;
    for (let r = Math.max(0, Math.ceil((lo - grid.z0) / cell - 0.5)); r < grid.h; r++) {
      const z = grid.z0 + (r + 0.5) * cell;
      if (z >= hi) break;
      rows[r].push([ax + ((z - az) / (bz - az)) * (bx - ax), dir]);
    }
  }
  let open = false;
  rows.forEach((xs, r) => {
    if (!xs.length) return;
    if (xs.reduce((sum, [, d]) => sum + d, 0) !== 0) {
      open = true;
      return;
    }
    xs.sort((p, q) => p[0] - q[0]);
    let wind = 0;
    for (let k = 0; k + 1 < xs.length; k++) {
      wind += xs[k][1];
      if (!wind) continue;
      const c0 = Math.max(0, Math.ceil((xs[k][0] - grid.x0) / cell - 0.5));
      const c1 = Math.min(grid.w - 1, Math.floor((xs[k + 1][0] - grid.x0) / cell - 0.5));
      if (c1 >= c0) mask.fill(1, r * grid.w + c0, r * grid.w + c1 + 1);
    }
  });
  // walls drawn as single faces: the outline itself
  if (open)
    for (const [ax, az, bx, bz] of segs) {
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / (cell / 2)));
      for (let k = 0; k <= n; k++) {
        const c = Math.floor((ax + ((bx - ax) * k) / n - grid.x0) / cell);
        const r = Math.floor((az + ((bz - az) * k) / n - grid.z0) / cell);
        if (c >= 0 && r >= 0 && c < grid.w && r < grid.h) mask[r * grid.w + c] = 1;
      }
    }
  return mask;
}

/** Distance of every cell to the nearest cell that is not in the mask, in cells (chamfer 3-4, close to the true distance). */
function inside(grid: Grid, mask: Uint8Array): Float32Array {
  const { w, h } = grid;
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? 1e9 : 0;
  const at = (r: number, c: number) => (r < 0 || c < 0 || r >= h || c >= w ? 0 : d[r * w + c]);
  for (let r = 0; r < h; r++)
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      if (d[i]) d[i] = Math.min(d[i], at(r, c - 1) + 3, at(r - 1, c) + 3, at(r - 1, c - 1) + 4, at(r - 1, c + 1) + 4);
    }
  for (let r = h - 1; r >= 0; r--)
    for (let c = w - 1; c >= 0; c--) {
      const i = r * w + c;
      if (d[i]) d[i] = Math.min(d[i], at(r, c + 1) + 3, at(r + 1, c) + 3, at(r + 1, c + 1) + 4, at(r + 1, c - 1) + 4);
    }
  for (let i = 0; i < w * h; i++) d[i] /= 3;
  return d;
}

/** Solid blocks thicker than any wall (a stair, a chimney breast) taken out: everything within `half` of a point deeper inside than that. */
function dropThick(grid: Grid, mask: Uint8Array, half: number): void {
  const r = half / grid.cell;
  const depth = inside(grid, mask);
  const core = new Uint8Array(mask.length);
  let any = false;
  for (let i = 0; i < mask.length; i++) if (depth[i] > r) (core[i] = 1), (any = true);
  if (!any) return;
  // the core grown back by the same distance: the block as it was, walls joining it keep what is beyond
  const notCore = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) notCore[i] = core[i] ? 0 : 1;
  const away = inside(grid, notCore);
  for (let i = 0; i < mask.length; i++) if (mask[i] && away[i] <= r + 1) mask[i] = 0;
}

/**
 * The walls as cells (1 = wall). A wall is solid low down at two heights (0.3 and 1.2 m), so stairs and other things that only fill one height are
 * not walls; a door or a window that reaches below the upper of the two heights leaves a gap there, which is closed again where a
 * lintel spans it: solid just under the ceiling, between two wall ends in one row or column, and no deeper than a wall.
 */
function wallRaster(m: Float64Array, band: { floor: number; ceiling: number }): { grid: Grid; wall: Uint8Array } {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.length; i += 3) {
    box[0] = Math.min(box[0], m[i]);
    box[1] = Math.min(box[1], m[i + 1]);
    box[2] = Math.max(box[2], m[i]);
    box[3] = Math.max(box[3], m[i + 1]);
  }
  // room around the model, wider than the necks splitNecks looks for, so that the outside stays one piece there
  const pad = 1.5;
  const span = (box[2] - box[0] + 2 * pad) * (box[3] - box[1] + 2 * pad);
  const cell = Math.max(0.02, Math.sqrt(span / 3e6));
  const grid: Grid = { x0: box[0] - pad, z0: box[1] - pad, cell, w: Math.ceil((box[2] - box[0] + 2 * pad) / cell), h: Math.ceil((box[3] - box[1] + 2 * pad) / cell) };
  const { w, h } = grid;
  const height = band.ceiling - band.floor;
  const wall = cutMask(m, grid, band.floor + Math.min(0.3, height * 0.15));
  // 1.2 m: above the parapets of a balcony or a stair
  const mid = cutMask(m, grid, band.floor + Math.min(1.2, height * 0.5));
  for (let i = 0; i < wall.length; i++) wall[i] &= mid[i];
  dropThick(grid, wall, 0.3);
  const top = new Uint8Array(w * h);
  const from = band.floor + height * 0.75;
  for (let hgt = from; hgt <= band.ceiling - 0.03 || hgt === from; hgt += 0.04) {
    const cut = cutMask(m, grid, hgt);
    for (let i = 0; i < top.length; i++) top[i] |= cut[i];
  }
  // lintels: in each row (and column) the gaps between two wall cells that are solid under the ceiling all along
  const maxGap = Math.round(3.2 / cell);
  // a door in a wall too low for a lintel (a knee wall under the roof, which the model leaves out) is closed up to this width
  const maxLowGap = Math.round(1.5 / cell);
  const maxDepth = Math.round(0.5 / cell);
  const lintel = new Uint8Array(w * h);
  const over = (i: number) => top[i] && !wall[i];
  const depthAt = (i: number, step: number, count: number, pos: (i: number) => number): number => {
    // how far the lintel-only cells reach across the gap, both ways from cell i
    let n = 1;
    for (let j = i - step, k = pos(i) - 1; k >= 0 && over(j) && n <= maxDepth; j -= step, k--) n++;
    for (let j = i + step, k = pos(i) + 1; k < count && over(j) && n <= maxDepth; j += step, k++) n++;
    return n;
  };
  const scan = (lines: number, length: number, index: (line: number, k: number) => number, across: number, acrossCount: number, acrossPos: (i: number) => number) => {
    for (let line = 0; line < lines; line++) {
      let k = 0;
      while (k < length) {
        if (!wall[index(line, k)]) {
          k++;
          continue;
        }
        let e = k + 1;
        while (e < length && !wall[index(line, e)]) e++;
        const gap = e - k - 1;
        if (e < length && gap > 0 && gap <= maxGap) {
          let ok = true;
          for (let j = k + 1; j < e && ok; j++) ok = !!over(index(line, j));
          const low = gap <= maxLowGap && !top[index(line, k)] && !top[index(line, e)];
          if ((ok && depthAt(index(line, (k + e) >> 1), across, acrossCount, acrossPos) <= maxDepth) || low) for (let j = k + 1; j < e; j++) lintel[index(line, j)] = 1;
        }
        k = e;
      }
    }
  };
  scan(h, w, (r, c) => r * w + c, w, h, (i) => (i / w) | 0);
  scan(w, h, (c, r) => r * w + c, 1, w, (i) => i % w);
  for (let i = 0; i < wall.length; i++) wall[i] |= lintel[i];
  return { grid, wall };
}

/**
 * An opening in an outer wall that the model leaves empty up to the ceiling (a front door or a glass front not modelled) joins a room
 * to the outside. Where the outside narrows to at most 1.3 m before it widens again, the space behind becomes a room of its own:
 * the outside shrunk by half that width falls apart there, and each part grows back to the cells nearest to it.
 */
function splitNecks(grid: Grid, label: Int32Array, depth: Float32Array, rooms: number, minCells: number): number {
  const { w, h } = grid;
  const half = 0.65 / grid.cell;
  const part = new Int32Array(w * h).fill(-1);
  let parts = 0;
  const queue: number[] = [];
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== 0 || depth[i] <= half || part[i] !== -1) continue;
    part[i] = parts;
    const cells = [i];
    for (let head = 0; head < cells.length; head++) {
      const k = cells[head];
      const c = k % w;
      for (const j of [c > 0 ? k - 1 : -1, c < w - 1 ? k + 1 : -1, k - w, k + w])
        if (j >= 0 && j < w * h && part[j] === -1 && label[j] === 0 && depth[j] > half) {
          part[j] = parts;
          cells.push(j);
        }
    }
    for (const k of cells) queue.push(k);
    parts++;
  }
  if (parts < 2) return rooms;
  // grown back through the rest of the outside, nearest part first
  for (let head = 0; head < queue.length; head++) {
    const k = queue[head];
    const c = k % w;
    for (const j of [c > 0 ? k - 1 : -1, c < w - 1 ? k + 1 : -1, k - w, k + w, c > 0 ? k - w - 1 : -1, c < w - 1 ? k - w + 1 : -1, c > 0 ? k + w - 1 : -1, c < w - 1 ? k + w + 1 : -1])
      if (j >= 0 && j < w * h && part[j] === -1 && label[j] === 0) {
        part[j] = part[k];
        queue.push(j);
      }
  }
  // the parts reaching the model's edge stay the outside; the others big enough are rooms
  const outer = new Set<number>();
  for (let c = 0; c < w; c++) outer.add(part[c]).add(part[(h - 1) * w + c]);
  for (let r = 0; r < h; r++) outer.add(part[r * w]).add(part[r * w + w - 1]);
  const size = new Map<number, number>();
  for (let i = 0; i < w * h; i++) if (part[i] >= 0 && !outer.has(part[i])) size.set(part[i], (size.get(part[i]) ?? 0) + 1);
  const id = new Map<number, number>();
  for (const [k, n] of size) if (n >= minCells) id.set(k, ++rooms);
  for (let i = 0; i < w * h; i++) if (id.has(part[i])) label[i] = id.get(part[i])!;
  return rooms;
}

/** The regions within `reach` cells of a set of cells, going through what belongs to none. */
function regionsNear(grid: Grid, label: Int32Array, cells: number[], reach: number): Set<number> {
  const { w, h } = grid;
  const dist = new Map<number, number>(cells.map((c) => [c, 0]));
  const queue = [...cells];
  const found = new Set<number>();
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head];
    const d = dist.get(i)!;
    if (d >= reach) continue;
    const c = i % w;
    for (const j of [c > 0 ? i - 1 : -1, c < w - 1 ? i + 1 : -1, i - w, i + w]) {
      if (j < 0 || j >= w * h || dist.has(j)) continue;
      if (label[j] >= 0) found.add(label[j]);
      else {
        dist.set(j, d + 1);
        queue.push(j);
      }
    }
  }
  return found;
}

/** How much of the convex hull of some cells they leave empty (in cells). */
function hullGap(grid: Grid, cells: number[]): number {
  const { w } = grid;
  const rows = new Map<number, [number, number]>();
  for (const i of cells) {
    const [r, c] = [(i / w) | 0, i % w];
    const e = rows.get(r);
    if (!e) rows.set(r, [c, c]);
    else (e[0] = Math.min(e[0], c)), (e[1] = Math.max(e[1], c));
  }
  const pts: Vec2[] = [];
  for (const [r, [a, b]] of rows) pts.push([a, r], [b + 1, r], [a, r + 1], [b + 1, r + 1]);
  pts.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const cross = (o: Vec2, a: Vec2, b: Vec2) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = (list: Vec2[]) => {
    const out: Vec2[] = [];
    for (const p of list) {
      while (out.length >= 2 && cross(out[out.length - 2], out[out.length - 1], p) <= 0) out.pop();
      out.push(p);
    }
    return out.slice(0, -1);
  };
  const hull = [...half(pts), ...half([...pts].reverse())];
  return Math.abs(polyArea(hull)) - cells.length;
}

/** Each cell's region: 0 outside, 1… a room. The empty areas closed off by walls are the rooms; then every wall cell goes to the nearest region. */
function regions(grid: Grid, wall: Uint8Array): { label: Int32Array; rooms: number } {
  const { w, h } = grid;
  const label = new Int32Array(w * h).fill(-1);
  const minCells = 1.0 / (grid.cell * grid.cell); // smaller than 1 m²: a shaft or a gap, part of the wall
  let rooms = 0;
  const fill = (seed: number, id: number): number[] => {
    const cells = [seed];
    label[seed] = id;
    let head = 0;
    while (head < cells.length) {
      const i = cells[head++];
      const c = i % w;
      for (const j of [c > 0 ? i - 1 : -1, c < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j >= 0 && j < w * h && label[j] === -1 && !wall[j]) {
          label[j] = id;
          cells.push(j);
        }
      }
    }
    return cells;
  };
  fill(0, 0);
  // the empty areas: a room when it is big and wide enough, else a pocket (a hollow in the wall, a shaft, an insulation gap)
  const depth = inside(grid, Uint8Array.from(wall, (v) => (v ? 0 : 1)));
  const pockets: number[][] = [];
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== -1 || wall[i]) continue;
    const cells = fill(i, rooms + 1);
    const deepest = cells.reduce((m, j) => Math.max(m, depth[j]), 0) * grid.cell;
    if (cells.length >= minCells && deepest >= 0.3) rooms++;
    else {
      // set aside (not -1 yet, or the scan would find the same pocket again at each of its cells)
      for (const j of cells) label[j] = -2;
      if (deepest >= 0.1) pockets.push(cells);
    }
  }
  for (let i = 0; i < w * h; i++) if (label[i] === -2) label[i] = -1;
  rooms = splitNecks(grid, label, depth, rooms, minCells);
  // a hollow left between walls (behind a corner cut off at an angle, a shaft) belongs to one of the rooms around it, the one it
  // rounds off best: whose outline stays closest to its convex hull with it, so the walls keep their lines
  const owned = new Map<number, number[]>();
  const gapOf = new Map<number, number>();
  const cellsOf = (id: number): number[] => {
    let own = owned.get(id);
    if (!own) {
      own = [];
      for (let j = 0; j < w * h; j++) if (label[j] === id) own.push(j);
      owned.set(id, own);
    }
    return own;
  };
  const choices = pockets.map((cells) => {
    const rooms = [...regionsNear(grid, label, cells, Math.round(0.6 / grid.cell))].filter((id) => id > 0);
    if (!rooms.length) return 0;
    const loss = (id: number) => {
      const own = cellsOf(id);
      if (!gapOf.has(id)) gapOf.set(id, hullGap(grid, own));
      return hullGap(grid, own.concat(cells)) - gapOf.get(id)!;
    };
    return rooms.length === 1 ? rooms[0] : rooms.map((id) => [id, loss(id)]).sort((a, b) => a[1] - b[1])[0][0];
  });
  pockets.forEach((cells, k) => {
    if (choices[k]) for (const j of cells) label[j] = choices[k];
  });
  // wall cells (and the small pockets) to the nearest region by true distance (two sweeps carrying the offset to the nearest region
  // cell): the boundary between two regions runs along the middle of the wall, slanted walls included
  const dx = new Int16Array(w * h);
  const dz = new Int16Array(w * h);
  for (let i = 0; i < w * h; i++) if (label[i] < 0) dx[i] = dz[i] = 30000;
  const take = (i: number, j: number, ox: number, oz: number) => {
    if (label[j] < 0 && dx[j] === 30000) return;
    const nx = dx[j] + ox;
    const nz = dz[j] + oz;
    if (nx * nx + nz * nz < dx[i] * dx[i] + dz[i] * dz[i]) {
      dx[i] = nx;
      dz[i] = nz;
      label[i] = label[j];
    }
  };
  const open = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) open[i] = label[i] < 0 ? 1 : 0;
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const i = r * w + c;
      if (!open[i]) continue;
      if (c > 0) take(i, i - 1, 1, 0);
      if (r > 0) {
        take(i, i - w, 0, 1);
        if (c > 0) take(i, i - w - 1, 1, 1);
        if (c < w - 1) take(i, i - w + 1, -1, 1);
      }
    }
    for (let c = w - 1; c >= 0; c--) if (open[r * w + c] && c < w - 1) take(r * w + c, r * w + c + 1, -1, 0);
  }
  for (let r = h - 1; r >= 0; r--) {
    for (let c = w - 1; c >= 0; c--) {
      const i = r * w + c;
      if (!open[i]) continue;
      if (c < w - 1) take(i, i + 1, -1, 0);
      if (r < h - 1) {
        take(i, i + w, 0, -1);
        if (c < w - 1) take(i, i + w + 1, -1, -1);
        if (c > 0) take(i, i + w - 1, 1, -1);
      }
    }
    for (let c = 0; c < w; c++) if (open[r * w + c] && c > 0) take(r * w + c, r * w + c - 1, 1, 0);
  }
  return { label, rooms };
}

/** The outer boundary of a region as cell corners (grid units), interior on the left. */
function trace(grid: Grid, label: Int32Array, id: number): Vec2[] {
  const { w, h } = grid;
  const W = w + 1;
  const next = new Map<number, number[]>();
  const add = (a: number, b: number) => {
    const list = next.get(a);
    if (list) list.push(b);
    else next.set(a, [b]);
  };
  const at = (r: number, c: number) => (r >= 0 && c >= 0 && r < h && c < w ? label[r * w + c] : -2);
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      if (label[r * w + c] !== id) continue;
      if (at(r - 1, c) !== id) add(r * W + c + 1, r * W + c); // top, right to left
      if (at(r, c - 1) !== id) add(r * W + c, (r + 1) * W + c); // left, downwards
      if (at(r + 1, c) !== id) add((r + 1) * W + c, (r + 1) * W + c + 1); // bottom, left to right
      if (at(r, c + 1) !== id) add((r + 1) * W + c + 1, r * W + c + 1); // right, upwards
    }
  }
  let best: Vec2[] = [];
  let bestArea = 0;
  while (next.size) {
    const [first] = next.keys();
    const loop: Vec2[] = [];
    let v = first;
    let dir: [number, number] | null = null;
    for (;;) {
      const outs = next.get(v);
      if (!outs?.length) break;
      // where two cells touch only at a corner, keep to the left turn: the loops stay apart
      let k = 0;
      if (outs.length > 1 && dir) {
        const turn = (o: number) => dir![0] * ((o / W | 0) - (v / W | 0)) - dir![1] * ((o % W) - (v % W));
        k = turn(outs[1]) < turn(outs[0]) ? 1 : 0;
      }
      const o = outs.splice(k, 1)[0];
      if (!outs.length) next.delete(v);
      loop.push([v % W, (v / W) | 0]);
      dir = [(o % W) - (v % W), ((o / W) | 0) - ((v / W) | 0)];
      v = o;
      if (v === first) break;
    }
    const area = Math.abs(polyArea(loop));
    if (area > bestArea) [best, bestArea] = [loop, area];
  }
  return best;
}

const polyArea = (p: readonly Vec2[]): number => p.reduce((s, a, i) => s + a[0] * p[(i + 1) % p.length][1] - a[1] * p[(i + 1) % p.length][0], 0) / 2;

function distToSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
  const len2 = dx * dx + dz * dz;
  const t = len2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dz);
}

/** Douglas-Peucker on an open chain of a ring (indices from..to, wrapping): the indices kept, `from` included, `to` not. */
function keepChain(ring: Vec2[], from: number, to: number, tol: number): number[] {
  const n = ring.length;
  const count = (to - from + n) % n;
  if (count < 2) return [from];
  let [far, at] = [0, -1];
  for (let k = 1; k < count; k++) {
    const i = (from + k) % n;
    const d = distToSegment(ring[i], ring[from], ring[to]);
    if (d > far) [far, at] = [d, i];
  }
  if (far <= tol) return [from];
  return [...keepChain(ring, from, at, tol), ...keepChain(ring, at, to, tol)];
}

/** The corners Douglas-Peucker keeps of a closed outline (indices), split at two far corners. */
function keepRing(ring: Vec2[], tol: number): number[] {
  if (ring.length < 4) return ring.map((_, i) => i);
  let [far, at] = [0, 0];
  ring.forEach((p, i) => {
    const d = Math.hypot(p[0] - ring[0][0], p[1] - ring[0][1]);
    if (d > far) [far, at] = [d, i];
  });
  return [...keepChain(ring, 0, at, tol), ...keepChain(ring, at, 0, tol)];
}

/** A closed outline with the staircase of the raster straightened. */
export function simplifyRing(ring: Vec2[], tol: number): Vec2[] {
  return keepRing(ring, tol).map((i) => ring[i]);
}

/**
 * The outline from the edges Douglas-Peucker found, each laid as the line that fits all the raster points along it best (straightened
 * to the axes when within a few degrees), the corners where neighbouring lines meet: exact where the kept points are a step off.
 */
function fitRing(ring: Vec2[], keep: number[], trim: number): Vec2[] {
  const n = ring.length;
  const tan = Math.tan((4 * Math.PI) / 180);
  const lines = keep.map((from, k) => {
    const to = keep[(k + 1) % keep.length];
    const count = (to - from + n) % n || n;
    const all: Vec2[] = [];
    for (let j = 0; j <= count; j++) all.push(ring[(from + j) % n]);
    // the raster points near the corners belong half to the next edge: left out where the edge is long enough
    const inner = all.filter((p) => Math.hypot(p[0] - all[0][0], p[1] - all[0][1]) > trim && Math.hypot(p[0] - all[all.length - 1][0], p[1] - all[all.length - 1][1]) > trim);
    const pts = inner.length >= 2 ? inner : all;
    const cx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
    const cz = pts.reduce((s, p) => s + p[1], 0) / pts.length;
    let [sxx, szz, sxz] = [0, 0, 0];
    for (const [x, z] of pts) (sxx += (x - cx) ** 2), (szz += (z - cz) ** 2), (sxz += (x - cx) * (z - cz));
    const angle = 0.5 * Math.atan2(2 * sxz, sxx - szz);
    let d: Vec2 = [Math.cos(angle), Math.sin(angle)];
    if (Math.abs(d[1]) <= Math.abs(d[0]) * tan) d = [1, 0];
    else if (Math.abs(d[0]) <= Math.abs(d[1]) * tan) d = [0, 1];
    return { c: [cx, cz] as Vec2, d };
  });
  return keep.map((i, k) => {
    const [a, b] = [lines[(k - 1 + lines.length) % lines.length], lines[k]];
    const den = a.d[0] * b.d[1] - a.d[1] * b.d[0];
    // nearly parallel neighbours (a small step): the kept point, put on the line of the edge it starts
    if (Math.abs(den) < Math.sin((10 * Math.PI) / 180)) {
      const t = (ring[i][0] - b.c[0]) * b.d[0] + (ring[i][1] - b.c[1]) * b.d[1];
      return [b.c[0] + b.d[0] * t, b.c[1] + b.d[1] * t] as Vec2;
    }
    const t = ((b.c[0] - a.c[0]) * b.d[1] - (b.c[1] - a.c[1]) * b.d[0]) / den;
    const x: Vec2 = [a.c[0] + a.d[0] * t, a.c[1] + a.d[1] * t];
    return Math.hypot(x[0] - ring[i][0], x[1] - ring[i][1]) > 0.5 ? ring[i] : x;
  });
}

/** Edges within a few degrees of the axes made exactly straight (CAD walls are mostly square to each other). */
function squareUp(ring: Vec2[]): Vec2[] {
  const out = ring.map((p): Vec2 => [p[0], p[1]]);
  const tan = Math.tan((4 * Math.PI) / 180);
  for (let i = 0; i < out.length; i++) {
    const [a, b] = [out[i], out[(i + 1) % out.length]];
    const [dx, dz] = [Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1])];
    if (dz <= dx * tan) a[1] = b[1] = (a[1] + b[1]) / 2;
    else if (dx <= dz * tan) a[0] = b[0] = (a[0] + b[0]) / 2;
  }
  return out;
}

/**
 * Where three regions meet (a wall joining another), the raster leaves a few short edges, some of them slanted: such a run between two
 * long edges is replaced by the corner where the long edges meet, when that corner is close by. Short square steps (a niche) stay.
 */
export function cutCorners(ring: Vec2[], max = 0.3): Vec2[] {
  let out = ring.map((p): Vec2 => [p[0], p[1]]);
  const len = (a: Vec2, b: Vec2) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const slanted = (a: Vec2, b: Vec2) => Math.abs(b[0] - a[0]) >= 0.005 && Math.abs(b[1] - a[1]) >= 0.005;
  for (let guard = 0; guard < 100 && out.length > 3; guard++) {
    const n = out.length;
    const long = out.map((a, i) => len(a, out[(i + 1) % n]) >= max);
    const first = long.indexOf(true);
    if (first < 0) break;
    let done = false;
    // from each long edge to the next one: the short edges in between
    for (let k = 0; k < n && !done; k++) {
      const i = (first + k) % n;
      if (!long[i]) continue;
      let j = (i + 1) % n;
      const chain: number[] = [];
      while (!long[j] && chain.length < n) chain.push(j), (j = (j + 1) % n);
      if (!chain.length || j === i || !chain.some((c) => slanted(out[c], out[(c + 1) % n]))) continue;
      const [p, a, b, q] = [out[i], out[(i + 1) % n], out[j], out[(j + 1) % n]];
      const [d1, d2]: Vec2[] = [[a[0] - p[0], a[1] - p[1]], [q[0] - b[0], q[1] - b[1]]];
      const den = d1[0] * d2[1] - d1[1] * d2[0];
      if (Math.abs(den) < 1e-9 * len(p, a) * len(b, q)) continue;
      const t = ((b[0] - p[0]) * d2[1] - (b[1] - p[1]) * d2[0]) / den;
      const x: Vec2 = [p[0] + d1[0] * t, p[1] + d1[1] * t];
      const gone = [(i + 1) % n, ...chain.slice(1), j].filter((v, idx, all) => all.indexOf(v) === idx);
      if (gone.some((v) => len(x, out[v]) > max * 1.5)) continue;
      // the corner takes the place of the run's first point, the rest of the run goes
      const drop = new Set(gone.slice(1));
      out = out.map((v, idx) => (idx === (i + 1) % n ? x : v)).filter((_, idx) => !drop.has(idx));
      done = true;
    }
    if (!done) break;
  }
  return out;
}

/**
 * Walls of different thickness leave the centre lines of neighbouring rooms a few centimetres apart: the straight edges of all rooms
 * (along x or z) that lie that close together are put on one line, weighted by their length, so that rooms meet without gaps.
 */
export function alignWalls(rings: Vec2[][], gap = 0.05, span = 0.15): void {
  for (const axis of [0, 1]) {
    const edges: { v: number; w: number; refs: [number, number][] }[] = [];
    rings.forEach((ring, r) =>
      ring.forEach((a, i) => {
        const b = ring[(i + 1) % ring.length];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        if (len > 0 && Math.abs(a[axis] - b[axis]) < 1e-9) edges.push({ v: a[axis], w: len, refs: [[r, i], [r, (i + 1) % ring.length]] });
      }),
    );
    edges.sort((p, q) => p.v - q.v);
    // groups of values with small steps between them, cut at the biggest step where a group grows too wide
    const groups: (typeof edges)[] = [];
    for (const e of edges) {
      const g = groups[groups.length - 1];
      if (g && e.v - g[g.length - 1].v <= gap) g.push(e);
      else groups.push([e]);
    }
    const split = (g: typeof edges): (typeof edges)[] => {
      if (g.length < 2 || g[g.length - 1].v - g[0].v <= span) return [g];
      let at = 1;
      for (let k = 1; k < g.length; k++) if (g[k].v - g[k - 1].v > g[at].v - g[at - 1].v) at = k;
      return [...split(g.slice(0, at)), ...split(g.slice(at))];
    };
    for (const g of groups.flatMap(split)) {
      const v = g.reduce((s, e) => s + e.v * e.w, 0) / g.reduce((s, e) => s + e.w, 0);
      for (const e of g) for (const [r, i] of e.refs) rings[r][i][axis] = v;
    }
  }
}

/**
 * A short slanted edge between two parallel straight ones (two walls a little offset) becomes a square step; the step goes where
 * a corner of a neighbouring room is, which is where the wall between them meets this one.
 */
export function squareSteps(rings: Vec2[][], max = 0.3): void {
  const axisOf = (a: Vec2, b: Vec2) => (Math.abs(a[1] - b[1]) < 1e-6 ? 0 : Math.abs(a[0] - b[0]) < 1e-6 ? 1 : -1);
  rings.forEach((ring, r) => {
    for (let i = 0; i < ring.length; i++) {
      const n = ring.length;
      const [p, a, b, q] = [ring[(i - 1 + n) % n], ring[i], ring[(i + 1) % n], ring[(i + 2) % n]];
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) >= max || axisOf(a, b) !== -1) continue;
      const near = (c: Vec2) => Math.min(Infinity, ...rings.flatMap((o, k) => (k === r ? [] : o.map((v) => Math.hypot(v[0] - c[0], v[1] - c[1])))));
      const options: Vec2[] = [[b[0], a[1]], [a[0], b[1]]];
      const along = axisOf(p, a);
      let pick: Vec2;
      if (along !== -1 && along === axisOf(b, q)) {
        // along x (0): the step runs in z at the x of one end; along z (1): in x at the z of one end
        if (along === 1) options.reverse();
        pick = near(options[1]) < near(options[0]) ? options[1] : options[0];
      } else {
        // next to a slanted edge: only where the neighbouring room already has its corner exactly there
        const hit = options.find((c) => near(c) <= 0.02);
        if (!hit) continue;
        pick = hit;
      }
      ring.splice(i + 1, 0, pick);
      i++;
    }
  });
}

/** Repeated corners, corners in the middle of a straight edge and tiny spikes taken out. */
export function tidyRing(ring: Vec2[]): Vec2[] {
  let out = ring.filter((p, i) => {
    const q = ring[(i + 1) % ring.length];
    return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.005;
  });
  for (let changed = true; changed && out.length > 3; ) {
    changed = false;
    for (let i = 0; i < out.length; i++) {
      const [a, b, c] = [out[(i - 1 + out.length) % out.length], out[i], out[(i + 1) % out.length]];
      const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
      // on the line between its neighbours, or a tiny spike between two short edges (where three rooms met at an angle)
      const [l1, l2] = [Math.hypot(b[0] - a[0], b[1] - a[1]), Math.hypot(c[0] - b[0], c[1] - b[1])];
      const square = Math.abs((b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])) < 0.2 * l1 * l2;
      const spike = !square && Math.abs(cross) / 2 < 0.015 && l1 < 0.3 && l2 < 0.3;
      if (spike || Math.abs(cross) <= 0.005 * Math.hypot(c[0] - a[0], c[1] - a[1])) {
        out = out.filter((_, k) => k !== i);
        changed = true;
        break;
      }
    }
  }
  return out;
}

/** Corners of different rooms closer than `tol` become one corner (the nearest of each room), so that shared walls meet. */
function weld(rings: Vec2[][], tol: number): void {
  rings.forEach((ring, r) =>
    ring.forEach((p) => {
      const group: Vec2[] = [p];
      rings.forEach((other, o) => {
        if (o === r) return;
        let best: Vec2 | null = null;
        let bestD = tol;
        for (const q of other) {
          const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
          if (d <= bestD) [best, bestD] = [q, d];
        }
        if (best) group.push(best);
      });
      if (group.length < 2) return;
      const x = group.reduce((s, q) => s + q[0], 0) / group.length;
      const z = group.reduce((s, q) => s + q[1], 0) / group.length;
      for (const q of group) [q[0], q[1]] = [x, z];
    }),
  );
}

/** Triangles by the cells of a coarse grid they cover, for vertical rays. */
class RayIndex {
  private readonly cells = new Map<number, number[]>();
  private readonly size = 0.5;
  private readonly m: Float64Array;
  constructor(m: Float64Array) {
    this.m = m;
    for (let i = 0; i < m.length; i += 9) {
      const xs = [m[i], m[i + 3], m[i + 6]];
      const zs = [m[i + 1], m[i + 4], m[i + 7]];
      // a vertical face cannot be hit by a vertical ray
      if (Math.abs((xs[1] - xs[0]) * (zs[2] - zs[0]) - (xs[2] - xs[0]) * (zs[1] - zs[0])) < 1e-12) continue;
      for (let cx = Math.floor(Math.min(...xs) / this.size); cx <= Math.floor(Math.max(...xs) / this.size); cx++)
        for (let cz = Math.floor(Math.min(...zs) / this.size); cz <= Math.floor(Math.max(...zs) / this.size); cz++) {
          const key = cx * 100003 + cz;
          const list = this.cells.get(key);
          if (list) list.push(i);
          else this.cells.set(key, [i]);
        }
    }
  }

  /** The heights at which the solid starts and ends along a vertical ray, as [from, to] pairs. */
  solid(x: number, z: number): [number, number][] {
    const m = this.m;
    const hits: number[] = [];
    for (const i of this.cells.get(Math.floor(x / this.size) * 100003 + Math.floor(z / this.size)) ?? []) {
      const [x0, z0, x1, z1, x2, z2] = [m[i], m[i + 1], m[i + 3], m[i + 4], m[i + 6], m[i + 7]];
      const d = (z1 - z2) * (x0 - x2) + (x2 - x1) * (z0 - z2);
      const l0 = ((z1 - z2) * (x - x2) + (x2 - x1) * (z - z2)) / d;
      const l1 = ((z2 - z0) * (x - x2) + (x0 - x2) * (z - z2)) / d;
      const l2 = 1 - l0 - l1;
      if (l0 < 0 || l1 < 0 || l2 < 0) continue;
      hits.push(l0 * m[i + 2] + l1 * m[i + 5] + l2 * m[i + 8]);
    }
    hits.sort((p, q) => p - q);
    const out: [number, number][] = [];
    for (let k = 0; k + 1 < hits.length; k += 2) out.push([hits[k], hits[k + 1]]);
    return out;
  }
}

type Probe = { kind: "door" | "window"; bottom: number; top: number } | null;

/** What the wall is at a point of a room edge: the biggest gap between floor and ceiling on any of three rays across the wall. */
function probe(rays: RayIndex, p: Vec2, n: Vec2, band: { floor: number; ceiling: number }): Probe {
  let best: Probe = null;
  // a little off the exact point so that a ray never runs along a mesh edge; to both sides, so that a pane in the middle of the wall is not taken for wall
  for (const off of [-0.03, 0.0001, 0.03]) {
    const solid = rays.solid(p[0] + n[0] * off + 1.3e-5, p[1] + n[1] * off + 0.7e-5);
    let from = band.floor;
    const gaps: [number, number][] = [];
    for (const [a, b] of solid) {
      if (b <= band.floor || a >= band.ceiling) continue;
      if (a > from) gaps.push([from, a]);
      from = Math.max(from, b);
    }
    if (from < band.ceiling) gaps.push([from, band.ceiling]);
    for (const [a, b] of gaps) {
      // a gap up to the ceiling with wall below is no window: the wall is lower there (a knee wall)
      if (b > band.ceiling - 0.05 && a - band.floor >= 0.08) continue;
      if (b - a < 0.3 || (best && b - a <= best.top - best.bottom)) continue;
      best = { kind: a - band.floor < 0.08 ? "door" : "window", bottom: a, top: b };
    }
  }
  // the whole height open: no wall here at all (the edge runs through an open passage)
  return best && best.top - best.bottom > band.ceiling - band.floor - 0.05 ? null : best;
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const median = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1];

/** Doors and windows along the edges of the rooms; a door between two rooms is kept once. */
function findOpenings(rooms: Room[], rays: RayIndex, band: { floor: number; ceiling: number }): Opening[] {
  const openings: Opening[] = [];
  const centres: { p: Vec2; type: string }[] = [];
  const step = 0.02;
  for (const room of rooms) {
    const pts = room.points;
    pts.forEach((a, edge) => {
      const b = pts[(edge + 1) % pts.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 0.5) return;
      const d: Vec2 = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
      const n: Vec2 = [-d[1], d[0]];
      const samples: { s: number; probe: Probe }[] = [];
      for (let s = 0.12; s <= len - 0.12; s += step) samples.push({ s, probe: probe(rays, [a[0] + d[0] * s, a[1] + d[1] * s], n, band) });
      for (let i = 0; i < samples.length; ) {
        const kind = samples[i].probe?.kind;
        let j = i;
        while (j + 1 < samples.length && kind && samples[j + 1].probe?.kind === kind) j++;
        const width = samples[j].s - samples[i].s + step;
        if (kind && width >= 0.4) {
          const run = samples.slice(i, j + 1).map((x) => x.probe!);
          const offset = (samples[i].s + samples[j].s) / 2;
          const centre: Vec2 = [a[0] + d[0] * offset, a[1] + d[1] * offset];
          const type = kind === "door" ? "door" : "window";
          if (!centres.some((c) => c.type === type && Math.hypot(c.p[0] - centre[0], c.p[1] - centre[1]) < 0.3)) {
            centres.push({ p: centre, type });
            const bottom = kind === "door" ? band.floor : median(run.map((x) => x.bottom));
            openings.push({
              id: uid("op"), room_id: room.id, edge, offset: r2(offset), width: r2(width), type,
              sill: r2(bottom - band.floor), height: r2(median(run.map((x) => x.top)) - bottom),
              hinge: "left", leaves: width > 1.4 ? 2 : 1, swing: "in", cover: null, contact: null, contact2: null, tilt: null,
            } as Opening);
          }
        }
        i = j + 1;
      }
    });
  }
  return openings;
}

/** A floor from an STL model: its rooms, doors and windows and its height; elevation, name and everything else are the caller's. */
export function importStl(data: Uint8Array): { floor: Floor; report: StlReport } {
  const m = toPlan(parseStl(data));
  const band = wallBand(m);
  const { grid, wall } = wallRaster(m, band);
  const { label, rooms: count } = regions(grid, wall);
  if (!count) throw new Error("stl_no_rooms");
  const rings: Vec2[][] = [];
  for (let id = 1; id <= count; id++) {
    const loop = trace(grid, label, id).map(([c, r]): Vec2 => [grid.x0 + c * grid.cell, grid.z0 + r * grid.cell]);
    let tol = Math.max(0.06, grid.cell * 2.5);
    const shape = (t: number) => squareUp(cutCorners(fitRing(loop, keepRing(loop, t), Math.max(0.06, grid.cell * 3))));
    let ring = shape(tol);
    while (ring.length > 200) ring = shape((tol *= 1.5));
    if (ring.length >= 3) rings.push(ring);
  }
  alignWalls(rings);
  weld(rings, 0.1);
  // welding moves corners a little: square up and line up once more
  for (let k = 0; k < rings.length; k++) rings[k] = squareUp(rings[k]);
  alignWalls(rings);
  // twice: a step next to a slanted edge needs the neighbour's step to be there already
  squareSteps(rings);
  squareSteps(rings);
  for (let k = 0; k < rings.length; k++) rings[k] = tidyRing(rings[k]);
  // the model's own origin, so that floors exported from one model one after the other line up; moved to 0 when that is far away
  const all = rings.flat();
  const [minX, minZ] = [Math.min(...all.map((p) => p[0])), Math.min(...all.map((p) => p[1]))];
  const [maxX, maxZ] = [Math.max(...all.map((p) => p[0])), Math.max(...all.map((p) => p[1]))];
  const shift: Vec2 = Math.max(Math.abs(minX), Math.abs(maxX), Math.abs(minZ), Math.abs(maxZ)) > 500 ? [minX, minZ] : [0, 0];
  const rooms: Room[] = rings.map((ring, i) => ({
    id: uid("room"), name: `Raum ${i + 1}`, area_id: null, floor_material: "wood", panel: [],
    points: ring.map(([x, z]): Vec2 => [r2(x - shift[0]), r2(z - shift[1])]).filter((p, k, list) => k === 0 || p[0] !== list[k - 1][0] || p[1] !== list[k - 1][1]),
  }));
  const rays = new RayIndex(shift[0] || shift[1] ? m.map((v, i) => (i % 3 === 0 ? v - shift[0] : i % 3 === 1 ? v - shift[1] : v)) : m);
  const openings = findOpenings(rooms, rays, band);
  const floor = newFloor(uid("floor"), "", 0);
  floor.height = r2(Math.max(1.8, Math.min(6, band.ceiling - band.floor)));
  floor.rooms = rooms;
  floor.openings = openings;
  const b = emptyBuilding();
  b.floors = [floor];
  const out = normalizeBuilding(b).floors[0];
  return {
    floor: out,
    report: { rooms: out.rooms.length, doors: out.openings.filter((o) => o.type === "door").length, windows: out.openings.filter((o) => o.type === "window").length, height: out.height },
  };
}
