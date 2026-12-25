import assert from "node:assert/strict";
import { test } from "node:test";
import { importStl, parseStl, simplifyRing, unitOf } from "./stl.ts";

type Box = [number, number, number, number, number, number]; // x0, y0, z0, x1, y1, z1

/** The triangles of axis-aligned boxes, wound outwards. */
function boxTris(boxes: Box[]): number[][] {
  const tris: number[][] = [];
  for (const [x0, y0, z0, x1, y1, z1] of boxes) {
    const v = (i: number) => [i & 1 ? x1 : x0, i & 2 ? y1 : y0, i & 4 ? z1 : z0];
    const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
    for (const [a, b, c, d] of quads) tris.push([...v(a), ...v(b), ...v(c)], [...v(a), ...v(c), ...v(d)]);
  }
  return tris;
}

function binaryStl(boxes: Box[]): Uint8Array {
  const tris = boxTris(boxes);
  const out = new Uint8Array(84 + tris.length * 50);
  const view = new DataView(out.buffer);
  view.setUint32(80, tris.length, true);
  tris.forEach((t, i) => t.forEach((v, k) => view.setFloat32(84 + i * 50 + 12 + k * 4, v, true)));
  return out;
}

function asciiStl(boxes: Box[]): Uint8Array {
  const body = boxTris(boxes).map((t) => `facet normal 0 0 0\nouter loop\n${[0, 3, 6].map((k) => `vertex ${t[k]} ${t[k + 1]} ${t[k + 2]}`).join("\n")}\nendloop\nendfacet`);
  return new TextEncoder().encode(`solid house\n${body.join("\n")}\nendsolid house\n`);
}

// A 10 × 8 m storey in millimetres: slab 0–200, walls 200–2700 (2.5 m), ceiling 2700–2900. Outer walls 300 thick, an inner wall at
// x 5000–5150 with a 900 wide door (lintel at 2100 above the floor), and a 1200 wide window in the south wall (sill 900, top 2100).
const F = 200;
const C = 2700;
const house: Box[] = [
  [0, 0, 0, 10000, 8000, F],
  [0, 0, C, 10000, 8000, C + 200],
  // north and the parts of the south wall around the window (y 0–300 is the south wall)
  [0, 7700, F, 10000, 8000, C],
  [0, 0, F, 2000, 300, C],
  [3200, 0, F, 10000, 300, C],
  [2000, 0, F, 3200, 300, F + 900],
  [2000, 0, F + 2100, 3200, 300, C],
  // west and east
  [0, 300, F, 300, 7700, C],
  [9700, 300, F, 10000, 7700, C],
  // inner wall with the door at y 3000–3900
  [5000, 300, F, 5150, 3000, C],
  [5000, 3900, F, 5150, 7700, C],
  [5000, 3000, F + 2100, 5150, 3900, C],
];

test("the unit makes the model a storey: millimetres, metres, centimetres", () => {
  assert.equal(unitOf(2900, 10000), 0.001);
  assert.equal(unitOf(2.9, 10), 1);
  assert.equal(unitOf(290, 1000), 0.01);
});

test("binary and ASCII STL read alike", () => {
  const a = parseStl(binaryStl(house));
  const b = parseStl(asciiStl(house));
  assert.equal(a.length, house.length * 12 * 9);
  assert.deepEqual(Array.from(a), Array.from(b));
});

test("a file that is no STL is refused", () => {
  assert.throws(() => parseStl(new TextEncoder().encode("hello")), /stl_invalid/);
  assert.throws(() => parseStl(new TextEncoder().encode("solid x\nendsolid x")), /stl_empty/);
});

test("rooms along the wall centre lines, the door once, the window with its sill, the wall height", () => {
  const { floor, report } = importStl(binaryStl(house));
  assert.deepEqual([report.rooms, report.doors, report.windows], [2, 1, 1]);
  assert.equal(report.height, 2.5);
  const boxes = floor.rooms
    .map((r) => {
      const xs = r.points.map((p) => p[0]);
      const zs = r.points.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs), r.points.length];
    })
    .sort((p, q) => p[0] - q[0]);
  // x 0.15 … 5.075 … 9.85, plan z = -y: from -7.85 to -0.15; within the raster's 2 cm
  const near = (got: number[], want: number[]) => got.forEach((v, i) => assert.ok(Math.abs(v - want[i]) <= 0.03, `${got} ≈ ${want}`));
  near(boxes[0], [0.15, -7.85, 5.075, -0.15, 4]);
  near(boxes[1], [5.075, -7.85, 9.85, -0.15, 4]);
  const door = floor.openings.find((o) => o.type === "door")!;
  const window = floor.openings.find((o) => o.type === "window")!;
  assert.ok(Math.abs(door.width - 0.9) <= 0.05, `door width ${door.width}`);
  assert.equal(door.sill, 0);
  assert.ok(Math.abs(door.height - 2.1) <= 0.03, `door height ${door.height}`);
  assert.ok(Math.abs(window.width - 1.2) <= 0.05, `window width ${window.width}`);
  assert.ok(Math.abs(window.sill - 0.9) <= 0.03, `sill ${window.sill}`);
  assert.ok(Math.abs(window.height - 1.2) <= 0.03, `window height ${window.height}`);
});

test("a model without slabs: the walls are the whole height", () => {
  const walls = house.slice(2).map(([x0, y0, z0, x1, y1, z1]): Box => [x0, y0, z0 - F, x1, y1, z1 - F]);
  const { report } = importStl(binaryStl(walls));
  assert.equal(report.rooms, 2);
  assert.equal(report.height, 2.5);
});

test("a model with nothing that closes off a room is refused", () => {
  assert.throws(() => importStl(binaryStl([[0, 0, 0, 3000, 200, 2500]])), /stl_no_(rooms|walls)/);
});

test("the raster staircase is straightened", () => {
  const ring: [number, number][] = [[0, 0], [1, 0], [2, 0.01], [3, 0], [3, 1], [3, 2], [0, 2], [0, 1]];
  assert.deepEqual(simplifyRing(ring, 0.035), [[0, 0], [3, 0], [3, 2], [0, 2]]);
});

test("a model exported with Y up gives the same rooms", () => {
  const yUp = house.map(([x0, y0, z0, x1, y1, z1]): Box => [x0, z0, y0, x1, z1, y1]);
  const { report } = importStl(binaryStl(yUp));
  assert.deepEqual([report.rooms, report.doors, report.windows], [2, 1, 1]);
});

test("a stair whose upper steps reach the ceiling is no wall: the rooms and their doors stay", () => {
  // 13 steps of 0.19 m along the inner wall in the west room, each a 120 thick slab under its tread, the last ones up to the ceiling
  const steps: Box[] = [];
  for (let k = 0; k < 13; k++) {
    const top = F + (k + 1) * 190;
    steps.push([4000, 4200 + k * 250, Math.max(F, top - 300), 4950, 4450 + k * 250, Math.min(top, C + 200)]);
  }
  const { report } = importStl(binaryStl([...house, ...steps]));
  assert.deepEqual([report.rooms, report.doors, report.windows], [2, 1, 1]);
});

test("a hollow behind a corner cut off at 45° joins one room, and the cut stays one straight wall", () => {
  // the north-east corner cut off by a 45° wall, a straight inner wall leaving a closed triangle between them
  const corner = house.filter((b) => !(b[1] === 7700 && b[3] === 10000)).concat([
    [0, 7700, F, 8500, 8000, C],
    [9700, 300, F, 10000, 6500, C],
    [8800, 7400, F, 9700, 7550, C], // the straight inner wall under the triangle
    [9550, 6500, F, 9700, 7550, C],
  ]);
  // the slanted outer wall from (8500, 8000) to (10000, 6500), 300 thick, as thin slices of boxes
  for (let k = 0; k < 30; k++) {
    const x = 8500 + k * 50;
    const y = 8000 - k * 50;
    corner.push([x, y - 420, F, x + 60, y, C]);
  }
  const { floor, report } = importStl(binaryStl(corner));
  assert.equal(report.rooms, 2);
  for (const r of floor.rooms)
    r.points.forEach((p, i) => {
      const q = r.points[(i + 1) % r.points.length];
      assert.ok(Math.hypot(q[0] - p[0], q[1] - p[1]) >= 0.05, `no tiny edges: ${JSON.stringify(r.points)}`);
    });
});
