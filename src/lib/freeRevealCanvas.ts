import { getRevealShapeVertices } from "./freeRevealGeometry";
import type { RevealShape } from "../types/game";

export function drawRevealedRegionsOnCanvas(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  regions: readonly RevealShape[],
  fullyRevealed: boolean,
) {
  const context = canvas.getContext("2d");
  if (!context) return;
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  context.fillStyle = "#000";
  context.fillRect(0, 0, canvas.width, canvas.height);
  if (!fullyRevealed) {
    if (regions.length === 0) return;
    context.beginPath();
    for (const region of regions) {
      const [[x, y], ...vertices] = getRevealShapeVertices(region);
      context.moveTo(x * canvas.width, y * canvas.height);
      for (const [vertexX, vertexY] of vertices) context.lineTo(vertexX * canvas.width, vertexY * canvas.height);
      context.closePath();
    }
    // Same-winding paths form a union so overlapping regions stay visible.
    context.clip();
  }
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
}
