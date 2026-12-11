import assert from "node:assert/strict";
import test from "node:test";
import {
  createRevealRectFromPoints,
  getRevealDraftPoint,
  getRevealDraftShape,
  getRevealRectUnionArea,
  moveRevealDraft,
  moveRevealRect,
  normalizePersonalRevealState,
  normalizeRevealRect,
  normalizeRevealShape,
  resizeRevealDraft,
  resizeRevealRect,
} from "../src/lib/freeRevealGeometry";
import type { RevealPoint } from "../src/types/game";
import { getRevealCoverageChange } from "../worker/freeRevealCoverage";

test("normalizes drag direction and rejects invalid rectangles", () => {
  assert.deepEqual(createRevealRectFromPoints(0.8, 0.7, 0.2, 0.1), { x: 0.2, y: 0.1, width: 0.6, height: 0.6 });
  assert.deepEqual(normalizeRevealRect({ x: -0.00001, y: 0, width: 0.5, height: 1 }), { x: 0, y: 0, width: 0.5, height: 1 });
  assert.equal(normalizeRevealRect({ x: 0, y: 0, width: 0, height: 1 }), null);
  assert.equal(normalizeRevealRect({ x: 0.8, y: 0, width: 0.3, height: 1 }), null);
  assert.equal(normalizeRevealRect({ x: Number.NaN, y: 0, width: 1, height: 1 }), null);
});

test("moves and resizes rectangles within image bounds", () => {
  assert.deepEqual(moveRevealRect({ x: 0.2, y: 0.2, width: 0.4, height: 0.4 }, 0.8, -0.4), {
    x: 0.6,
    y: 0,
    width: 0.4,
    height: 0.4,
  });
  assert.deepEqual(resizeRevealRect({ x: 0.2, y: 0.2, width: 0.4, height: 0.4 }, "nw", -0.3, -0.3, 0.01, 0.01), {
    x: 0,
    y: 0,
    width: 0.6,
    height: 0.6,
  });
  assert.deepEqual(resizeRevealRect({ x: 0.2, y: 0.2, width: 0.4, height: 0.4 }, "se", 0.8, 0.8, 0.01, 0.01), {
    x: 0.2,
    y: 0.2,
    width: 0.8,
    height: 0.8,
  });
});

test("computes overlapping union area and detects new visible area", () => {
  const left = { x: 0, y: 0, width: 0.6, height: 1 };
  const right = { x: 0.4, y: 0, width: 0.6, height: 1 };
  assert.equal(getRevealRectUnionArea([left, right]), 1);
  assert.deepEqual(getRevealCoverageChange([left], [{ x: 0.1, y: 0.1, width: 0.2, height: 0.2 }]), { addsVisibleArea: false, fullyRevealed: false });
  assert.deepEqual(getRevealCoverageChange([left], [right]), { addsVisibleArea: true, fullyRevealed: true });
});

test("detects complete coverage from multiple adjacent rectangles", () => {
  assert.equal(getRevealCoverageChange([], [
    { x: 0, y: 0, width: 0.5, height: 0.5 },
    { x: 0.5, y: 0, width: 0.5, height: 0.5 },
    { x: 0, y: 0.5, width: 0.5, height: 0.5 },
    { x: 0.5, y: 0.5, width: 0.5, height: 0.5 },
  ]).fullyRevealed, true);
});

test("90 degree rotations preserve image-space lengths on wide and tall images", () => {
  for (const aspectRatio of [16 / 9, 9 / 16]) {
    const shape = getRevealDraftShape({ x: 0.3, y: 0.4, width: 0.4, height: 0.2, rotation: 90 }, aspectRatio);
    assert.ok(shape && "vertices" in shape);
    const xs = shape.vertices.map(([x]) => x);
    const ys = shape.vertices.map(([, y]) => y);
    assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 0.2 / aspectRatio) < 0.0001);
    assert.ok(Math.abs(Math.max(...ys) - Math.min(...ys) - 0.4 * aspectRatio) < 0.0001);
    assert.ok(Math.abs(Math.max(...xs) + Math.min(...xs) - 1) < 0.00011);
    assert.ok(Math.abs(Math.max(...ys) + Math.min(...ys) - 1) < 0.00011);
  }
});

test("clips rotated boxes on all four edges and preserves the result on restore", () => {
  const shape = getRevealDraftShape({ x: 0.05, y: 0.05, width: 0.9, height: 0.9, rotation: 45 }, 1);
  assert.ok(shape && "vertices" in shape);
  assert.equal(shape.vertices.length, 8);
  for (const axis of [0, 1]) {
    assert.equal(shape.vertices.filter((point) => point[axis] === 0).length, 2);
    assert.equal(shape.vertices.filter((point) => point[axis] === 1).length, 2);
  }
  assert.deepEqual(normalizePersonalRevealState({ regions: [{ id: "rotated", ...shape }] }).regions, [{ id: "rotated", ...shape }]);
  assert.equal(getRevealCoverageChange([], [shape]).fullyRevealed, false);
  assert.equal(normalizeRevealShape({ vertices: [[0, 0], [1, 1], [1, 0], [0, 1]] }), null);
  assert.equal(normalizeRevealShape({ vertices: [[-0.01, 0], [1, 0], [1, 1]] }), null);
  assert.equal(normalizeRevealShape({ vertices: [[0, 0], [0.5, 0.5], [1, 1]] }), null);
});

test("moves a clipped draft and resizes along the rotated axes with the opposite side fixed", () => {
  const draft = { x: 0.375, y: 0.375, width: 0.25, height: 0.25, rotation: 90 };
  const resized = resizeRevealDraft(draft, "e", 0, 0.125, 0.008, 2);
  assert.equal(resized.width, 0.3125);
  assert.equal(resized.height, draft.height);
  assert.deepEqual(getRevealDraftPoint(resized, 0, 0.5, 2), getRevealDraftPoint(draft, 0, 0.5, 2));
  const moved = moveRevealDraft(resized, -1, -1);
  assert.deepEqual(getRevealDraftPoint(moved, 0.5, 0.5, 2), [0, 0]);
  assert.ok(getRevealDraftShape(moved, 2));
});

test("polygon coverage uses the visible area rather than the bounding rectangle", () => {
  const first = { vertices: [[0, 0], [1, 0], [0, 1]] as RevealPoint[] };
  const second = { vertices: [[0, 1], [1, 0], [1, 1]] as RevealPoint[] };
  const covered = { x: 0.1, y: 0.1, width: 0.1, height: 0.1 };
  const uncovered = { x: 0.8, y: 0.8, width: 0.1, height: 0.1 };
  assert.deepEqual(getRevealCoverageChange([first], [first, covered]), { addsVisibleArea: false, fullyRevealed: false });
  assert.deepEqual(getRevealCoverageChange([first], [uncovered]), { addsVisibleArea: true, fullyRevealed: false });
  assert.deepEqual(getRevealCoverageChange([first], [second]), { addsVisibleArea: true, fullyRevealed: true });
});

test("polygon coverage leaves gaps hidden until an added region fills them", () => {
  const border = [
    { x: 0, y: 0, width: 0.25, height: 1 },
    { x: 0.75, y: 0, width: 0.25, height: 1 },
    { x: 0.25, y: 0, width: 0.5, height: 0.25 },
    { vertices: [[0.25, 0.75], [0.75, 0.75], [0.75, 1], [0.25, 1]] as RevealPoint[] },
  ];
  assert.equal(getRevealCoverageChange([], border).fullyRevealed, false);
  assert.deepEqual(getRevealCoverageChange(border, [{ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }]), {
    addsVisibleArea: true,
    fullyRevealed: true,
  });
});

test("maximum per-question rotated state remains within the snapshot payload budget", () => {
  const shape = getRevealDraftShape({ x: 0.05, y: 0.05, width: 0.9, height: 0.9, rotation: 45 }, 1);
  assert.ok(shape && "vertices" in shape);
  assert.equal(shape.vertices.length, 8);
  const state = normalizePersonalRevealState({
    version: 1,
    mode: "FREE_RECT",
    fullyRevealed: false,
    regions: Array.from({ length: 160 }, (_, index) => ({
      id: `00000000-0000-0000-0000-${String(index).padStart(12, "0")}:${index % 16}`,
      ...shape,
    })),
  });
  assert.equal(state.regions.length, 160);
  assert.ok(new TextEncoder().encode(JSON.stringify(state)).byteLength < 32 * 1024);
});
