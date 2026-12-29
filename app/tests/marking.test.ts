// What is printed on the chips (src/marking.ts). Run with `npm test`.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Footprint, Pad, Part } from "../src/data.ts";
import { isChip, markings, partNumber, reads, settings } from "../src/marking.ts";
import type { Placed } from "../src/scene.ts";

const wide = (s: string) => s.length * 0.6; // every letter as wide

/** A box as a placed mesh, in the scene's axes (y up); its place on the board and its height. */
function box(part: number, [x1, x2]: number[], [z1, z2]: number[], [y1, y2]: number[], rgb: number[]): Placed {
  const pos = [y1, y2].flatMap((y) => [x1, y, z1, x2, y, z1, x2, y, z2, x1, y, z2]);
  return { pos, nrm: null, idx: [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7], m: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), rgb, part, board: false, standin: false };
}
const pad = (name: string, x: number, y: number): Pad => [0, name, "rect", x, y, 0.6, 1.5, 0, "F"];
/** A chip with two rows of four pins, 5 x 4 mm, around (10, 10); pin 1 at its lower left. */
const chip = (ref: string, side: "F" | "B" = "F"): Footprint => ({
  ref, side, x: 10, y: 10, rot: 0, box: [7, 7, 13, 13],
  pads: [0, 1, 2, 3].flatMap((i) => [pad(String(i + 1), (side === "B" ? -1 : 1) * (i * 1.27 - 1.905) + 10, 12.7), pad(String(8 - i), (side === "B" ? -1 : 1) * (i * 1.27 - 1.905) + 10, 7.3)]),
});
const BLACK = [40, 40, 40], WHITE = [250, 250, 250];
const body = (y: number[]) => box(1, [7.5, 12.5], [8, 12], y, BLACK);
const part = (value: string, more = {}): Part => ({ value, footprint: "", ...more });

test("only chips carry their number", () => {
  assert.deepEqual(["U1", "IC12", "Q3", "D4", "T1", "R1", "C22", "L3", "J1", "CON2", "TP5", "Y1", "H1"].filter(isChip), ["U1", "IC12", "Q3", "D4", "T1"]);
  assert.equal(markings([chip("C1")], { C1: part("AB1234") }, [body([1.6, 3])], wide).length, 0);
});

test("the maker's number, or the value where that says the same in short", () => {
  assert.equal(partNumber(part("LM358")), "LM358");
  assert.equal(partNumber(part("LM358", { "MANUFACTURER PART NUMBER 1": "LM358DR" })), "LM358");
  assert.equal(partNumber(part("Opamp", { MPN: "LM358DR" })), "LM358DR");
  assert.equal(partNumber(part("AB12", { MPN: "XY99-?" })), "XY99");
  assert.equal(partNumber(part("AB12", { MPN: "XY?99" })), "AB12"); // a wildcard inside: no number
  assert.deepEqual([part("*"), part("${VALUE}"), part("")].map(partNumber), ["", "", ""]);
});

test("a short number stays in one line, a long one breaks at a separator first", () => {
  assert.deepEqual(settings("LM358").map((s) => s.lines), [["LM358"]]);
  const two = settings("AB1234-XYZ").filter((s) => s.lines.length === 2).sort((p, q) => q.good - p.good);
  assert.deepEqual(two[0].lines, ["AB1234-", "XYZ"]);
});

test("the text runs along the pins, pin 1 at its lower left", () => {
  const pins = (list: [string, number, number][]) => list.map(([name, x, y]) => ({ name, x, y }));
  const rows = (turn: (x: number, y: number) => [number, number]) => pins([0, 1, 2].flatMap((i): [string, number, number][] => [[String(i + 1), ...turn(i - 1, 2)], [String(6 - i), ...turn(i - 1, -2)]]));
  assert.deepEqual(reads(rows((x, y) => [x, y]), 3, 4), [1, 0]);
  assert.deepEqual(reads(rows((x, y) => [-x, -y]), 3, 4), [-1, 0]);
  assert.deepEqual(reads(rows((x, y) => [-y, x]), 4, 3), [0, 1]);
  // pins on all sides or below: pin 1 at the upper left
  const square = (x: number, y: number) => pins([["A1", x, y], ["B1", x, -y], ["C1", -x, y], ["D1", -x, -y], ["E1", 0, 0], ["F1", 0, y / 2], ["G1", x / 2, 0]]);
  assert.deepEqual([[-3, -3], [3, -3], [3, 3], [-3, 3]].map(([x, y]) => reads(square(x, y), 6, 6)), [[1, 0], [0, 1], [-1, 0], [0, -1]]);
});

test("the number is on the top, its middle in the middle, front and back", () => {
  const [m] = markings([chip("U1")], { U1: part("LM358") }, [body([1.6, 3])], wide);
  assert.deepEqual([m.lines, m.back, m.right.map(Math.round), m.down.map(Math.round)], [["LM358"], false, [1, 0], [0, 1]]);
  assert.ok(Math.hypot(m.at[0] - 10, m.at[1] - 10) < 0.1 && Math.abs(m.height - 3) < 1e-3);
  assert.ok(m.size * m.wide < 5 && m.size <= 1.01);
  const [b] = markings([chip("U1", "B")], { U1: part("LM358") }, [body([-1.4, 0])], wide);
  assert.ok(Math.abs(b.height + 1.4) < 1e-3);
  assert.deepEqual([b.right.map(Math.round), b.down.map(Math.round)], [[-1, 0], [0, 1]]); // reads from below
});

test("a logo is covered, the dot for pin 1 stays", () => {
  const logo = box(1, [9, 11], [9.5, 10.5], [3, 3.02], WHITE), dot = box(1, [7.9, 8.3], [11.2, 11.6], [3, 3.02], WHITE);
  const [m] = markings([chip("U1")], { U1: part("LM358") }, [body([1.6, 3]), logo, dot], wide);
  const covers = (x: number, y: number) => m.patches.some((p) => x >= p[0][0] && x <= p[2][0] && y >= p[0][1] && y <= p[2][1]);
  assert.ok(covers(9.02, 9.52) && covers(10.98, 10.48) && covers(10, 10));
  assert.ok(!covers(8.1, 11.4) && !covers(7.6, 8.1));
  assert.deepEqual(m.face, BLACK);
});

test("nothing on a window or lens", () => {
  assert.equal(markings([chip("U1")], { U1: part("LM358") }, [body([1.6, 3]), box(1, [8, 12], [8.4, 11.6], [3, 3.2], WHITE)], wide).length, 0);
});
