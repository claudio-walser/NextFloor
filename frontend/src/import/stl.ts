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

/** The walls just under the ceiling as cells (1 = wall), from several cuts so that every lintel is in. */
function wallRaster(m: Float64Array, band: { floor: number; ceiling: number }): { grid: Grid; wall: Uint8Array } {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (let i = 0; i < m.length; i += 3) {
    box[0] = Math.min(box[0], m[i]);
    box[1] = Math.min(box[1], m[i + 1]);
    box[2] = Math.max(box[2], m[i]);
    box[3] = Math.max(box[3], m[i + 1]);
  }
  const pad = 0.5;
  const span = (box[2] - box[0] + 2 * pad) * (box[3] - box[1] + 2 * pad);
  const cell = Math.max(0.02, Math.sqrt(span / 6e6));
  const grid: Grid = { x0: box[0] - pad, z0: box[1] - pad, cell, w: Math.ceil((box[2] - box[0] + 2 * pad) / cell), h: Math.ceil((box[3] - box[1] + 2 * pad) / cell) };
  const wall = new Uint8Array(grid.w * grid.h);
  const from = band.floor + (band.ceiling - band.floor) * 0.75;
  for (let hgt = from; hgt <= band.ceiling - 0.03 || hgt === from; hgt += 0.04) {
    const segs = slice(m, hgt);
    // filled between the crossings of each row (the solids are closed) ...
    const rows: number[][] = Array.from({ length: grid.h }, () => []);
    for (const [ax, az, bx, bz] of segs) {
      const [lo, hi] = az < bz ? [az, bz] : [bz, az];
      for (let r = Math.max(0, Math.ceil((lo - grid.z0) / cell - 0.5)); r < grid.h; r++) {
        const z = grid.z0 + (r + 0.5) * cell;
        if (z >= hi) break;
        rows[r].push(ax + ((z - az) / (bz - az)) * (bx - ax));
      }
    }
    let open = false;
    rows.forEach((xs, r) => {
      if (xs.length % 2) {
        open = true; // an open mesh: only its outline, below
        return;
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const c0 = Math.max(0, Math.ceil((xs[k] - grid.x0) / cell - 0.5));
        const c1 = Math.min(grid.w - 1, Math.floor((xs[k + 1] - grid.x0) / cell - 0.5));
        wall.fill(1, r * grid.w + c0, c1 >= c0 ? r * grid.w + c1 + 1 : r * grid.w + c0);
      }
    });
    // ... and where the mesh is not closed (walls drawn as single faces), the outline itself
    if (open) for (const [ax, az, bx, bz] of segs) {
      const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / (cell / 2)));
      for (let k = 0; k <= n; k++) {
        const c = Math.floor((ax + ((bx - ax) * k) / n - grid.x0) / cell);
        const r = Math.floor((az + ((bz - az) * k) / n - grid.z0) / cell);
        if (c >= 0 && r >= 0 && c < grid.w && r < grid.h) wall[r * grid.w + c] = 1;
      }
    }
  }
  return { grid, wall };
}

/** Each cell's region: 0 outside, 1… a room. The empty areas closed off by walls are the rooms; then every wall cell goes to the nearest region. */
function regions(grid: Grid, wall: Uint8Array): { label: Int32Array; rooms: number } {
  const { w, h } = grid;
  const label = new Int32Array(w * h).fill(-1);
  const queue = new Int32Array(w * h);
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
  for (let i = 0; i < w * h; i++) {
    if (label[i] !== -1 || wall[i]) continue;
    const cells = fill(i, rooms + 1);
    if (cells.length >= minCells) rooms++;
    else for (const j of cells) label[j] = -1;
  }
  // wall cells (and the small pockets) to the nearest region: the boundary between two regions runs along the middle of the wall
  let tail = 0;
  for (let i = 0; i < w * h; i++) if (label[i] >= 0) queue[tail++] = i;
  for (let head = 0; head < tail; head++) {
    const i = queue[head];
    const c = i % w;
    for (const j of [c > 0 ? i - 1 : -1, c < w - 1 ? i + 1 : -1, i - w, i + w, c > 0 ? i - w - 1 : -1, c < w - 1 ? i - w + 1 : -1, c > 0 ? i + w - 1 : -1, c < w - 1 ? i + w + 1 : -1]) {
      if (j >= 0 && j < w * h && label[j] === -1) {
        label[j] = label[i];
        queue[tail++] = j;
      }
    }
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

/** Douglas-Peucker on an open chain. */
function simplifyChain(pts: Vec2[], tol: number): Vec2[] {
  if (pts.length < 3) return pts;
  let [far, at] = [0, 0];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = distToSegment(pts[i], pts[0], pts[pts.length - 1]);
    if (d > far) [far, at] = [d, i];
  }
  if (far <= tol) return [pts[0], pts[pts.length - 1]];
  return [...simplifyChain(pts.slice(0, at + 1), tol).slice(0, -1), ...simplifyChain(pts.slice(at), tol)];
}

/** A closed outline with the staircase of the raster straightened: split at two far corners, each half simplified. */
export function simplifyRing(ring: Vec2[], tol: number): Vec2[] {
  if (ring.length < 4) return ring;
  let [far, at] = [0, 0];
  ring.forEach((p, i) => {
    const d = Math.hypot(p[0] - ring[0][0], p[1] - ring[0][1]);
    if (d > far) [far, at] = [d, i];
  });
  const a = simplifyChain(ring.slice(0, at + 1), tol);
  const b = simplifyChain([...ring.slice(at), ring[0]], tol);
  return [...a.slice(0, -1), ...b.slice(0, -1)];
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

/** Corners of neighbouring rooms closer than `tol` become one corner, so that shared walls meet. */
function weld(rings: Vec2[][], tol: number): void {
  const all = rings.flat();
  for (let i = 0; i < all.length; i++) {
    const group = all.filter((p) => Math.hypot(p[0] - all[i][0], p[1] - all[i][1]) <= tol);
    if (group.length < 2) continue;
    const x = group.reduce((s, p) => s + p[0], 0) / group.length;
    const z = group.reduce((s, p) => s + p[1], 0) / group.length;
    for (const p of group) [p[0], p[1]] = [x, z];
  }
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
    let tol = Math.max(0.035, grid.cell * 1.75);
    const shape = (t: number) => squareUp(cutCorners(squareUp(simplifyRing(loop, t))));
    let ring = shape(tol);
    while (ring.length > 200) ring = shape((tol *= 1.5));
    if (ring.length >= 3) rings.push(ring);
  }
  weld(rings, 0.06);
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
