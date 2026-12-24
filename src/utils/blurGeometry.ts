import type { BlurPoint, BlurRegion, BlurShape } from '../types/manga';

export type BlurHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export type BlurToolMode = 'select' | BlurShape;

export type BlurHitResult =
  | { type: 'handle'; handle: BlurHandle; blur: BlurRegion }
  | { type: 'move'; blur: BlurRegion }
  | null;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round4(v: number): number {
  return Number(v.toFixed(4));
}

export function getHandleCoordinates(blur: BlurRegion): Record<BlurHandle, BlurPoint> {
  const cx = blur.x + blur.w / 2;
  const cy = blur.y + blur.h / 2;
  const rx = blur.x + blur.w;
  const by = blur.y + blur.h;
  return {
    nw: { x: blur.x, y: blur.y },
    n: { x: cx, y: blur.y },
    ne: { x: rx, y: blur.y },
    e: { x: rx, y: cy },
    se: { x: rx, y: by },
    s: { x: cx, y: by },
    sw: { x: blur.x, y: by },
    w: { x: blur.x, y: cy },
  };
}

export function hitTestBlurHandles(
  pt: BlurPoint,
  blur: BlurRegion,
  radiusX: number,
  radiusY: number
): BlurHandle | null {
  const handles = getHandleCoordinates(blur);
  let bestHandle: BlurHandle | null = null;
  let bestDist = Infinity;

  for (const key of Object.keys(handles) as BlurHandle[]) {
    const h = handles[key];
    const nx = (pt.x - h.x) / Math.max(0.001, radiusX);
    const ny = (pt.y - h.y) / Math.max(0.001, radiusY);
    const dist = Math.hypot(nx, ny);
    if (dist <= 1 && dist < bestDist) {
      bestDist = dist;
      bestHandle = key;
    }
  }

  return bestHandle;
}

function isPointInsideBlur(pt: BlurPoint, blur: BlurRegion, pad = 0.004): boolean {
  return (
    pt.x >= blur.x - pad &&
    pt.x <= blur.x + blur.w + pad &&
    pt.y >= blur.y - pad &&
    pt.y <= blur.y + blur.h + pad
  );
}

export function hitTestBlurRegions(
  pt: BlurPoint,
  blurs: BlurRegion[],
  selectedBlurId: string | null,
  radiusX: number,
  radiusY: number
): BlurHitResult {
  if (selectedBlurId) {
    const selected = blurs.find((b) => b.id === selectedBlurId);
    if (selected) {
      const handle = hitTestBlurHandles(pt, selected, radiusX, radiusY);
      if (handle) {
        return { type: 'handle', handle, blur: selected };
      }
      if (isPointInsideBlur(pt, selected)) {
        return { type: 'move', blur: selected };
      }
    }
  }

  for (let i = blurs.length - 1; i >= 0; i--) {
    const blur = blurs[i];
    if (isPointInsideBlur(pt, blur)) {
      return { type: 'move', blur };
    }
  }

  return null;
}

export function moveBlurRegion(blur: BlurRegion, dx: number, dy: number): BlurRegion {
  const nextX = clamp(blur.x + dx, 0, Math.max(0, 1 - blur.w));
  const nextY = clamp(blur.y + dy, 0, Math.max(0, 1 - blur.h));
  const appliedDx = nextX - blur.x;
  const appliedDy = nextY - blur.y;

  const nextPoints = blur.points?.map((p) => ({
    x: round4(clamp(p.x + appliedDx, 0, 1)),
    y: round4(clamp(p.y + appliedDy, 0, 1)),
  }));

  return {
    ...blur,
    x: round4(nextX),
    y: round4(nextY),
    ...(nextPoints ? { points: nextPoints } : {}),
  };
}

function remapPointsToBox(
  points: BlurPoint[] | undefined,
  fromBox: { x: number; y: number; w: number; h: number },
  toBox: { x: number; y: number; w: number; h: number }
): BlurPoint[] | undefined {
  if (!points || points.length === 0) return points;
  const safeFromW = Math.max(0.0001, fromBox.w);
  const safeFromH = Math.max(0.0001, fromBox.h);
  return points.map((p) => {
    const relX = (p.x - fromBox.x) / safeFromW;
    const relY = (p.y - fromBox.y) / safeFromH;
    return {
      x: round4(clamp(toBox.x + relX * toBox.w, 0, 1)),
      y: round4(clamp(toBox.y + relY * toBox.h, 0, 1)),
    };
  });
}

export function resizeBlurRegion(
  blur: BlurRegion,
  handle: BlurHandle,
  dx: number,
  dy: number,
  minSize = 0.02
): BlurRegion {
  let left = blur.x;
  let top = blur.y;
  let right = blur.x + blur.w;
  let bottom = blur.y + blur.h;

  if (handle.includes('w')) {
    left = clamp(blur.x + dx, 0, right - minSize);
  }
  if (handle.includes('e')) {
    right = clamp(blur.x + blur.w + dx, left + minSize, 1);
  }
  if (handle.includes('n')) {
    top = clamp(blur.y + dy, 0, bottom - minSize);
  }
  if (handle.includes('s')) {
    bottom = clamp(blur.y + blur.h + dy, top + minSize, 1);
  }

  const nextBox = {
    x: round4(left),
    y: round4(top),
    w: round4(Math.max(minSize, right - left)),
    h: round4(Math.max(minSize, bottom - top)),
  };

  const nextPoints = remapPointsToBox(blur.points, blur, nextBox);

  return {
    ...blur,
    ...nextBox,
    ...(nextPoints ? { points: nextPoints } : {}),
  };
}

export function updateBlurCoordinates(
  blur: BlurRegion,
  patch: Partial<Pick<BlurRegion, 'x' | 'y' | 'w' | 'h'>>,
  minSize = 0.02
): BlurRegion {
  const nextW = clamp(patch.w ?? blur.w, minSize, 1);
  const nextH = clamp(patch.h ?? blur.h, minSize, 1);
  const nextX = clamp(patch.x ?? blur.x, 0, Math.max(0, 1 - nextW));
  const nextY = clamp(patch.y ?? blur.y, 0, Math.max(0, 1 - nextH));

  const clampedW = Math.min(nextW, 1 - nextX);
  const clampedH = Math.min(nextH, 1 - nextY);

  const nextBox = {
    x: round4(nextX),
    y: round4(nextY),
    w: round4(Math.max(minSize, clampedW)),
    h: round4(Math.max(minSize, clampedH)),
  };

  const nextPoints = remapPointsToBox(blur.points, blur, nextBox);

  return {
    ...blur,
    ...nextBox,
    ...(nextPoints ? { points: nextPoints } : {}),
  };
}

export function duplicateBlurRegion(blur: BlurRegion, offset = 0.03): BlurRegion {
  const moved = moveBlurRegion(blur, offset, offset);
  const labelBase = blur.label ? `${blur.label} Copy` : 'Mask Copy';
  return {
    ...moved,
    id: `blur-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    label: labelBase,
  };
}

export function getCursorForInteraction(
  handle: BlurHandle | null,
  isMoveHover: boolean,
  isDraggingMove: boolean,
  toolMode: BlurToolMode
): string {
  if (handle === 'nw' || handle === 'se') return 'nwse-resize';
  if (handle === 'ne' || handle === 'sw') return 'nesw-resize';
  if (handle === 'n' || handle === 's') return 'ns-resize';
  if (handle === 'e' || handle === 'w') return 'ew-resize';
  if (isDraggingMove) return 'grabbing';
  if (isMoveHover) return 'grab';
  return toolMode === 'select' ? 'default' : 'crosshair';
}
