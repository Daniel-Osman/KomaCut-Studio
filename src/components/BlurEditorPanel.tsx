import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Brush,
  Circle,
  ClipboardPaste,
  Copy,
  Eraser,
  EyeOff,
  LayoutGrid,
  MousePointer2,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  XCircle,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  BlurPoint,
  BlurRegion,
  BlurShape,
  BlurStyle,
  MangaPageItem,
} from '../types/manga';
import { blobToBase64 } from '../utils/audioUtils';
import {
  duplicateBlurRegion,
  getCursorForInteraction,
  getHandleCoordinates,
  hitTestBlurRegions,
  moveBlurRegion,
  resizeBlurRegion,
  updateBlurCoordinates,
  type BlurHandle,
  type BlurToolMode,
} from '../utils/blurGeometry';
import { drawImageBlurRegion } from '../utils/canvasRenderer';

interface BlurEditorPanelProps {
  isActive?: boolean;
  pages: MangaPageItem[];
  onUpdatePageBlurs: (pageId: string, blurs: BlurRegion[]) => void;
  initialSelectedPageId?: string;
  initialViewMode?: 'single' | 'grid';
  onUiStateChange?: (patch: {
    blurSelectedPageId?: string;
    blurViewMode?: 'single' | 'grid';
  }) => void;
}

type DragSession =
  | {
      kind: 'move';
      blurId: string;
      initialBlur: BlurRegion;
      currentBlur: BlurRegion;
      startPt: BlurPoint;
    }
  | {
      kind: 'resize';
      blurId: string;
      handle: BlurHandle;
      initialBlur: BlurRegion;
      currentBlur: BlurRegion;
      startPt: BlurPoint;
    };

const ZOOM_LEVELS = [0.75, 1, 1.25, 1.5, 2, 2.5, 3] as const;

function PageGridPreview({
  page,
  index,
  onSelect,
}: {
  page: MangaPageItem;
  index: number;
  onSelect: () => void;
}) {
  const thumbCanvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = thumbCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      if (cancelled) return;
      const w = 320;
      const h = Math.max(180, Math.round((img.naturalHeight / Math.max(1, img.naturalWidth)) * w));
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(img, 0, 0, w, h);
      for (const blur of page.blurs) {
        drawImageBlurRegion(ctx, img, blur, 0, 0, w, h);
      }
    };
    img.src = page.url;

    return () => {
      cancelled = true;
    };
  }, [page]);

  return (
    <button
      type="button"
      onClick={onSelect}
      className="group flex flex-col overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950 text-left transition-colors hover:border-red-600"
    >
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2 text-xs">
        <span className="font-mono-num font-semibold text-zinc-200">
          Page {String(index + 1).padStart(2, '0')}
        </span>
        <span className="font-mono-num text-[11px] text-zinc-400">
          {page.blurs.length} mask{page.blurs.length === 1 ? '' : 's'}
        </span>
      </div>
      <div className="flex max-h-[260px] w-full items-start justify-center overflow-hidden bg-[#050507] p-2">
        <canvas ref={thumbCanvasRef} className="max-h-[244px] w-auto max-w-full rounded" />
      </div>
    </button>
  );
}

export function BlurEditorPanel({
  isActive = true,
  pages,
  onUpdatePageBlurs,
  initialSelectedPageId,
  initialViewMode = 'single',
  onUiStateChange,
}: BlurEditorPanelProps) {
  const [selectedPageId, setSelectedPageId] = useState<string>(() => {
    if (initialSelectedPageId && pages.some((p) => p.id === initialSelectedPageId)) {
      return initialSelectedPageId;
    }
    return pages[0]?.id ?? '';
  });
  const [selectedBlurId, setSelectedBlurId] = useState<string | null>(() => {
    const startPage =
      (initialSelectedPageId && pages.find((p) => p.id === initialSelectedPageId)) || pages[0];
    return startPage?.blurs[0]?.id ?? null;
  });
  const [toolMode, setToolMode] = useState<BlurToolMode>('ellipse');
  const [activeStyle, setActiveStyle] = useState<BlurStyle>('gaussian');
  const [activeIntensity, setActiveIntensity] = useState<number>(18);
  const [activeFeather, setActiveFeather] = useState<number>(12);
  const [viewMode, setViewMode] = useState<'single' | 'grid'>(initialViewMode);
  const [canvasZoom, setCanvasZoom] = useState<number>(1);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [batchScanProgress, setBatchScanProgress] = useState<{
    current: number;
    total: number;
    flaggedPages: number;
  } | null>(null);
  const [pageFilter, setPageFilter] = useState<'all' | 'flagged'>('all');
  const [scannedPageIds, setScannedPageIds] = useState<Record<string, boolean>>({});
  const [copiedBlurs, setCopiedBlurs] = useState<BlurRegion[]>([]);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const loadedImgRef = useRef<HTMLImageElement | null>(null);
  const undoMapRef = useRef<Map<string, BlurRegion[][]>>(new Map());
  const cancelBatchScanRef = useRef(false);
  const [undoVersion, setUndoVersion] = useState(0);

  const [dragStart, setDragStart] = useState<BlurPoint | null>(null);
  const [dragCurrent, setDragCurrent] = useState<BlurPoint | null>(null);
  const [brushPoints, setBrushPoints] = useState<BlurPoint[]>([]);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);
  const [hoverState, setHoverState] = useState<{
    handle: BlurHandle | null;
    isMove: boolean;
  }>({ handle: null, isMove: false });

  const activePage = pages.find((p) => p.id === selectedPageId) || pages[0] || null;
  const activePageIndex = activePage ? pages.findIndex((p) => p.id === activePage.id) : -1;
  const maskedPageCount = useMemo(() => pages.filter((p) => p.blurs.length > 0).length, [pages]);
  const railPages = useMemo(
    () =>
      pages
        .map((page, index) => ({ page, index }))
        .filter(({ page }) => pageFilter === 'all' || page.blurs.length > 0),
    [pages, pageFilter]
  );

  const effectiveBlurs = useMemo(() => {
    if (!activePage) return [];
    if (!dragSession) return activePage.blurs;
    return activePage.blurs.map((b) =>
      b.id === dragSession.blurId ? dragSession.currentBlur : b
    );
  }, [activePage, dragSession]);

  const activeBlur = useMemo(
    () => effectiveBlurs.find((b) => b.id === selectedBlurId) || null,
    [effectiveBlurs, selectedBlurId]
  );

  const canUndo = useMemo(() => {
    void undoVersion;
    if (!activePage) return false;
    return (undoMapRef.current.get(activePage.id)?.length ?? 0) > 0;
  }, [activePage, undoVersion]);

  useEffect(() => {
    if (!activePage && pages.length > 0) {
      setSelectedPageId(pages[0].id);
    }
  }, [activePage, pages]);

  const commitPageBlurs = useCallback(
    (pageId: string, prevBlurs: BlurRegion[], nextBlurs: BlurRegion[], pushHistory = true) => {
      if (pushHistory) {
        const stack = undoMapRef.current.get(pageId) ?? [];
        const snapshot = prevBlurs.map((b) => ({
          ...b,
          points: b.points ? b.points.map((p) => ({ ...p })) : undefined,
        }));
        undoMapRef.current.set(pageId, [...stack.slice(-24), snapshot]);
        setUndoVersion((v) => v + 1);
      }
      onUpdatePageBlurs(pageId, nextBlurs);
    },
    [onUpdatePageBlurs]
  );

  const handleUndo = useCallback(() => {
    if (!activePage) return;
    const stack = undoMapRef.current.get(activePage.id);
    if (!stack || stack.length === 0) return;
    const prevSnapshot = stack[stack.length - 1];
    undoMapRef.current.set(activePage.id, stack.slice(0, -1));
    setUndoVersion((v) => v + 1);
    onUpdatePageBlurs(activePage.id, prevSnapshot);
    if (selectedBlurId && !prevSnapshot.some((b) => b.id === selectedBlurId)) {
      setSelectedBlurId(prevSnapshot[0]?.id ?? null);
    }
  }, [activePage, onUpdatePageBlurs, selectedBlurId]);

  const selectBlurRegion = useCallback((blur: BlurRegion | null) => {
    if (!blur) {
      setSelectedBlurId(null);
      return;
    }
    setSelectedBlurId(blur.id);
    setActiveStyle(blur.style);
    setActiveIntensity(blur.intensity);
    setActiveFeather(blur.feather ?? 8);
  }, []);

  // Keyboard shortcuts: Arrow keys nudge, Delete removes, Ctrl/Cmd+Z undoes, V/R/E/B switch tools
  useEffect(() => {
    if (!isActive || viewMode !== 'single' || !activePage) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndo();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'c') {
        const toCopy = selectedBlurId
          ? activePage.blurs.filter((b) => b.id === selectedBlurId)
          : activePage.blurs;
        if (toCopy.length > 0) {
          e.preventDefault();
          setCopiedBlurs(
            toCopy.map((b) => ({
              ...b,
              points: b.points ? b.points.map((p) => ({ ...p })) : undefined,
            }))
          );
          setScanError(null);
          setScanNotice(`Copied ${toCopy.length} mask${toCopy.length === 1 ? '' : 's'} to clipboard.`);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'v') {
        if (copiedBlurs.length > 0) {
          e.preventDefault();
          const cloned = copiedBlurs.map((b, i) => ({
            ...b,
            id: `paste-blur-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`,
            points: b.points ? b.points.map((p) => ({ ...p })) : undefined,
          }));
          commitPageBlurs(activePage.id, activePage.blurs, [...activePage.blurs, ...cloned]);
          setSelectedBlurId(cloned[0].id);
          setScanNotice(`Pasted ${cloned.length} mask${cloned.length === 1 ? '' : 's'} onto Page ${activePageIndex + 1}.`);
        }
        return;
      }

      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'v') {
          setToolMode('select');
          return;
        }
        if (lower === 'r') {
          setToolMode('rect');
          return;
        }
        if (lower === 'e') {
          setToolMode('ellipse');
          return;
        }
        if (lower === 'b') {
          setToolMode('brush');
          return;
        }
      }

      if (!selectedBlurId) return;
      const targetBlur = activePage.blurs.find((b) => b.id === selectedBlurId);
      if (!targetBlur) return;

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        commitPageBlurs(
          activePage.id,
          activePage.blurs,
          activePage.blurs.filter((b) => b.id !== selectedBlurId)
        );
        setSelectedBlurId(null);
        return;
      }

      const step = e.shiftKey ? 0.025 : 0.005;
      let dx = 0;
      let dy = 0;
      if (e.key === 'ArrowLeft') dx = -step;
      else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step;
      else if (e.key === 'ArrowDown') dy = step;
      else return;

      e.preventDefault();
      const moved = moveBlurRegion(targetBlur, dx, dy);
      commitPageBlurs(
        activePage.id,
        activePage.blurs,
        activePage.blurs.map((b) => (b.id === moved.id ? moved : b))
      );
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isActive,
    viewMode,
    activePage,
    activePageIndex,
    selectedBlurId,
    copiedBlurs,
    commitPageBlurs,
    handleUndo,
  ]);

  // Draw active manga page + live blur regions + 8 resize handles + drag/brush preview
  useEffect(() => {
    if (viewMode !== 'single' || !activePage || !canvasRef.current) return;
    const canvas = canvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cancelled = false;
    const img = new Image();
    img.crossOrigin = 'anonymous';

    const paint = () => {
      if (cancelled) return;
      const maxW = 960;
      const scale = Math.min(1, maxW / Math.max(1, img.naturalWidth));
      const cw = Math.round(img.naturalWidth * scale) || 720;
      const ch = Math.round(img.naturalHeight * scale) || 1000;

      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }

      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(img, 0, 0, cw, ch);

      for (const blur of effectiveBlurs) {
        drawImageBlurRegion(ctx, img, blur, 0, 0, cw, ch);

        const rx = blur.x * cw;
        const ry = blur.y * ch;
        const rw = blur.w * cw;
        const rh = blur.h * ch;
        const isSelected = blur.id === selectedBlurId;
        const shape = blur.shape || 'rect';

        ctx.save();
        ctx.strokeStyle = isSelected ? '#ef4444' : 'rgba(255, 255, 255, 0.72)';
        ctx.lineWidth = isSelected ? 2.5 : 1.5;
        ctx.setLineDash(isSelected ? [] : [5, 4]);

        if (shape === 'ellipse') {
          ctx.beginPath();
          ctx.ellipse(rx + rw / 2, ry + rh / 2, rw / 2, rh / 2, 0, 0, Math.PI * 2);
          ctx.stroke();

          if (isSelected) {
            // Subtle bounding frame so corner handles are visually anchored
            ctx.strokeStyle = 'rgba(239, 68, 68, 0.55)';
            ctx.lineWidth = 1.25;
            ctx.setLineDash([4, 3]);
            ctx.strokeRect(rx, ry, rw, rh);
          }
        } else {
          ctx.strokeRect(rx, ry, rw, rh);
        }

        // Draw 8 tactile resize handles on the selected mask
        if (isSelected) {
          const handles = getHandleCoordinates(blur);
          const handleSize = Math.max(9, Math.round(10 / Math.max(0.75, canvasZoom * 0.85)));
          const half = handleSize / 2;
          ctx.setLineDash([]);
          for (const key of Object.keys(handles) as BlurHandle[]) {
            const pt = handles[key];
            const hx = pt.x * cw;
            const hy = pt.y * ch;
            const isActiveHandle =
              (dragSession?.kind === 'resize' && dragSession.handle === key) ||
              hoverState.handle === key;

            ctx.fillStyle = isActiveHandle ? '#dc2626' : '#ffffff';
            ctx.strokeStyle = isActiveHandle ? '#ffffff' : '#dc2626';
            ctx.lineWidth = 2;
            ctx.fillRect(hx - half, hy - half, handleSize, handleSize);
            ctx.strokeRect(hx - half, hy - half, handleSize, handleSize);
          }
        }

        ctx.restore();
      }

      // Live marquee preview for rect / ellipse
      if ((toolMode === 'rect' || toolMode === 'ellipse') && dragStart && dragCurrent) {
        const x = Math.min(dragStart.x, dragCurrent.x) * cw;
        const y = Math.min(dragStart.y, dragCurrent.y) * ch;
        const w = Math.abs(dragCurrent.x - dragStart.x) * cw;
        const h = Math.abs(dragCurrent.y - dragStart.y) * ch;

        ctx.save();
        ctx.fillStyle = 'rgba(220, 38, 38, 0.18)';
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2;
        if (toolMode === 'ellipse') {
          ctx.beginPath();
          ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.fillRect(x, y, w, h);
          ctx.strokeRect(x, y, w, h);
        }
        ctx.restore();
      }

      // Live freehand brush stroke preview
      if (toolMode === 'brush' && brushPoints.length > 0) {
        ctx.save();
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(12, activeIntensity * 1.6 * (cw / 960));
        ctx.beginPath();
        ctx.moveTo(brushPoints[0].x * cw, brushPoints[0].y * ch);
        for (let i = 1; i < brushPoints.length; i++) {
          ctx.lineTo(brushPoints[i].x * cw, brushPoints[i].y * ch);
        }
        ctx.stroke();
        ctx.restore();
      }
    };

    img.onload = () => {
      loadedImgRef.current = img;
      paint();
    };
    img.src = activePage.url;

    if (
      loadedImgRef.current &&
      loadedImgRef.current.src === activePage.url &&
      loadedImgRef.current.complete
    ) {
      paint();
    }

    return () => {
      cancelled = true;
    };
  }, [
    viewMode,
    activePage,
    effectiveBlurs,
    selectedBlurId,
    dragStart,
    dragCurrent,
    brushPoints,
    toolMode,
    activeIntensity,
    dragSession,
    hoverState,
    canvasZoom,
  ]);

  const getNormalizedCoordsAndHandleRadius = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    // ~14px hit radius in CSS pixels converted to normalized coordinates
    const radiusX = 14 / Math.max(100, rect.width);
    const radiusY = 14 / Math.max(100, rect.height);
    return { pt: { x, y }, radiusX, radiusY };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activePage) return;
    const { pt, radiusX, radiusY } = getNormalizedCoordsAndHandleRadius(e);

    // 1. Always allow grabbing handles of the selected mask, or clicking/dragging an existing mask
    // unless Brush is active AND user isn't grabbing a handle or clicking inside the already-selected mask.
    const hit = hitTestBlurRegions(pt, activePage.blurs, selectedBlurId, radiusX, radiusY);

    if (hit) {
      const shouldInteractWithExisting =
        toolMode !== 'brush' || hit.type === 'handle' || hit.blur.id === selectedBlurId;

      if (shouldInteractWithExisting) {
        selectBlurRegion(hit.blur);
        e.currentTarget.setPointerCapture(e.pointerId);

        if (hit.type === 'handle') {
          setDragSession({
            kind: 'resize',
            blurId: hit.blur.id,
            handle: hit.handle,
            initialBlur: hit.blur,
            currentBlur: hit.blur,
            startPt: pt,
          });
        } else {
          setDragSession({
            kind: 'move',
            blurId: hit.blur.id,
            initialBlur: hit.blur,
            currentBlur: hit.blur,
            startPt: pt,
          });
        }
        return;
      }
    }

    if (toolMode === 'select') {
      setSelectedBlurId(null);
      return;
    }

    // 2. Otherwise start drawing a new mask
    e.currentTarget.setPointerCapture(e.pointerId);
    if (toolMode === 'brush') {
      setBrushPoints([pt]);
    } else {
      setDragStart(pt);
      setDragCurrent(pt);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activePage) return;
    const { pt, radiusX, radiusY } = getNormalizedCoordsAndHandleRadius(e);

    if (dragSession) {
      const dx = pt.x - dragSession.startPt.x;
      const dy = pt.y - dragSession.startPt.y;

      const updated =
        dragSession.kind === 'move'
          ? moveBlurRegion(dragSession.initialBlur, dx, dy)
          : resizeBlurRegion(dragSession.initialBlur, dragSession.handle, dx, dy);

      setDragSession((prev) => (prev ? { ...prev, currentBlur: updated } : null));
      return;
    }

    if (toolMode === 'brush' && brushPoints.length > 0) {
      const last = brushPoints[brushPoints.length - 1];
      const dist = Math.hypot(pt.x - last.x, pt.y - last.y);
      if (dist >= 0.006) {
        setBrushPoints((prev) => [...prev, pt]);
      }
      return;
    }

    if (dragStart) {
      setDragCurrent(pt);
      return;
    }

    // Update hover handle / move cursor feedback when idle
    const hit = hitTestBlurRegions(pt, activePage.blurs, selectedBlurId, radiusX, radiusY);
    if (!hit) {
      if (hoverState.handle !== null || hoverState.isMove) {
        setHoverState({ handle: null, isMove: false });
      }
    } else if (hit.type === 'handle') {
      if (hoverState.handle !== hit.handle || hoverState.isMove) {
        setHoverState({ handle: hit.handle, isMove: false });
      }
    } else if (toolMode !== 'brush' || hit.blur.id === selectedBlurId) {
      if (hoverState.handle !== null || !hoverState.isMove) {
        setHoverState({ handle: null, isMove: true });
      }
    } else if (hoverState.handle !== null || hoverState.isMove) {
      setHoverState({ handle: null, isMove: false });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    if (!activePage) return;

    if (dragSession) {
      const changed =
        dragSession.currentBlur.x !== dragSession.initialBlur.x ||
        dragSession.currentBlur.y !== dragSession.initialBlur.y ||
        dragSession.currentBlur.w !== dragSession.initialBlur.w ||
        dragSession.currentBlur.h !== dragSession.initialBlur.h;

      if (changed) {
        commitPageBlurs(
          activePage.id,
          activePage.blurs,
          activePage.blurs.map((b) =>
            b.id === dragSession.blurId ? dragSession.currentBlur : b
          )
        );
      }
      setDragSession(null);
      return;
    }

    if (toolMode === 'brush') {
      const pts = brushPoints;
      setBrushPoints([]);
      if (pts.length === 0) return;

      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const p of pts) {
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x);
        maxY = Math.max(maxY, p.y);
      }
      const pad = 0.025;
      const bx = Math.max(0, minX - pad);
      const by = Math.max(0, minY - pad);
      const bw = Math.min(1 - bx, maxX - minX + pad * 2);
      const bh = Math.min(1 - by, maxY - minY + pad * 2);

      const newRegion: BlurRegion = {
        id: `blur-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        x: Number(bx.toFixed(4)),
        y: Number(by.toFixed(4)),
        w: Number(Math.max(0.03, bw).toFixed(4)),
        h: Number(Math.max(0.03, bh).toFixed(4)),
        style: activeStyle,
        shape: 'brush',
        feather: activeFeather,
        points: pts.map((p) => ({ x: Number(p.x.toFixed(4)), y: Number(p.y.toFixed(4)) })),
        intensity: activeIntensity,
        label: `Brush ${activePage.blurs.length + 1}`,
      };
      commitPageBlurs(activePage.id, activePage.blurs, [...activePage.blurs, newRegion]);
      setSelectedBlurId(newRegion.id);
      return;
    }

    if (!dragStart || !dragCurrent) {
      setDragStart(null);
      setDragCurrent(null);
      return;
    }

    const x = Math.min(dragStart.x, dragCurrent.x);
    const y = Math.min(dragStart.y, dragCurrent.y);
    const w = Math.abs(dragCurrent.x - dragStart.x);
    const h = Math.abs(dragCurrent.y - dragStart.y);

    setDragStart(null);
    setDragCurrent(null);

    if (w > 0.015 && h > 0.015 && (toolMode === 'rect' || toolMode === 'ellipse')) {
      const newRegion: BlurRegion = {
        id: `blur-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        x: Number(x.toFixed(4)),
        y: Number(y.toFixed(4)),
        w: Number(w.toFixed(4)),
        h: Number(h.toFixed(4)),
        style: activeStyle,
        shape: toolMode,
        feather: activeFeather,
        intensity: activeIntensity,
        label: `Region ${activePage.blurs.length + 1}`,
      };
      commitPageBlurs(activePage.id, activePage.blurs, [...activePage.blurs, newRegion]);
      setSelectedBlurId(newRegion.id);
    }
  };

  const updateSelectedBlur = (patch: Partial<BlurRegion>) => {
    if (!activePage || !selectedBlurId) return;
    commitPageBlurs(
      activePage.id,
      activePage.blurs,
      activePage.blurs.map((b) => (b.id === selectedBlurId ? { ...b, ...patch } : b))
    );
  };

  const updateSelectedCoords = (patch: Partial<Pick<BlurRegion, 'x' | 'y' | 'w' | 'h'>>) => {
    if (!activePage || !selectedBlurId) return;
    commitPageBlurs(
      activePage.id,
      activePage.blurs,
      activePage.blurs.map((b) =>
        b.id === selectedBlurId ? updateBlurCoordinates(b, patch) : b
      )
    );
  };

  const duplicateSelectedBlur = () => {
    if (!activePage || !activeBlur) return;
    const copy = duplicateBlurRegion(activeBlur);
    commitPageBlurs(activePage.id, activePage.blurs, [...activePage.blurs, copy]);
    selectBlurRegion(copy);
  };

  const deleteBlur = (blurId: string) => {
    if (!activePage) return;
    const remaining = activePage.blurs.filter((b) => b.id !== blurId);
    commitPageBlurs(activePage.id, activePage.blurs, remaining);
    if (selectedBlurId === blurId) {
      setSelectedBlurId(remaining[0]?.id ?? null);
    }
  };

  const handleZoomStep = (dir: 1 | -1) => {
    const idx = ZOOM_LEVELS.findIndex((z) => Math.abs(z - canvasZoom) < 0.01);
    const currentIdx = idx >= 0 ? idx : 1;
    const nextIdx = Math.max(0, Math.min(ZOOM_LEVELS.length - 1, currentIdx + dir));
    setCanvasZoom(ZOOM_LEVELS[nextIdx]);
  };

  const detectBlursForImageElement = async (img: HTMLImageElement): Promise<BlurRegion[]> => {
    const offscreen = document.createElement('canvas');
    const scale = Math.min(1, 1024 / Math.max(1, img.naturalWidth));
    offscreen.width = Math.max(1, Math.round(img.naturalWidth * scale));
    offscreen.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const octx = offscreen.getContext('2d');
    if (!octx) throw new Error('Unable to create image buffer.');
    octx.drawImage(img, 0, 0, offscreen.width, offscreen.height);

    const blob = await new Promise<Blob | null>((res) => offscreen.toBlob(res, 'image/jpeg', 0.85));
    offscreen.width = 0;
    offscreen.height = 0;
    if (!blob) throw new Error('Failed to encode page image.');
    const imageBase64 = await blobToBase64(blob);

    const resp = await fetch('/api/detect-blur', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageBase64, mimeType: 'image/jpeg' }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || 'AI scan failed.');
    }

    const detected = (data.regions || []) as {
      x: number;
      y: number;
      w: number;
      h: number;
      label?: string;
      recommendedStyle?: BlurStyle;
    }[];

    const defaultShape: BlurShape = toolMode === 'rect' ? 'rect' : 'ellipse';
    const featheredPx = Math.max(14, activeFeather);
    return detected.map((r, idx) => ({
      id: `ai-blur-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 5)}`,
      x: Math.max(0, Math.min(0.95, r.x)),
      y: Math.max(0, Math.min(0.95, r.y)),
      w: Math.max(0.03, Math.min(1 - r.x, r.w)),
      h: Math.max(0.03, Math.min(1 - r.y, r.h)),
      style: r.recommendedStyle || activeStyle,
      shape: defaultShape,
      feather: featheredPx,
      intensity: activeIntensity,
      label: r.label || 'AI Flagged',
    }));
  };

  const handleAiScanPage = async () => {
    if (!activePage || !loadedImgRef.current) return;
    setIsScanning(true);
    setScanError(null);
    setScanNotice(null);
    try {
      const newRegions = await detectBlursForImageElement(loadedImgRef.current);
      setScannedPageIds((prev) => ({ ...prev, [activePage.id]: true }));

      if (newRegions.length === 0) {
        setScanNotice('Page looks YouTube-safe (no nudity or extreme gore found).');
        return;
      }

      commitPageBlurs(activePage.id, activePage.blurs, [...activePage.blurs, ...newRegions]);
      selectBlurRegion(newRegions[0]);
      setScanNotice(`Placed ${newRegions.length} feathered censor mask(s) on this page.`);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Scan failed.');
    } finally {
      setIsScanning(false);
    }
  };

  const handleAiScanAllPages = async () => {
    const candidates = pages.filter((p) => !p.excluded);
    if (candidates.length === 0) return;

    cancelBatchScanRef.current = false;
    setIsScanning(true);
    setScanError(null);
    setScanNotice(null);
    setBatchScanProgress({ current: 0, total: candidates.length, flaggedPages: 0 });

    let flaggedPages = 0;
    try {
      for (let i = 0; i < candidates.length; i++) {
        if (cancelBatchScanRef.current) break;
        const page = candidates[i];
        setBatchScanProgress({ current: i + 1, total: candidates.length, flaggedPages });

        const img = await new Promise<HTMLImageElement>((resolve, reject) => {
          const el = new Image();
          el.crossOrigin = 'anonymous';
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error(`Could not load ${page.name}`));
          el.src = page.url;
        });

        const newRegions = await detectBlursForImageElement(img);
        setScannedPageIds((prev) => ({ ...prev, [page.id]: true }));

        if (newRegions.length > 0) {
          flaggedPages += 1;
          commitPageBlurs(page.id, page.blurs, [...page.blurs, ...newRegions], true);
          setBatchScanProgress({ current: i + 1, total: candidates.length, flaggedPages });
        }
      }

      if (cancelBatchScanRef.current) {
        setScanNotice(`Batch scan cancelled (${flaggedPages} page(s) flagged before stop).`);
      } else {
        setScanNotice(
          flaggedPages > 0
            ? `AI scan complete: flagged ${flaggedPages} of ${candidates.length} pages with feathered blurs.`
            : `AI scan complete: all ${candidates.length} pages look clean.`
        );
      }
    } catch (err) {
      setScanError(err instanceof Error ? err.message : 'Batch AI scan failed.');
    } finally {
      setIsScanning(false);
      setBatchScanProgress(null);
      cancelBatchScanRef.current = false;
    }
  };

  const handleCopyMasksToClipboard = (mode: 'selected' | 'all') => {
    if (!activePage) return;
    const source = mode === 'selected' && activeBlur ? [activeBlur] : activePage.blurs;
    if (source.length === 0) return;
    setCopiedBlurs(
      source.map((b) => ({
        ...b,
        points: b.points ? b.points.map((p) => ({ ...p })) : undefined,
      }))
    );
    setScanError(null);
    setScanNotice(
      `Copied ${source.length} mask${source.length === 1 ? '' : 's'} — switch pages and click Paste.`
    );
  };

  const handlePasteMasksToPage = (targetPage: MangaPageItem, jumpToTarget = false) => {
    if (copiedBlurs.length === 0) return;
    const pasted = copiedBlurs.map((b, i) => ({
      ...b,
      id: `paste-blur-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`,
      points: b.points ? b.points.map((p) => ({ ...p })) : undefined,
    }));
    commitPageBlurs(targetPage.id, targetPage.blurs, [...targetPage.blurs, ...pasted]);
    if (jumpToTarget) {
      setSelectedPageId(targetPage.id);
      setViewMode('single');
      onUiStateChange?.({ blurSelectedPageId: targetPage.id, blurViewMode: 'single' });
    }
    setSelectedBlurId(pasted[0].id);
    setScanError(null);
    setScanNotice(`Pasted ${pasted.length} mask${pasted.length === 1 ? '' : 's'} onto ${targetPage.name}.`);
  };

  if (pages.length === 0) {
    return (
      <div className="mx-auto max-w-[1440px] p-6">
        <div className="rounded-xl border border-zinc-800 bg-[#111114] p-12 text-center">
          <EyeOff className="mx-auto mb-3 h-8 w-8 text-zinc-500" aria-hidden="true" />
          <h2 className="font-display text-lg font-semibold text-zinc-100">No Manga Pages Loaded</h2>
          <p className="mt-1 text-sm text-zinc-400">
            Import manga images first to draw YouTube-safe blur masks on them.
          </p>
        </div>
      </div>
    );
  }

  const canvasCursor = getCursorForInteraction(
    dragSession?.kind === 'resize' ? dragSession.handle : hoverState.handle,
    hoverState.isMove,
    dragSession?.kind === 'move',
    toolMode
  );

  return (
    <div className="mx-auto grid w-full max-w-[1440px] grid-cols-1 gap-6 p-6 lg:grid-cols-12">
      {/* Left Rail: Page Selector + Flagged Filter */}
      <aside className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-[#111114] p-4 lg:col-span-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-zinc-100">Pages to Censor</h2>
          <div className="inline-flex rounded-md border border-zinc-800 bg-zinc-950 p-0.5 text-[10px] font-medium">
            <button
              type="button"
              onClick={() => setPageFilter('all')}
              className={`rounded px-2 py-0.5 transition-colors ${
                pageFilter === 'all' ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              All ({pages.length})
            </button>
            <button
              type="button"
              onClick={() => setPageFilter('flagged')}
              className={`rounded px-2 py-0.5 transition-colors ${
                pageFilter === 'flagged' ? 'bg-red-600 text-white' : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Masked ({maskedPageCount})
            </button>
          </div>
        </div>
        <div className="flex max-h-[680px] flex-col gap-2 overflow-y-auto pr-1">
          {railPages.length === 0 ? (
            <p className="rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-4 text-center text-xs text-zinc-500">
              No masked pages yet. Run AI Scan All Pages or draw a blur box.
            </p>
          ) : (
            railPages.map(({ page: p, index: idx }) => {
              const isSelected = p.id === activePage?.id;
              const wasScanned = Boolean(scannedPageIds[p.id]);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setSelectedPageId(p.id);
                    setSelectedBlurId(p.blurs[0]?.id ?? null);
                    setScanError(null);
                    setViewMode('single');
                    onUiStateChange?.({ blurSelectedPageId: p.id, blurViewMode: 'single' });
                  }}
                  className={`flex items-center gap-3 rounded-lg border p-2 text-left transition-colors ${
                    isSelected
                      ? 'border-red-600 bg-red-950/20'
                      : 'border-zinc-800 bg-zinc-950/60 hover:border-zinc-700'
                  }`}
                >
                  <img
                    src={p.url}
                    alt={`Thumbnail for Page ${idx + 1}`}
                    referrerPolicy="no-referrer"
                    className="h-14 w-10 shrink-0 rounded border border-zinc-800 object-cover"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <p className="text-xs font-semibold text-zinc-100 font-mono-num">
                        Page {String(idx + 1).padStart(2, '0')}
                      </p>
                      {p.blurs.length > 0 && (
                        <ShieldAlert className="h-3.5 w-3.5 text-amber-400 shrink-0" aria-hidden="true" />
                      )}
                    </div>
                    <p className="truncate text-[11px] text-zinc-400">{p.name}</p>
                    <p className="mt-0.5 text-[11px] text-zinc-500 font-mono-num">
                      {p.blurs.length} mask{p.blurs.length === 1 ? '' : 's'}
                      {wasScanned && p.blurs.length === 0 ? ' · Clean' : ''}
                    </p>
                  </div>
                </button>
              );
            })
          )}
        </div>
      </aside>

      {/* Center Stage: Single Canvas OR YouTube Safe Grid */}
      <section className="flex flex-col items-center gap-3 rounded-xl border border-zinc-800 bg-[#111114] p-5 lg:col-span-6">
        <div className="flex w-full flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-zinc-400">
            {viewMode === 'single'
              ? toolMode === 'select'
                ? 'Drag any mask to reposition · Drag corner/edge handles to resize · Arrows nudge'
                : toolMode === 'brush'
                  ? 'Paint freehand mask · Grab handles on selected mask to adjust'
                  : 'Drag empty area to draw · Drag mask body to move or handles to resize'
              : 'YouTube Safe Grid: inspect all censored pages side-by-side.'}
          </p>

          <div className="flex items-center gap-2">
            {viewMode === 'single' && (
              <div className="inline-flex items-center rounded-lg border border-zinc-700 bg-zinc-950 p-0.5">
                <button
                  type="button"
                  aria-label="Zoom out page canvas"
                  disabled={canvasZoom <= ZOOM_LEVELS[0]}
                  onClick={() => handleZoomStep(-1)}
                  className="rounded p-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
                >
                  <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <span
                  data-testid="blur-canvas-zoom-readout"
                  className="min-w-[44px] px-1 text-center font-mono-num text-[11px] font-semibold text-zinc-200"
                >
                  {Math.round(canvasZoom * 100)}%
                </span>
                <button
                  type="button"
                  aria-label="Zoom in page canvas"
                  disabled={canvasZoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]}
                  onClick={() => handleZoomStep(1)}
                  className="rounded p-1 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
                >
                  <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                {canvasZoom !== 1 && (
                  <button
                    type="button"
                    aria-label="Reset canvas zoom"
                    onClick={() => setCanvasZoom(1)}
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                  >
                    <RotateCcw className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                const nextMode = viewMode === 'single' ? 'grid' : 'single';
                setViewMode(nextMode);
                onUiStateChange?.({ blurViewMode: nextMode });
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                viewMode === 'grid'
                  ? 'border-red-600 bg-red-950/30 text-red-300'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{viewMode === 'grid' ? 'Single Editor' : 'YouTube Safe Grid'}</span>
            </button>
          </div>
        </div>

        {viewMode === 'single' ? (
          <div className="flex max-h-[680px] w-full items-start justify-center overflow-auto rounded-lg border border-zinc-800 bg-[#050507] p-3">
            <div
              className="shrink-0"
              style={{ width: `${Math.round(100 * canvasZoom)}%`, maxWidth: canvasZoom <= 1 ? '100%' : 'none' }}
            >
              <canvas
                ref={canvasRef}
                data-testid="blur-editor-canvas"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerLeave={() => {
                  if (!dragSession) setHoverState({ handle: null, isMove: false });
                }}
                style={{ cursor: canvasCursor }}
                className="mx-auto block w-full rounded shadow-lg touch-none"
              />
            </div>
          </div>
        ) : (
          <div className="grid max-h-[680px] w-full grid-cols-2 gap-3 overflow-y-auto rounded-lg border border-zinc-800 bg-[#050507] p-3">
            {pages.map((page, idx) => (
              <PageGridPreview
                key={page.id}
                page={page}
                index={idx}
                onSelect={() => {
                  setSelectedPageId(page.id);
                  setSelectedBlurId(page.blurs[0]?.id ?? null);
                  setViewMode('single');
                  onUiStateChange?.({ blurSelectedPageId: page.id, blurViewMode: 'single' });
                }}
              />
            ))}
          </div>
        )}
      </section>

      {/* Right Inspector: Tool Mode, Position/Size Controls, Style, Feather & AI Scan */}
      <aside className="flex flex-col gap-3.5 rounded-xl border border-zinc-800 bg-[#111114] p-5 lg:col-span-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">Blur Mask Controls</h2>
            <p className="mt-0.5 text-xs text-zinc-400">
              Move, resize handles, or fine-tune mask bounds.
            </p>
          </div>
          <button
            type="button"
            disabled={!canUndo}
            onClick={handleUndo}
            aria-label="Undo last blur mask change"
            title="Undo (Ctrl+Z)"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-35 shrink-0"
          >
            <Undo2 className="h-3 w-3" aria-hidden="true" />
            <span>Undo</span>
          </button>
        </div>

        {/* Tool Mode Selector */}
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-zinc-300">Tool</span>
          <div className="grid grid-cols-4 gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
            {(
              [
                { id: 'select', label: 'Move', Icon: MousePointer2, hint: 'Select & Move (V)' },
                { id: 'rect', label: 'Rect', Icon: Square, hint: 'Rectangle (R)' },
                { id: 'ellipse', label: 'Oval', Icon: Circle, hint: 'Ellipse (E)' },
                { id: 'brush', label: 'Brush', Icon: Brush, hint: 'Freehand Brush (B)' },
              ] as const
            ).map(({ id, label, Icon, hint }) => {
              const isSelected = toolMode === id;
              return (
                <button
                  key={id}
                  type="button"
                  title={hint}
                  aria-pressed={isSelected}
                  onClick={() => setToolMode(id)}
                  className={`inline-flex flex-col items-center justify-center gap-0.5 rounded-md py-1.5 text-[11px] font-medium transition-colors ${
                    isSelected
                      ? 'bg-red-600 text-white'
                      : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Selected Mask Fine-Tune Geometry & Quick Actions */}
        {activeBlur && (
          <div
            data-testid="selected-mask-geometry"
            className="flex flex-col gap-2.5 rounded-lg border border-red-900/50 bg-red-950/15 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate text-xs font-semibold text-zinc-100">
                {activeBlur.label || 'Selected Mask'}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  aria-label="Duplicate selected mask"
                  title="Duplicate mask"
                  onClick={duplicateSelectedBlur}
                  className="rounded border border-zinc-700 bg-zinc-900 p-1 text-zinc-300 hover:bg-zinc-800 hover:text-white"
                >
                  <Copy className="h-3 w-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Delete selected mask"
                  title="Delete mask (Del)"
                  onClick={() => deleteBlur(activeBlur.id)}
                  className="rounded border border-zinc-700 bg-zinc-900 p-1 text-zinc-300 hover:border-red-700 hover:text-red-400"
                >
                  <Trash2 className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { key: 'x', label: 'X %', val: activeBlur.x },
                  { key: 'y', label: 'Y %', val: activeBlur.y },
                  { key: 'w', label: 'Width %', val: activeBlur.w },
                  { key: 'h', label: 'Height %', val: activeBlur.h },
                ] as const
              ).map(({ key, label, val }) => (
                <label key={key} className="flex flex-col gap-1 text-[11px] text-zinc-400">
                  <span>{label}</span>
                  <input
                    type="number"
                    aria-label={`Selected mask ${label}`}
                    step={0.5}
                    min={key === 'w' || key === 'h' ? 2 : 0}
                    max={100}
                    value={Number((val * 100).toFixed(1))}
                    onChange={(e) => {
                      const pct = Number(e.target.value);
                      if (!Number.isFinite(pct)) return;
                      updateSelectedCoords({ [key]: pct / 100 });
                    }}
                    className="w-full rounded border border-zinc-800 bg-zinc-950 px-2 py-1 font-mono-num text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
                  />
                </label>
              ))}
            </div>

            {activeBlur.shape !== 'brush' && (
              <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                {(['rect', 'ellipse'] as const).map((shapeOpt) => {
                  const active = (activeBlur.shape || 'rect') === shapeOpt;
                  return (
                    <button
                      key={shapeOpt}
                      type="button"
                      onClick={() => updateSelectedBlur({ shape: shapeOpt })}
                      className={`rounded border py-1 text-[11px] font-medium capitalize ${
                        active
                          ? 'border-red-600 bg-red-600/20 text-white'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {shapeOpt === 'ellipse' ? 'Oval' : 'Rect'}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Blur Style Selector */}
        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-medium text-zinc-300">Censor Style</span>
          <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
            {(['gaussian', 'mosaic', 'dark'] as BlurStyle[]).map((style) => {
              const current = activeBlur ? activeBlur.style : activeStyle;
              const isSelected = current === style;
              return (
                <button
                  key={style}
                  type="button"
                  onClick={() => {
                    setActiveStyle(style);
                    if (activeBlur) updateSelectedBlur({ style });
                  }}
                  className={`rounded-md py-1.5 text-xs font-medium capitalize transition-colors ${
                    isSelected ? 'bg-zinc-800 text-white' : 'text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {style}
                </button>
              );
            })}
          </div>
        </div>

        {/* Intensity Slider */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="blur-intensity" className="font-medium text-zinc-300">
              Strength
            </label>
            <span className="font-mono-num text-red-400">
              {activeBlur ? activeBlur.intensity : activeIntensity}
            </span>
          </div>
          <input
            id="blur-intensity"
            type="range"
            min={6}
            max={38}
            step={1}
            value={activeBlur ? activeBlur.intensity : activeIntensity}
            onChange={(e) => {
              const val = Number(e.target.value);
              setActiveIntensity(val);
              if (activeBlur) updateSelectedBlur({ intensity: val });
            }}
            className="w-full accent-red-600"
          />
        </div>

        {/* Edge Feather Slider */}
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-xs">
            <label htmlFor="blur-feather" className="font-medium text-zinc-300">
              Edge Feather
            </label>
            <span className="font-mono-num text-red-400">
              {activeBlur ? activeBlur.feather ?? 8 : activeFeather}px
            </span>
          </div>
          <input
            id="blur-feather"
            type="range"
            min={0}
            max={28}
            step={2}
            value={activeBlur ? activeBlur.feather ?? 8 : activeFeather}
            onChange={(e) => {
              const val = Number(e.target.value);
              setActiveFeather(val);
              if (activeBlur) updateSelectedBlur({ feather: val });
            }}
            className="w-full accent-red-600"
          />
        </div>

        {/* Berserk AI Safety Helper & Cross-Page Mask Clipboard */}
        <div className="flex flex-col gap-2 border-t border-zinc-800 pt-3">
          <div className="grid grid-cols-1 gap-1.5">
            <button
              type="button"
              disabled={isScanning || viewMode !== 'single'}
              onClick={handleAiScanPage}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-semibold text-zinc-100 transition-colors hover:bg-zinc-800 disabled:opacity-50"
            >
              <Sparkles className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
              <span>{isScanning && !batchScanProgress ? 'Scanning Page...' : 'AI Scan Current Page'}</span>
            </button>

            {batchScanProgress ? (
              <div className="flex flex-col gap-1.5 rounded-lg border border-red-900/50 bg-red-950/20 p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-mono-num text-zinc-200">
                    Scanning {batchScanProgress.current}/{batchScanProgress.total} ({batchScanProgress.flaggedPages} flagged)
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      cancelBatchScanRef.current = true;
                    }}
                    className="inline-flex items-center gap-1 text-red-400 hover:text-red-300 font-semibold"
                  >
                    <XCircle className="h-3 w-3" aria-hidden="true" />
                    <span>Stop</span>
                  </button>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div
                    className="h-full bg-red-500 transition-all"
                    style={{
                      width: `${Math.round((batchScanProgress.current / Math.max(1, batchScanProgress.total)) * 100)}%`,
                    }}
                  />
                </div>
              </div>
            ) : (
              <button
                type="button"
                disabled={isScanning || pages.length === 0}
                onClick={handleAiScanAllPages}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-red-800/60 bg-red-950/25 px-3 py-2 text-xs font-semibold text-red-200 transition-colors hover:bg-red-950/45 disabled:opacity-50"
              >
                <ShieldAlert className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
                <span>AI Scan All Pages ({pages.filter((p) => !p.excluded).length})</span>
              </button>
            )}
          </div>

          {/* Cross-Page Blur Clipboard */}
          <div className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2.5">
            <div className="flex items-center justify-between text-[11px] text-zinc-400">
              <span className="font-medium text-zinc-300">Cross-Page Blur Clipboard</span>
              <span className="font-mono-num">
                {copiedBlurs.length > 0 ? `${copiedBlurs.length} ready` : 'Empty'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                disabled={!activePage || activePage.blurs.length === 0}
                onClick={() => handleCopyMasksToClipboard(activeBlur ? 'selected' : 'all')}
                title="Copy selected mask (or all masks on page) (Ctrl+C)"
                className="inline-flex items-center justify-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                <Copy className="h-3 w-3" aria-hidden="true" />
                <span>{activeBlur ? 'Copy Mask' : 'Copy Page'}</span>
              </button>
              <button
                type="button"
                disabled={!activePage || copiedBlurs.length === 0}
                onClick={() => activePage && handlePasteMasksToPage(activePage, false)}
                title="Paste copied blur masks onto current page (Ctrl+V)"
                className="inline-flex items-center justify-center gap-1 rounded border border-zinc-700 bg-zinc-900 px-2 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
              >
                <ClipboardPaste className="h-3 w-3" aria-hidden="true" />
                <span>Paste Here</span>
              </button>
            </div>
            {activePage &&
              activePage.blurs.length > 0 &&
              activePageIndex >= 0 &&
              activePageIndex + 1 < pages.length && (
                <button
                  type="button"
                  onClick={() => {
                    const nextPg = pages[activePageIndex + 1];
                    const toCopy = (activeBlur ? [activeBlur] : activePage.blurs).map((b) => ({
                      ...b,
                      points: b.points ? b.points.map((p) => ({ ...p })) : undefined,
                    }));
                    setCopiedBlurs(toCopy);
                    const pasted = toCopy.map((b, i) => ({
                      ...b,
                      id: `paste-next-${Date.now()}-${i}`,
                    }));
                    commitPageBlurs(nextPg.id, nextPg.blurs, [...nextPg.blurs, ...pasted]);
                    setSelectedPageId(nextPg.id);
                    setSelectedBlurId(pasted[0].id);
                    setViewMode('single');
                    onUiStateChange?.({ blurSelectedPageId: nextPg.id, blurViewMode: 'single' });
                    setScanNotice(`Copied ${pasted.length} mask(s) to Page ${activePageIndex + 2}.`);
                  }}
                  className="inline-flex w-full items-center justify-center gap-1 rounded border border-zinc-800 bg-zinc-900/80 px-2 py-1 text-[11px] font-medium text-zinc-300 hover:border-red-600 hover:text-white"
                >
                  <span>Duplicate to Next Page (P{String(activePageIndex + 2).padStart(2, '0')}) →</span>
                </button>
              )}
          </div>

          {scanNotice && <p className="text-xs text-emerald-400">{scanNotice}</p>}
          {scanError && <p className="text-xs text-amber-400">{scanError}</p>}
        </div>

        {/* Region List */}
        <div className="flex flex-1 flex-col gap-2 border-t border-zinc-800 pt-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-zinc-300">
              Active Regions ({effectiveBlurs.length})
            </span>
            {activePage && activePage.blurs.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  commitPageBlurs(activePage.id, activePage.blurs, []);
                  setSelectedBlurId(null);
                }}
                className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-red-400"
              >
                <Eraser className="h-3 w-3" aria-hidden="true" />
                <span>Clear all</span>
              </button>
            )}
          </div>

          <div className="flex max-h-[180px] flex-col gap-1.5 overflow-y-auto">
            {effectiveBlurs.length === 0 ? (
              <p className="text-xs text-zinc-500">No blur masks on this page yet.</p>
            ) : (
              effectiveBlurs.map((blur, i) => (
                <div
                  key={blur.id}
                  data-testid={`blur-region-item-${i}`}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 ${
                    blur.id === selectedBlurId
                      ? 'border-red-600 bg-red-950/20'
                      : 'border-zinc-800 bg-zinc-950/70'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => selectBlurRegion(blur)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <p className="truncate text-xs font-medium text-zinc-200">
                      {blur.label || `Mask ${i + 1}`}
                    </p>
                    <p className="text-[11px] text-zinc-500 font-mono-num">
                      {blur.shape ?? 'rect'} · {blur.style} · {Math.round(blur.w * 100)}%×
                      {Math.round(blur.h * 100)}%
                    </p>
                  </button>
                  <button
                    type="button"
                    aria-label={`Delete blur mask ${i + 1}`}
                    onClick={() => deleteBlur(blur.id)}
                    className="rounded p-1 text-zinc-500 hover:bg-red-950/50 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
