import polygonClipping from "polygon-clipping";
import type { MultiPolygon } from "polygon-clipping";
import { getRevealPolygonArea, getRevealRectUnionArea, getRevealShapeVertices, REVEAL_AREA_EPSILON } from "../src/lib/freeRevealGeometry";
import type { RevealShape } from "../src/types/game";

function unionShapes(shapes: readonly RevealShape[]): MultiPolygon {
  if (shapes.length === 0) return [];
  if (shapes.length > 8) {
    // Merge smaller groups before introducing all their edge intersections
    // into the same sweep. This matters when many thin rotated boxes overlap.
    const middle = Math.floor(shapes.length / 2);
    return polygonClipping.union(unionShapes(shapes.slice(0, middle)), unionShapes(shapes.slice(middle)));
  }

  const polygons = shapes.map((shape) => {
    const vertices = getRevealShapeVertices(shape);
    return [[...vertices, vertices[0]]];
  });
  return polygons.length === 1 ? [polygons[0]] : polygonClipping.union(polygons[0], ...polygons.slice(1));
}

function getMultiPolygonArea(polygon: MultiPolygon) {
  return polygon.reduce(
    (total, [exterior, ...holes]) => total + getRevealPolygonArea(exterior) -
      holes.reduce((area, hole) => area + getRevealPolygonArea(hole), 0),
    0,
  );
}

export function getRevealCoverageChange(existing: readonly RevealShape[], additions: readonly RevealShape[]) {
  const all = [...existing, ...additions];
  const rectangles = all.filter((shape) => !("vertices" in shape));
  let previousArea: number;
  let nextArea: number;
  if (rectangles.length === all.length) {
    previousArea = getRevealRectUnionArea(rectangles.slice(0, existing.length));
    nextArea = getRevealRectUnionArea(rectangles);
  } else {
    const previousShape = unionShapes(existing);
    previousArea = getMultiPolygonArea(previousShape);
    nextArea = previousArea >= 1 - REVEAL_AREA_EPSILON
      ? previousArea
      : getMultiPolygonArea(polygonClipping.union(previousShape, unionShapes(additions)));
  }
  return {
    addsVisibleArea: nextArea - previousArea > REVEAL_AREA_EPSILON,
    fullyRevealed: nextArea >= 1 - REVEAL_AREA_EPSILON,
  };
}
