import type { PersonalRevealMode, PersonalRevealState, RevealDraft, RevealPoint, RevealRect, RevealRegion, RevealShape } from "../types/game";

export const REVEAL_COORDINATE_PRECISION = 10_000;
const GEOMETRY_EPSILON = 1 / REVEAL_COORDINATE_PRECISION;
export const REVEAL_AREA_EPSILON = GEOMETRY_EPSILON ** 2;

export type RevealResizeHandle = "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "nw";

function quantize(value: number) {
  return Math.round(value * REVEAL_COORDINATE_PRECISION) / REVEAL_COORDINATE_PRECISION;
}

export function clampUnit(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function normalizeRevealRect(value: unknown): RevealRect | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Partial<Record<keyof RevealRect, unknown>>;
  const values = [record.x, record.y, record.width, record.height];
  if (!values.every((item) => typeof item === "number" && Number.isFinite(item))) return null;

  const rawX = record.x as number;
  const rawY = record.y as number;
  const rawWidth = record.width as number;
  const rawHeight = record.height as number;
  if (rawWidth <= 0 || rawHeight <= 0) return null;
  if (rawX < -GEOMETRY_EPSILON || rawY < -GEOMETRY_EPSILON) return null;
  if (rawX + rawWidth > 1 + GEOMETRY_EPSILON || rawY + rawHeight > 1 + GEOMETRY_EPSILON) return null;

  const x = quantize(clampUnit(rawX));
  const y = quantize(clampUnit(rawY));
  const width = quantize(Math.min(1 - x, rawWidth));
  const height = quantize(Math.min(1 - y, rawHeight));
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function cross(origin: RevealPoint, a: RevealPoint, b: RevealPoint) {
  return (a[0] - origin[0]) * (b[1] - origin[1]) - (a[1] - origin[1]) * (b[0] - origin[0]);
}

export function getRevealPolygonArea(vertices: readonly RevealPoint[]) {
  let twiceArea = 0;
  for (let index = 1; index < vertices.length - 1; index += 1) {
    twiceArea += cross(vertices[0], vertices[index], vertices[index + 1]);
  }
  return Math.abs(twiceArea) / 2;
}

// Rounding clipped corners can produce duplicates or tiny inward turns.
function quantizeConvexPolygon(vertices: readonly RevealPoint[]) {
  const sorted = vertices
    .map(([x, y]): RevealPoint => [quantize(clampUnit(x)), quantize(clampUnit(y))])
    .sort(([ax, ay], [bx, by]) => ax - bx || ay - by);
  const unique = sorted.filter(([x, y], index) => index === 0 || x !== sorted[index - 1][0] || y !== sorted[index - 1][1]);
  if (unique.length < 3) return [];
  function halfHull(points: RevealPoint[]) {
    const half: RevealPoint[] = [];
    for (const point of points) {
      while (half.length >= 2 && cross(half[half.length - 2], half[half.length - 1], point) <= 1e-15) half.pop();
      half.push(point);
    }
    return half.slice(0, -1);
  }
  return [...halfHull(unique), ...halfHull(unique.reverse())];
}

function isUnitPoint(value: unknown): value is RevealPoint {
  return Array.isArray(value) && value.length === 2 && value.every(
    (coordinate) => typeof coordinate === "number" && Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1,
  );
}

export function normalizeRevealShape(value: unknown): RevealShape | null {
  if (!value || typeof value !== "object" || !("vertices" in value)) return normalizeRevealRect(value);
  const vertices = value.vertices;
  if (!Array.isArray(vertices) || vertices.length < 3 || vertices.length > 8 || !vertices.every(isUnitPoint)) return null;
  // A convex ring has all its points on the same side of every ordered edge.
  let winding = 0;
  for (let index = 0; index < vertices.length; index += 1) {
    const start = vertices[index];
    const end = vertices[(index + 1) % vertices.length];
    for (const point of vertices) {
      const turn = cross(start, end, point);
      if (Math.abs(turn) <= 1e-15) continue;
      if (winding * turn < 0) return null;
      winding = Math.sign(turn);
    }
  }
  const normalized = quantizeConvexPolygon(vertices);
  return normalized.length >= 3 ? { vertices: normalized } : null;
}

export function getRevealShapeVertices(shape: RevealShape): RevealPoint[] {
  if ("vertices" in shape) return shape.vertices;
  const { x, y, width, height } = shape;
  return [[x, y], [x + width, y], [x + width, y + height], [x, y + height]];
}

export function normalizePersonalRevealMode(value: unknown): PersonalRevealMode {
  return value === "FREE_RECT" ? "FREE_RECT" : "GRID";
}

export function createPersonalRevealState(mode: PersonalRevealMode): PersonalRevealState {
  return { version: 1, mode, regions: [], fullyRevealed: false };
}

export function normalizePersonalRevealState(value: unknown, fallbackMode: PersonalRevealMode = "GRID"): PersonalRevealState {
  if (!value || typeof value !== "object") return createPersonalRevealState(fallbackMode);
  const record = value as { mode?: unknown; regions?: unknown; fullyRevealed?: unknown };
  const mode = normalizePersonalRevealMode(record.mode ?? fallbackMode);
  const regions = Array.isArray(record.regions)
    ? record.regions.flatMap((candidate, index) => {
        const shape = normalizeRevealShape(candidate);
        const id = candidate && typeof candidate === "object" && typeof (candidate as { id?: unknown }).id === "string"
          ? (candidate as { id: string }).id.slice(0, 160)
          : `restored:${index}`;
        return shape ? [{ id, ...shape } satisfies RevealRegion] : [];
      }).slice(0, 160)
    : [];
  return {
    version: 1,
    mode,
    regions,
    fullyRevealed: record.fullyRevealed === true,
  };
}

export function createRevealRectFromPoints(startX: number, startY: number, endX: number, endY: number) {
  return normalizeRevealRect({
    x: Math.min(startX, endX),
    y: Math.min(startY, endY),
    width: Math.abs(endX - startX),
    height: Math.abs(endY - startY),
  });
}

export function moveRevealRect(rect: RevealRect, deltaX: number, deltaY: number): RevealRect {
  return {
    ...rect,
    x: quantize(Math.min(1 - rect.width, Math.max(0, rect.x + deltaX))),
    y: quantize(Math.min(1 - rect.height, Math.max(0, rect.y + deltaY))),
  };
}

export function resizeRevealRect(rect: RevealRect, handle: RevealResizeHandle, deltaX: number, deltaY: number, minWidth: number, minHeight: number): RevealRect {
  let left = rect.x;
  let top = rect.y;
  let right = rect.x + rect.width;
  let bottom = rect.y + rect.height;
  if (handle.includes("w")) left = Math.min(right - minWidth, Math.max(0, left + deltaX));
  if (handle.includes("e")) right = Math.max(left + minWidth, Math.min(1, right + deltaX));
  if (handle.includes("n")) top = Math.min(bottom - minHeight, Math.max(0, top + deltaY));
  if (handle.includes("s")) bottom = Math.max(top + minHeight, Math.min(1, bottom + deltaY));
  return {
    x: quantize(left),
    y: quantize(top),
    width: quantize(right - left),
    height: quantize(bottom - top),
  };
}

function rotateOffset(x: number, y: number, degrees: number, aspectRatio: number): RevealPoint {
  const radians = degrees * Math.PI / 180;
  const sin = Math.sin(radians);
  const cos = Math.cos(radians);
  return [x * cos - y * sin / aspectRatio, x * sin * aspectRatio + y * cos];
}

export function getRevealDraftPoint(draft: RevealDraft, x: number, y: number, aspectRatio: number): RevealPoint {
  const [dx, dy] = rotateOffset((x - 0.5) * draft.width, (y - 0.5) * draft.height, draft.rotation ?? 0, aspectRatio);
  return [draft.x + draft.width / 2 + dx, draft.y + draft.height / 2 + dy];
}

export function getRevealDraftAngle(draft: RevealDraft, x: number, y: number, aspectRatio: number) {
  const dx = (x - draft.x - draft.width / 2) * aspectRatio;
  const dy = y - draft.y - draft.height / 2;
  return Math.atan2(dy, dx) * 180 / Math.PI;
}

export function rotateRevealDraft(draft: RevealDraft, degrees: number): RevealDraft {
  return { ...draft, rotation: ((degrees % 360) + 360) % 360 };
}

export function moveRevealDraft(draft: RevealDraft, deltaX: number, deltaY: number): RevealDraft {
  if (draft.rotation == null) return moveRevealRect(draft, deltaX, deltaY);
  return {
    ...draft,
    x: clampUnit(draft.x + draft.width / 2 + deltaX) - draft.width / 2,
    y: clampUnit(draft.y + draft.height / 2 + deltaY) - draft.height / 2,
  };
}

export function resizeRevealDraft(
  draft: RevealDraft,
  handle: RevealResizeHandle,
  deltaX: number,
  deltaY: number,
  minSize: number,
  aspectRatio: number,
): RevealDraft {
  if (draft.rotation == null) return resizeRevealRect(draft, handle, deltaX, deltaY, minSize, minSize);
  const [localX, localY] = rotateOffset(deltaX, deltaY, -draft.rotation, aspectRatio);
  const left = handle.includes("w") ? Math.min(draft.width - minSize, localX) : 0;
  const right = handle.includes("e") ? Math.max(minSize - draft.width, localX) : 0;
  const top = handle.includes("n") ? Math.min(draft.height - minSize, localY) : 0;
  const bottom = handle.includes("s") ? Math.max(minSize - draft.height, localY) : 0;
  const [centerX, centerY] = getRevealDraftPoint(draft, 0.5, 0.5, aspectRatio);
  const [dx, dy] = rotateOffset((left + right) / 2, (top + bottom) / 2, draft.rotation, aspectRatio);
  // Stop resizing when the center reaches the image edge, keeping the opposite handle fixed.
  const scale = Math.min(1,
    dx > 0 ? (1 - centerX) / dx : dx < 0 ? -centerX / dx : 1,
    dy > 0 ? (1 - centerY) / dy : dy < 0 ? -centerY / dy : 1,
  );
  const width = draft.width + (right - left) * scale;
  const height = draft.height + (bottom - top) * scale;
  return { ...draft, x: clampUnit(centerX + dx * scale) - width / 2, y: clampUnit(centerY + dy * scale) - height / 2, width, height };
}

function clipPolygonAtEdge(vertices: RevealPoint[], axis: 0 | 1, edge: 0 | 1) {
  const clipped: RevealPoint[] = [];
  for (let index = 0; index < vertices.length; index += 1) {
    const start = vertices[index];
    const end = vertices[(index + 1) % vertices.length];
    const startInside = edge === 0 ? start[axis] >= edge : start[axis] <= edge;
    const endInside = edge === 0 ? end[axis] >= edge : end[axis] <= edge;
    if (startInside) clipped.push(start);
    if (startInside !== endInside) {
      const t = (edge - start[axis]) / (end[axis] - start[axis]);
      const intersection: RevealPoint = [start[0] + (end[0] - start[0]) * t, start[1] + (end[1] - start[1]) * t];
      intersection[axis] = edge;
      clipped.push(intersection);
    }
  }
  return clipped;
}

export function getRevealDraftShape(draft: RevealDraft, aspectRatio: number): RevealShape | null {
  if (!draft.rotation) {
    const x = clampUnit(draft.x);
    const y = clampUnit(draft.y);
    return normalizeRevealRect({ x, y, width: clampUnit(draft.x + draft.width) - x, height: clampUnit(draft.y + draft.height) - y });
  }
  let vertices = [
    getRevealDraftPoint(draft, 0, 0, aspectRatio),
    getRevealDraftPoint(draft, 1, 0, aspectRatio),
    getRevealDraftPoint(draft, 1, 1, aspectRatio),
    getRevealDraftPoint(draft, 0, 1, aspectRatio),
  ];
  vertices = clipPolygonAtEdge(vertices, 0, 0);
  vertices = clipPolygonAtEdge(vertices, 0, 1);
  vertices = clipPolygonAtEdge(vertices, 1, 0);
  vertices = clipPolygonAtEdge(vertices, 1, 1);
  vertices = quantizeConvexPolygon(vertices);
  return vertices.length >= 3 ? { vertices } : null;
}

export function getRevealRectUnionArea(rects: readonly RevealRect[]) {
  if (rects.length === 0) return 0;
  const edges = Array.from(new Set(rects.flatMap((rect) => [rect.x, rect.x + rect.width]))).sort((a, b) => a - b);
  let area = 0;
  for (let index = 0; index < edges.length - 1; index += 1) {
    const left = edges[index];
    const right = edges[index + 1];
    if (right - left <= GEOMETRY_EPSILON / 10) continue;
    const intervals = rects
      .filter((rect) => rect.x < right && rect.x + rect.width > left)
      .map((rect) => [rect.y, rect.y + rect.height] as const)
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (intervals.length === 0) continue;
    let coveredY = 0;
    let start = intervals[0][0];
    let end = intervals[0][1];
    for (let intervalIndex = 1; intervalIndex < intervals.length; intervalIndex += 1) {
      const interval = intervals[intervalIndex];
      if (interval[0] <= end) end = Math.max(end, interval[1]);
      else {
        coveredY += end - start;
        start = interval[0];
        end = interval[1];
      }
    }
    coveredY += end - start;
    area += (right - left) * coveredY;
  }
  return area;
}
