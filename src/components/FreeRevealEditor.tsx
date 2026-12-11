"use client";

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import {
  clampUnit, getRevealDraftAngle, getRevealDraftPoint, getRevealDraftShape,
  getRevealShapeVertices, moveRevealDraft, resizeRevealDraft, rotateRevealDraft,
} from "@/lib/freeRevealGeometry";
import type { RevealResizeHandle } from "@/lib/freeRevealGeometry";
import type { RevealDraft, RevealPoint, RevealRegion, RevealShape } from "@/types/game";

type FreeRevealEditorProps = {
  committedRegions: RevealRegion[];
  draftRegions: RevealDraft[];
  imageAspectRatio: number;
  disabled?: boolean;
  maxRegions: number;
  onDraftRegionsChange: (regions: RevealDraft[]) => void;
  onLimitReached: () => void;
};

type DragOperation =
  | { type: "create"; pointerId: number; startX: number; startY: number; index: number }
  | { type: "move"; pointerId: number; startX: number; startY: number; index: number; original: RevealDraft }
  | { type: "resize"; pointerId: number; startX: number; startY: number; index: number; original: RevealDraft; handle: RevealResizeHandle }
  | { type: "rotate"; pointerId: number; startAngle: number; index: number; original: RevealDraft };

const VIEWBOX_SIZE = 1000;
const MIN_RECT_SIZE = 0.008;
const ROTATION_STEP = 15;
const ROTATION_HANDLE_RADIUS = 22;
const HANDLES: Array<{ name: RevealResizeHandle; x: number; y: number; cursor: CSSProperties["cursor"]; label: string }> = [
  { name: "nw", x: 0, y: 0, cursor: "nwse-resize", label: "调整左上角" },
  { name: "n", x: 0.5, y: 0, cursor: "ns-resize", label: "调整上边缘" },
  { name: "ne", x: 1, y: 0, cursor: "nesw-resize", label: "调整右上角" },
  { name: "e", x: 1, y: 0.5, cursor: "ew-resize", label: "调整右边缘" },
  { name: "se", x: 1, y: 1, cursor: "nwse-resize", label: "调整右下角" },
  { name: "s", x: 0.5, y: 1, cursor: "ns-resize", label: "调整下边缘" },
  { name: "sw", x: 0, y: 1, cursor: "nesw-resize", label: "调整左下角" },
  { name: "w", x: 0, y: 0.5, cursor: "ew-resize", label: "调整左边缘" },
];

function svgPoints(vertices: readonly RevealPoint[]) {
  return vertices.map(([x, y]) => `${x * VIEWBOX_SIZE},${y * VIEWBOX_SIZE}`).join(" ");
}

function getRotationHandle(draft: RevealDraft, aspectRatio: number, width: number, height: number) {
  const [topX, topY] = getRevealDraftPoint(draft, 0.5, 0, aspectRatio);
  const [centerX, centerY] = getRevealDraftPoint(draft, 0.5, 0.5, aspectRatio);
  const dx = (topX - centerX) * width;
  const dy = (topY - centerY) * height;
  const distance = Math.hypot(dx, dy);
  const xMargin = Math.min(0.5, ROTATION_HANDLE_RADIUS / width);
  const yMargin = Math.min(0.5, ROTATION_HANDLE_RADIUS / height);
  const offsetX = 34 * dx / distance;
  const offsetY = 34 * dy / distance;
  // Prefer the outward handle, then try nearby positions if the image edge
  // leaves too little room to drag away from the pivot.
  const candidates: RevealPoint[] = [
    [topX + offsetX / width, topY + offsetY / height],
    [topX - offsetX / width, topY - offsetY / height],
    [topX - offsetY / width, topY + offsetX / height],
    [topX + offsetY / width, topY - offsetX / height],
    [centerX - offsetX / width, centerY - offsetY / height],
  ].map(([x, y]) => [
    Math.min(1 - xMargin, Math.max(xMargin, x)),
    Math.min(1 - yMargin, Math.max(yMargin, y)),
  ]);
  const separated = candidates.filter(([x, y]) =>
    Math.hypot((x - centerX) * width, (y - centerY) * height) >= 16 &&
    Math.hypot((x - topX) * width, (y - topY) * height) >= ROTATION_HANDLE_RADIUS,
  );
  const [x, y] = separated.find(([x, y]) => x * width < width - 85 || y * height > 68) ?? separated[0] ?? candidates[0];
  return { x, y, topX, topY };
}

export function FreeRevealMask({ regions, opacity }: { regions: readonly RevealShape[]; opacity?: number }) {
  const maskId = `free-reveal-mask-${useId().replaceAll(":", "")}`;
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 h-full w-full" viewBox={`0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`} preserveAspectRatio="none">
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width={VIEWBOX_SIZE} height={VIEWBOX_SIZE}>
          <rect fill="white" x="0" y="0" width={VIEWBOX_SIZE} height={VIEWBOX_SIZE} />
          {regions.map((region, index) => (
            <polygon
              fill="black"
              key={"id" in region ? String(region.id) : index}
              points={svgPoints(getRevealShapeVertices(region))}
            />
          ))}
        </mask>
      </defs>
      <rect
        fill="black"
        fillOpacity={opacity ?? "var(--free-reveal-mask-opacity, 0.4)"}
        height={VIEWBOX_SIZE}
        mask={`url(#${maskId})`}
        width={VIEWBOX_SIZE}
        x="0"
        y="0"
      />
    </svg>
  );
}

export function FreeRevealEditor({
  committedRegions,
  draftRegions,
  imageAspectRatio,
  disabled = false,
  maxRegions,
  onDraftRegionsChange,
  onLimitReached,
}: FreeRevealEditorProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const operationRef = useRef<DragOperation | null>(null);
  const draftRef = useRef(draftRegions);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [displaySize, setDisplaySize] = useState({ width: 0, height: 0 });
  draftRef.current = draftRegions;

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    function measure() {
      if (!svg) return;
      const { width, height } = svg.getBoundingClientRect();
      setDisplaySize((size) => size.width === width && size.height === height ? size : { width, height });
    }
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (selectedIndex != null && selectedIndex >= draftRegions.length) setSelectedIndex(null);
  }, [draftRegions.length, selectedIndex]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (disabled) return;
      if (event.key === "Escape") {
        const operation = operationRef.current;
        if (operation?.type === "create") {
          onDraftRegionsChange(draftRef.current.filter((_, index) => index !== operation.index));
        } else if (operation) {
          const next = [...draftRef.current];
          next[operation.index] = operation.original;
          onDraftRegionsChange(next);
        }
        if (operation && svgRef.current?.hasPointerCapture(operation.pointerId)) {
          svgRef.current.releasePointerCapture(operation.pointerId);
        }
        operationRef.current = null;
        setSelectedIndex(null);
      }
      if ((event.key === "Delete" || event.key === "Backspace") && selectedIndex != null && !operationRef.current) {
        const target = event.target;
        if (target instanceof HTMLElement && target.closest("input, textarea, [contenteditable='true']")) return;
        event.preventDefault();
        onDraftRegionsChange(draftRef.current.filter((_, index) => index !== selectedIndex));
        setSelectedIndex(null);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [disabled, onDraftRegionsChange, selectedIndex]);

  const visibleRegions = useMemo(() => [
    ...committedRegions,
    ...draftRegions.map((draft) => getRevealDraftShape(draft, imageAspectRatio)).filter((shape) => shape != null),
  ], [committedRegions, draftRegions, imageAspectRatio]);
  const selectedRegion = selectedIndex == null ? null : draftRegions[selectedIndex] ?? null;
  const rotationHandle = !disabled && selectedRegion && displaySize.width > 0 && displaySize.height > 0
    ? getRotationHandle(selectedRegion, imageAspectRatio, displaySize.width, displaySize.height)
    : null;

  function point(event: { clientX: number; clientY: number }, clamp = false) {
    const bounds = svgRef.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return { x: 0, y: 0 };
    const x = (event.clientX - bounds.left) / bounds.width;
    const y = (event.clientY - bounds.top) / bounds.height;
    return clamp ? { x: clampUnit(x), y: clampUnit(y) } : { x, y };
  }

  function beginCreate(event: ReactPointerEvent<SVGSVGElement>) {
    if (disabled || operationRef.current || event.button !== 0 || event.target !== event.currentTarget) return;
    if (draftRegions.length >= maxRegions) {
      onLimitReached();
      return;
    }
    const start = point(event, true);
    const index = draftRegions.length;
    const next = [...draftRegions, { x: start.x, y: start.y, width: 0.0001, height: 0.0001 }];
    onDraftRegionsChange(next);
    setSelectedIndex(index);
    operationRef.current = { type: "create", pointerId: event.pointerId, startX: start.x, startY: start.y, index };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function beginMove(event: ReactPointerEvent<SVGPolygonElement>, index: number) {
    if (disabled || operationRef.current || event.button !== 0) return;
    event.stopPropagation();
    const start = point(event);
    operationRef.current = { type: "move", pointerId: event.pointerId, startX: start.x, startY: start.y, index, original: draftRegions[index] };
    setSelectedIndex(index);
    svgRef.current?.setPointerCapture(event.pointerId);
  }

  function beginResize(event: ReactPointerEvent<HTMLElement>, index: number, handle: RevealResizeHandle) {
    if (disabled || operationRef.current || event.button !== 0) return;
    event.stopPropagation();
    const start = point(event);
    operationRef.current = { type: "resize", pointerId: event.pointerId, startX: start.x, startY: start.y, index, original: draftRegions[index], handle };
    svgRef.current?.setPointerCapture(event.pointerId);
  }

  function beginRotate(event: ReactPointerEvent<HTMLButtonElement>, index: number) {
    if (disabled || operationRef.current || event.button !== 0) return;
    const original = draftRegions[index];
    const start = point(event);
    const startAngle = getRevealDraftAngle(original, start.x, start.y, imageAspectRatio);
    operationRef.current = { type: "rotate", pointerId: event.pointerId, startAngle, index, original };
    svgRef.current?.setPointerCapture(event.pointerId);
  }

  function cancelPointer(event: ReactPointerEvent<SVGSVGElement>) {
    const operation = operationRef.current;
    if (!operation || operation.pointerId !== event.pointerId) return;
    operationRef.current = null;
    if (operation.type === "create") {
      onDraftRegionsChange(draftRef.current.filter((_, index) => index !== operation.index));
      setSelectedIndex(null);
    } else {
      onDraftRegionsChange(draftRef.current.map((draft, index) => index === operation.index ? operation.original : draft));
    }
  }

  function handlePointerMove(event: ReactPointerEvent<SVGSVGElement>) {
    const operation = operationRef.current;
    if (disabled || !operation || operation.pointerId !== event.pointerId) return;
    const current = point(event, operation.type === "create");
    const next = [...draftRef.current];
    if (operation.type === "create") {
      next[operation.index] = {
        x: Math.min(operation.startX, current.x),
        y: Math.min(operation.startY, current.y),
        width: Math.max(0.0001, Math.abs(current.x - operation.startX)),
        height: Math.max(0.0001, Math.abs(current.y - operation.startY)),
      };
    } else if (operation.type === "move") {
      next[operation.index] = moveRevealDraft(operation.original, current.x - operation.startX, current.y - operation.startY);
    } else if (operation.type === "rotate") {
      const [centerX, centerY] = getRevealDraftPoint(operation.original, 0.5, 0.5, imageAspectRatio);
      if (Math.hypot((current.x - centerX) * displaySize.width, (current.y - centerY) * displaySize.height) < 4) return;
      const angle = getRevealDraftAngle(operation.original, current.x, current.y, imageAspectRatio);
      const rotation = (operation.original.rotation ?? 0) + angle - operation.startAngle;
      next[operation.index] = rotateRevealDraft(operation.original, event.shiftKey && event.pointerType === "mouse"
        ? Math.round(rotation / ROTATION_STEP) * ROTATION_STEP
        : rotation);
    } else {
      next[operation.index] = resizeRevealDraft(operation.original, operation.handle, current.x - operation.startX, current.y - operation.startY, MIN_RECT_SIZE, imageAspectRatio);
    }
    onDraftRegionsChange(next);
  }

  function finishPointer(event: ReactPointerEvent<SVGSVGElement>) {
    const operation = operationRef.current;
    if (!operation || operation.pointerId !== event.pointerId) return;
    operationRef.current = null;
    if (operation.type === "create") {
      const region = draftRef.current[operation.index];
      if (!region || region.width < MIN_RECT_SIZE || region.height < MIN_RECT_SIZE) {
        onDraftRegionsChange(draftRef.current.filter((_, index) => index !== operation.index));
        setSelectedIndex(null);
      }
    }
    if (svgRef.current?.hasPointerCapture(event.pointerId)) svgRef.current.releasePointerCapture(event.pointerId);
  }

  function deleteSelected() {
    if (selectedIndex == null || operationRef.current) return;
    onDraftRegionsChange(draftRegions.filter((_, index) => index !== selectedIndex));
    setSelectedIndex(null);
  }

  return (
    <div className="absolute inset-0" style={{ "--free-reveal-mask-opacity": 0.4 } as CSSProperties}>
      <FreeRevealMask regions={visibleRegions} />
      <svg
        aria-label="自由框选区域"
        className={disabled ? "absolute inset-0 h-full w-full" : "absolute inset-0 h-full w-full touch-none cursor-crosshair"}
        preserveAspectRatio="none"
        ref={svgRef}
        role="application"
        viewBox={`0 0 ${VIEWBOX_SIZE} ${VIEWBOX_SIZE}`}
        onLostPointerCapture={cancelPointer}
        onPointerCancel={cancelPointer}
        onPointerDown={beginCreate}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointer}
      >
        {draftRegions.map((region, index) => {
          const selected = selectedIndex === index;
          const corners = [
            getRevealDraftPoint(region, 0, 0, imageAspectRatio),
            getRevealDraftPoint(region, 1, 0, imageAspectRatio),
            getRevealDraftPoint(region, 1, 1, imageAspectRatio),
            getRevealDraftPoint(region, 0, 1, imageAspectRatio),
          ];
          return (
            <polygon
              className={disabled ? "pointer-events-none" : "cursor-move"}
              fill="transparent"
              key={index}
              points={svgPoints(corners)}
              stroke={selected ? "#fb7185" : "#fda4af"}
              strokeWidth={selected ? 3 : 2}
              vectorEffect="non-scaling-stroke"
              onPointerDown={(event) => beginMove(event, index)}
            />
          );
        })}
        {rotationHandle ? (
          <line
            className="pointer-events-none"
            stroke="#fb7185"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
            x1={rotationHandle.topX * VIEWBOX_SIZE}
            x2={rotationHandle.x * VIEWBOX_SIZE}
            y1={rotationHandle.topY * VIEWBOX_SIZE}
            y2={rotationHandle.y * VIEWBOX_SIZE}
          />
        ) : null}
      </svg>
      {!disabled && selectedIndex != null && selectedRegion
        ? HANDLES.map((handle, index) => {
          const [x, y] = getRevealDraftPoint(selectedRegion, handle.x, handle.y, imageAspectRatio);
          if (x < -1e-10 || x > 1 + 1e-10 || y < -1e-10 || y > 1 + 1e-10) return null;
          const cursorIndex = (index + Math.round((selectedRegion.rotation ?? 0) / 45)) % HANDLES.length;
          return (
            <button
              aria-label={handle.label}
              className="absolute z-20 flex h-6 w-6 -translate-x-1/2 -translate-y-1/2 touch-none items-center justify-center rounded-full bg-transparent p-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
              key={handle.name}
              style={{
                cursor: HANDLES[cursorIndex].cursor,
                left: `${clampUnit(x) * 100}%`,
                top: `${clampUnit(y) * 100}%`,
              }}
              type="button"
              onPointerDown={(event) => beginResize(event, selectedIndex, handle.name)}
            >
              <span className="block h-3 w-3 rounded-full border-2 border-rose-600 bg-white shadow-sm" />
            </button>
          );
        })
        : null}
      {rotationHandle && selectedIndex != null && selectedRegion ? (
        <button
          aria-label="旋转选区"
          className="absolute z-20 grid h-11 w-11 -translate-x-1/2 -translate-y-1/2 touch-none cursor-grab place-items-center rounded-full p-0 focus-visible:ring-2 focus-visible:ring-white active:cursor-grabbing"
          style={{ left: `${rotationHandle.x * 100}%`, top: `${rotationHandle.y * 100}%` }}
          type="button"
          onKeyDown={(event) => {
            if (operationRef.current || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
            event.preventDefault();
            event.stopPropagation();
            const step = (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? ROTATION_STEP : 1);
            onDraftRegionsChange(draftRef.current.map((draft, index) => index === selectedIndex
              ? rotateRevealDraft(draft, (draft.rotation ?? 0) + step)
              : draft));
          }}
          onPointerDown={(event) => beginRotate(event, selectedIndex)}
        >
          <span aria-hidden="true" className="grid h-6 w-6 place-items-center rounded-full border-2 border-rose-600 bg-white text-base leading-none text-rose-700 shadow-sm">↻</span>
        </button>
      ) : null}
      {!disabled && selectedIndex != null ? (
        <button
          className="absolute right-3 top-3 z-30 rounded-md border border-white/70 bg-slate-950/75 px-3 py-2 text-xs font-semibold text-white shadow-sm hover:bg-slate-950 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
          type="button"
          onClick={deleteSelected}
        >
          删除
        </button>
      ) : null}
    </div>
  );
}
