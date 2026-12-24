import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  ImagePlus,
  Maximize2,
  Minimize2,
  Music2,
  RotateCcw,
  Trash2,
  Upload,
  X,
  ZoomIn,
} from 'lucide-react';
import type {
  AudioTrackInfo,
  BgmTrackInfo,
  CameraPreset,
  MangaPageItem,
  PageSpreadMode,
  SubtitleCue,
} from '../types/manga';
import {
  formatTimecode,
  hasUnappliedScriptChanges,
  matchFilesToOrderList,
  parseFileNameList,
  parseSubtitleScript,
} from '../utils/parsers';

interface ImportPanelProps {
  isActive?: boolean;
  pages: MangaPageItem[];
  cues?: SubtitleCue[];
  filenameListRaw: string;
  scriptRaw: string;
  audioInfo: AudioTrackInfo | null;
  bgmInfo: BgmTrackInfo | null;
  initialPagesExpanded?: boolean;
  initialInspectedPageIndex?: number | null;
  initialListScrollTop?: number;
  onUiStateChange?: (patch: {
    importPagesExpanded?: boolean;
    importInspectedPageIndex?: number | null;
    importListScrollTop?: number;
  }) => void;
  onChangeFilenameListRaw: (val: string) => void;
  onChangeScriptRaw: (val: string) => void;
  onUploadImages: (files: FileList | File[]) => Promise<void>;
  onStitchPages?: (firstIndex: number, secondIndex: number) => Promise<void>;
  onReorderPages: (pages: MangaPageItem[]) => void;
  onApplyScript: (raw: string) => void;
  onUploadAudio: (file: File) => Promise<void>;
  onUploadBgm: (file: File) => Promise<void>;
  onUpdateBgm: (patch: Partial<BgmTrackInfo>) => void;
  onRemoveBgm: () => void;
  onLoadDemo: () => Promise<void>;
  onExportProjectJson: () => void;
  onImportProjectJson: (file: File) => Promise<void>;
}

export function ImportPanel({
  isActive = true,
  pages,
  cues = [],
  filenameListRaw,
  scriptRaw,
  audioInfo,
  bgmInfo,
  initialPagesExpanded = false,
  initialInspectedPageIndex = null,
  initialListScrollTop = 0,
  onUiStateChange,
  onChangeFilenameListRaw,
  onChangeScriptRaw,
  onUploadImages,
  onStitchPages,
  onReorderPages,
  onApplyScript,
  onUploadAudio,
  onUploadBgm,
  onUpdateBgm,
  onRemoveBgm,
  onLoadDemo,
  onExportProjectJson,
  onImportProjectJson,
}: ImportPanelProps) {
  const imageInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const bgmInputRef = useRef<HTMLInputElement>(null);
  const jsonInputRef = useRef<HTMLInputElement>(null);
  const pagesListRef = useRef<HTMLDivElement>(null);
  const listScrollTimerRef = useRef<number | null>(null);
  const restoredListScrollRef = useRef(false);

  const [orderNotice, setOrderNotice] = useState<string | null>(null);
  const [scriptNotice, setScriptNotice] = useState<string | null>(null);
  const [isScriptDirty, setIsScriptDirty] = useState(false);
  const [isDraggingImages, setIsDraggingImages] = useState(false);
  const [isPagesExpanded, setIsPagesExpanded] = useState(initialPagesExpanded);
  const [inspectedPageIndex, setInspectedPageIndex] = useState<number | null>(() => {
    if (
      typeof initialInspectedPageIndex === 'number' &&
      initialInspectedPageIndex >= 0 &&
      initialInspectedPageIndex < pages.length
    ) {
      return initialInspectedPageIndex;
    }
    return null;
  });

  const [isStitchingIdx, setIsStitchingIdx] = useState<number | null>(null);

  const parsedScriptPreview = parseSubtitleScript(scriptRaw);
  const totalParsedLines = parsedScriptPreview.reduce((acc, p) => acc + p.lines.length, 0);
  const hasPendingScript =
    parsedScriptPreview.length > 0 &&
    (isScriptDirty || hasUnappliedScriptChanges(scriptRaw, cues));
  const activePages = pages.filter((p) => !p.excluded);
  const skippedCount = pages.length - activePages.length;
  const hasCustomMappings = pages.some((p) => p.excluded || typeof p.scriptBlockNumber === 'number');

  // Compute auto/explicit resolved script block number for each page so storyboard previews exact pairing
  const resolvedBlockByPageId = new Map<string, number | null>();
  {
    const blockSet = new Set(parsedScriptPreview.map((b) => b.pageNumber));
    let cursor = 0;
    for (const p of pages) {
      if (p.excluded) {
        resolvedBlockByPageId.set(p.id, null);
        continue;
      }
      if (typeof p.scriptBlockNumber === 'number' && blockSet.has(p.scriptBlockNumber)) {
        resolvedBlockByPageId.set(p.id, p.scriptBlockNumber);
        if (parsedScriptPreview[cursor]?.pageNumber === p.scriptBlockNumber) {
          cursor++;
        }
      } else {
        const nextBlock = parsedScriptPreview[cursor];
        resolvedBlockByPageId.set(p.id, nextBlock ? nextBlock.pageNumber : null);
        if (nextBlock) cursor++;
      }
    }
  }

  const updatePagesExpanded = (updater: boolean | ((prev: boolean) => boolean)) => {
    setIsPagesExpanded((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      onUiStateChange?.({ importPagesExpanded: next });
      return next;
    });
  };

  const updateInspectedPageIndex = (
    updater: number | null | ((prev: number | null) => number | null)
  ) => {
    setInspectedPageIndex((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      onUiStateChange?.({ importInspectedPageIndex: next });
      return next;
    });
  };

  useEffect(() => {
    if (restoredListScrollRef.current) return;
    if (!pagesListRef.current || pages.length === 0) return;
    restoredListScrollRef.current = true;
    if (initialListScrollTop > 0) {
      pagesListRef.current.scrollTop = initialListScrollTop;
    }
  }, [initialListScrollTop, pages.length]);

  useEffect(() => {
    return () => {
      if (listScrollTimerRef.current !== null) {
        window.clearTimeout(listScrollTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (inspectedPageIndex === null) return;
    if (pages.length === 0) {
      updateInspectedPageIndex(null);
      return;
    }
    if (inspectedPageIndex >= pages.length) {
      updateInspectedPageIndex(pages.length - 1);
    }
  }, [inspectedPageIndex, pages.length]);

  useEffect(() => {
    if (!isActive || inspectedPageIndex === null) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        updateInspectedPageIndex(null);
      } else if (e.key === 'ArrowLeft') {
        updateInspectedPageIndex((prev) => (prev !== null && prev > 0 ? prev - 1 : prev));
      } else if (e.key === 'ArrowRight') {
        updateInspectedPageIndex((prev) =>
          prev !== null && prev < pages.length - 1 ? prev + 1 : prev
        );
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, inspectedPageIndex, pages.length]);

  const handleApplyFilenameOrder = () => {
    const orderList = parseFileNameList(filenameListRaw);
    if (orderList.length === 0) {
      setOrderNotice('No filenames found. Paste one filename per line (bullets and <files names /> tags are optional).');
      return;
    }

    const { ordered, unmatchedNames, unusedFiles } = matchFilesToOrderList(pages, orderList);
    if (ordered.length === 0) {
      setOrderNotice('None of the uploaded images matched the pasted filenames. Check your filenames or reorder manually below.');
      return;
    }

    const nextPages = unusedFiles.length > 0 ? [...ordered, ...unusedFiles] : ordered;
    onReorderPages(nextPages);

    const parts = [`Ordered ${ordered.length} matched page(s)`];
    if (unmatchedNames.length > 0) parts.push(`${unmatchedNames.length} listed name(s) not uploaded`);
    if (unusedFiles.length > 0) parts.push(`${unusedFiles.length} extra image(s) placed at end`);
    setOrderNotice(parts.join(' · '));
  };

  const movePage = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= pages.length) return;
    const copy = [...pages];
    const [item] = copy.splice(index, 1);
    copy.splice(target, 0, item);
    onReorderPages(copy);
  };

  const removePage = (id: string) => {
    onReorderPages(pages.filter((p) => p.id !== id));
  };

  const updateSpreadMode = (id: string, mode: PageSpreadMode) => {
    onReorderPages(pages.map((p) => (p.id === id ? { ...p, spreadMode: mode } : p)));
  };

  const updateCameraPreset = (id: string, cameraPreset: CameraPreset) => {
    onReorderPages(
      pages.map((p) =>
        p.id === id
          ? {
              ...p,
              cameraPreset,
              zoomFocus: p.zoomFocus ?? { x: 0.5, y: 0.45, scale: 1.24 },
            }
          : p
      )
    );
  };

  const toggleExcludedPage = (id: string) => {
    onReorderPages(pages.map((p) => (p.id === id ? { ...p, excluded: !p.excluded } : p)));
  };

  const updateScriptBlockBinding = (id: string, blockNum: number | null) => {
    onReorderPages(
      pages.map((p) => (p.id === id ? { ...p, scriptBlockNumber: blockNum } : p))
    );
  };

  const resetAllPageMappings = () => {
    onReorderPages(pages.map((p) => ({ ...p, excluded: false, scriptBlockNumber: null })));
  };

  const handleStitchWithNext = async (firstIndex: number) => {
    if (!onStitchPages) return;
    const secondIndex = pages.findIndex((p, i) => i > firstIndex && !p.excluded);
    if (secondIndex === -1) return;
    setIsStitchingIdx(firstIndex);
    try {
      await onStitchPages(firstIndex, secondIndex);
    } catch (err) {
      setOrderNotice(err instanceof Error ? err.message : 'Unable to stitch pages.');
    } finally {
      setIsStitchingIdx(null);
    }
  };

  const handleDropImages = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDraggingImages(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      await onUploadImages(e.dataTransfer.files);
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-6 p-6">
      {/* Workspace Utility Strip */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-zinc-800 pb-4">
        <div>
          <h1 className="font-display text-xl font-semibold text-zinc-100">
            Project Assets & Storyboard Order
          </h1>
          <p className="mt-0.5 text-sm text-zinc-400">
            Drop manga scans from any chapter, paste narration blocks, and attach voice-over + BGM audio.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={onLoadDemo}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-800 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Load Berserk Demo</span>
          </button>

          <button
            type="button"
            onClick={onExportProjectJson}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-800 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
            <span>Save Full Backup</span>
          </button>

          <button
            type="button"
            onClick={() => jsonInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-800 whitespace-nowrap shrink-0"
          >
            <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Restore Backup</span>
          </button>
          <input
            ref={jsonInputRef}
            type="file"
            accept=".komacut,.json,application/json,application/octet-stream"
            className="hidden"
            aria-label="Restore project backup or JSON file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) onImportProjectJson(f);
              e.target.value = '';
            }}
          />
        </div>
      </div>

      {/* Three-column asset importer */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Column 1: Manga Pages & Ordering */}
        <section
          className={`flex flex-col gap-4 rounded-xl border border-zinc-800 bg-[#111114] p-5 ${
            isPagesExpanded ? 'lg:col-span-12' : 'lg:col-span-5'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">1. Manga Pages</h2>
              <p className="text-xs text-zinc-400 font-mono-num">
                {activePages.length} active
                {skippedCount > 0 ? ` (${skippedCount} skipped)` : ''} ·{' '}
                {parsedScriptPreview.length} script block{parsedScriptPreview.length === 1 ? '' : 's'}
                {parsedScriptPreview.length > 0 &&
                  activePages.length > 0 &&
                  (activePages.length === parsedScriptPreview.length ? (
                    <span className="text-emerald-400"> · 1:1 Aligned</span>
                  ) : (
                    <span className="text-amber-400">
                      {' '}
                      · Δ{activePages.length - parsedScriptPreview.length > 0 ? '+' : ''}
                      {activePages.length - parsedScriptPreview.length} (stitch, share block, or skip)
                    </span>
                  ))}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => updatePagesExpanded((v) => !v)}
                aria-expanded={isPagesExpanded}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-semibold text-zinc-200 transition-colors hover:bg-zinc-800 whitespace-nowrap shrink-0"
              >
                {isPagesExpanded ? (
                  <>
                    <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Collapse</span>
                  </>
                ) : (
                  <>
                    <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Expand</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => imageInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-zinc-300 whitespace-nowrap shrink-0"
              >
                <ImagePlus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Add Images</span>
              </button>
            </div>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              multiple
              className="hidden"
              aria-label="Upload manga page images"
              onChange={(e) => {
                if (e.target.files && e.target.files.length > 0) {
                  onUploadImages(e.target.files);
                }
                e.target.value = '';
              }}
            />
          </div>

          {/* Drag and Drop Zone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingImages(true);
            }}
            onDragLeave={() => setIsDraggingImages(false)}
            onDrop={handleDropImages}
            className={`flex flex-col items-center justify-center rounded-lg border border-dashed px-4 py-5 text-center transition-colors ${
              isDraggingImages
                ? 'border-red-500 bg-red-950/20'
                : 'border-zinc-700 bg-zinc-950/60'
            }`}
          >
            <Upload className="mb-2 h-5 w-5 text-zinc-400" aria-hidden="true" />
            <p className="text-xs font-medium text-zinc-200">
              Drag & drop JPG, PNG, or WebP manga scans here
            </p>
            <p className="mt-1 text-[11px] text-zinc-500">
              Wide double-page spreads are detected automatically
            </p>
          </div>

          {/* Optional Paste Filename Order Box */}
          <div className="flex flex-col gap-2 border-t border-zinc-800 pt-4">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="filename-order-input" className="text-xs font-medium text-zinc-300">
                Optional Filename Order List (&lt;files names /&gt; or plain list)
              </label>
              <button
                type="button"
                onClick={handleApplyFilenameOrder}
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-semibold text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
              >
                Apply Order
              </button>
            </div>
            <textarea
              id="filename-order-input"
              rows={3}
              value={filenameListRaw}
              onChange={(e) => onChangeFilenameListRaw(e.target.value)}
              placeholder={`• Berserk - 001 (v01) - p010.jpg\n• Berserk - 001 (v01) - p005.jpg`}
              className="w-full rounded-lg border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-xs text-zinc-200 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
            />
            {orderNotice && <p className="text-xs text-amber-400">{orderNotice}</p>}
            {hasCustomMappings && (
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span>Custom page mapping / skips active</span>
                <button
                  type="button"
                  onClick={resetAllPageMappings}
                  className="text-red-400 hover:underline"
                >
                  Reset Mapping
                </button>
              </div>
            )}
          </div>

          {/* Visual Storyboard Sequence */}
          <div
            ref={pagesListRef}
            onScroll={() => {
              if (!onUiStateChange || !pagesListRef.current) return;
              const top = Math.round(pagesListRef.current.scrollTop);
              if (listScrollTimerRef.current !== null) return;
              listScrollTimerRef.current = window.setTimeout(() => {
                listScrollTimerRef.current = null;
                onUiStateChange({ importListScrollTop: top });
              }, 220);
            }}
            className={
              isPagesExpanded && pages.length > 0
                ? 'grid max-h-[70vh] grid-cols-2 gap-3 overflow-y-auto pr-1 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6'
                : 'flex max-h-[360px] flex-col gap-2 overflow-y-auto pr-1'
            }
          >
            {pages.length === 0 ? (
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-950/50 p-6 text-center text-xs text-zinc-400">
                {parsedScriptPreview.length > 0 && audioInfo ? (
                  <>
                    Ready for your scans: upload your{' '}
                    <span className="font-mono-num font-semibold text-zinc-200">
                      {parsedScriptPreview.length}
                    </span>{' '}
                    manga page images above. Your narration script and synced voice-over are already loaded.
                  </>
                ) : (
                  'No pages loaded yet. Upload manga images or load the Berserk demo above.'
                )}
              </div>
            ) : isPagesExpanded ? (
              pages.map((page, index) => {
                const isWide = page.width > page.height * 1.05;
                const mappedBlock = resolvedBlockByPageId.get(page.id) ?? null;
                const canStitchNext =
                  Boolean(onStitchPages) &&
                  !page.excluded &&
                  !isWide &&
                  pages.some((p, i) => i > index && !p.excluded);
                return (
                  <div
                    key={page.id}
                    className={`flex flex-col gap-2 rounded-lg border p-2.5 ${
                      page.excluded
                        ? 'border-zinc-800/60 bg-zinc-950/35 opacity-60'
                        : 'border-zinc-800 bg-zinc-950/80'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => updateInspectedPageIndex(index)}
                      title="Click to view full size"
                      className="group relative aspect-[3/4] w-full overflow-hidden rounded border border-zinc-800 bg-zinc-900 focus:outline-none focus:ring-2 focus:ring-red-500"
                    >
                      <img
                        src={page.url}
                        alt={`Page ${index + 1}: ${page.name}`}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-contain transition-transform duration-150 group-hover:scale-[1.02]"
                      />
                      <span className="absolute left-1.5 top-1.5 rounded bg-black/80 px-1.5 py-0.5 font-mono-num text-[11px] font-semibold text-zinc-100">
                        {String(index + 1).padStart(2, '0')}
                        {mappedBlock !== null ? ` -> P${mappedBlock}` : page.excluded ? ' · Skipped' : ''}
                      </span>
                      <span className="absolute right-1.5 top-1.5 rounded bg-black/75 p-1 text-zinc-200 opacity-0 transition-opacity group-hover:opacity-100">
                        <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
                      </span>
                    </button>

                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-zinc-100" title={page.name}>
                        {page.name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-zinc-500 font-mono-num">
                        {page.width}×{page.height}
                        {isWide ? ' · Wide' : ''}
                        {page.stitchedSourceNames ? ' · Stitched' : ''}
                        {page.blurs.length > 0
                          ? ` · ${page.blurs.length} blur${page.blurs.length > 1 ? 's' : ''}`
                          : ''}
                      </p>
                    </div>

                    <div className="grid grid-cols-2 gap-1.5">
                      <select
                        aria-label={`Camera preset for page ${index + 1}`}
                        value={page.cameraPreset ?? 'scroll'}
                        onChange={(e) => updateCameraPreset(page.id, e.target.value as CameraPreset)}
                        className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none"
                      >
                        <option value="scroll">Scroll</option>
                        <option value="zoom-in">Zoom In</option>
                        <option value="hold-panel">Hold Panel</option>
                        <option value="climax-shake">Climax Shake</option>
                      </select>

                      <select
                        aria-label={`Spread layout for page ${index + 1}`}
                        value={page.spreadMode}
                        onChange={(e) => updateSpreadMode(page.id, e.target.value as PageSpreadMode)}
                        className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none"
                      >
                        <option value="auto">Auto</option>
                        <option value="two-column">2-Col</option>
                        <option value="wide">Wide 16:9</option>
                      </select>
                    </div>

                    {parsedScriptPreview.length > 0 && (
                      <select
                        aria-label={`Script block mapping for page ${index + 1}`}
                        disabled={Boolean(page.excluded)}
                        value={page.scriptBlockNumber ?? ''}
                        onChange={(e) =>
                          updateScriptBlockBinding(
                            page.id,
                            e.target.value === '' ? null : Number(e.target.value)
                          )
                        }
                        className="w-full rounded border border-zinc-800 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none disabled:opacity-40"
                      >
                        <option value="">
                          Auto Block {mappedBlock !== null ? `([Page ${mappedBlock}])` : ''}
                        </option>
                        {parsedScriptPreview.map((blk) => (
                          <option key={blk.pageNumber} value={blk.pageNumber}>
                            [Page {blk.pageNumber}] {blk.lines[0]?.slice(0, 22) || ''}
                          </option>
                        ))}
                      </select>
                    )}

                    <div className="flex items-center justify-between border-t border-zinc-800/80 pt-1.5">
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          aria-label={`Move page ${index + 1} up`}
                          disabled={index === 0}
                          onClick={() => movePage(index, -1)}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Move page ${index + 1} down`}
                          disabled={index === pages.length - 1}
                          onClick={() => movePage(index, 1)}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                        >
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          title={page.excluded ? 'Include in video' : 'Skip cover/divider page'}
                          aria-label={page.excluded ? `Include page ${index + 1}` : `Skip page ${index + 1}`}
                          onClick={() => toggleExcludedPage(page.id)}
                          className={`rounded p-1 ${
                            page.excluded
                              ? 'text-amber-400 hover:bg-zinc-800'
                              : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
                          }`}
                        >
                          {page.excluded ? (
                            <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </button>
                        {canStitchNext && (
                          <button
                            type="button"
                            disabled={isStitchingIdx !== null}
                            title="Stitch with next scan into 2-page wide spread"
                            aria-label={`Stitch page ${index + 1} with next`}
                            onClick={() => void handleStitchWithNext(index)}
                            className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-red-400 disabled:opacity-40"
                          >
                            <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        aria-label={`Remove page ${page.name}`}
                        onClick={() => removePage(page.id)}
                        className="rounded p-1 text-zinc-500 hover:bg-red-950/50 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })
            ) : (
              pages.map((page, index) => {
                const isWide = page.width > page.height * 1.05;
                const mappedBlock = resolvedBlockByPageId.get(page.id) ?? null;
                const canStitchNext =
                  Boolean(onStitchPages) &&
                  !page.excluded &&
                  !isWide &&
                  pages.some((p, i) => i > index && !p.excluded);
                return (
                  <div
                    key={page.id}
                    className={`flex items-center gap-2 rounded-lg border p-2 ${
                      page.excluded
                        ? 'border-zinc-800/60 bg-zinc-950/35 opacity-60'
                        : 'border-zinc-800 bg-zinc-950/70'
                    }`}
                  >
                    <span className="w-6 text-center font-mono-num text-xs font-semibold text-zinc-400">
                      {String(index + 1).padStart(2, '0')}
                    </span>
                    <button
                      type="button"
                      onClick={() => updateInspectedPageIndex(index)}
                      title="Click to enlarge page"
                      className="group relative h-12 w-9 shrink-0 overflow-hidden rounded border border-zinc-800 bg-zinc-900 focus:outline-none focus:ring-2 focus:ring-red-500"
                    >
                      <img
                        src={page.url}
                        alt={`Page ${index + 1}: ${page.name}`}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                      <span className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-hover:opacity-100">
                        <ZoomIn className="h-3.5 w-3.5 text-white" aria-hidden="true" />
                      </span>
                    </button>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-zinc-100">{page.name}</p>
                      <p className="mt-0.5 text-[11px] text-zinc-500 font-mono-num">
                        {page.width}×{page.height}
                        {isWide ? ' · Wide' : ''}
                        {page.excluded
                          ? ' · Skipped'
                          : mappedBlock !== null
                          ? ` · P${mappedBlock}`
                          : ''}
                        {page.blurs.length > 0 ? ` · ${page.blurs.length}b` : ''}
                      </p>
                    </div>

                    {parsedScriptPreview.length > 0 && (
                      <select
                        aria-label={`Script block mapping for page ${index + 1}`}
                        disabled={Boolean(page.excluded)}
                        value={page.scriptBlockNumber ?? ''}
                        onChange={(e) =>
                          updateScriptBlockBinding(
                            page.id,
                            e.target.value === '' ? null : Number(e.target.value)
                          )
                        }
                        title="Assign script [Page] block"
                        className="max-w-[82px] rounded border border-zinc-800 bg-zinc-900 px-1 py-1 text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none disabled:opacity-40"
                      >
                        <option value="">{mappedBlock !== null ? `Auto P${mappedBlock}` : 'Auto'}</option>
                        {parsedScriptPreview.map((blk) => (
                          <option key={blk.pageNumber} value={blk.pageNumber}>
                            [P{blk.pageNumber}]
                          </option>
                        ))}
                      </select>
                    )}

                    <select
                      aria-label={`Camera preset for page ${index + 1}`}
                      value={page.cameraPreset ?? 'scroll'}
                      onChange={(e) => updateCameraPreset(page.id, e.target.value as CameraPreset)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-1 py-1 text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none"
                    >
                      <option value="scroll">Scroll</option>
                      <option value="zoom-in">Zoom</option>
                      <option value="hold-panel">Hold</option>
                      <option value="climax-shake">Shake</option>
                    </select>

                    <select
                      aria-label={`Spread layout for page ${index + 1}`}
                      value={page.spreadMode}
                      onChange={(e) => updateSpreadMode(page.id, e.target.value as PageSpreadMode)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-1 py-1 text-[11px] text-zinc-300 focus:border-zinc-600 focus:outline-none"
                    >
                      <option value="auto">Auto</option>
                      <option value="two-column">2-Col</option>
                      <option value="wide">Wide</option>
                    </select>

                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        title={page.excluded ? 'Include scan in timeline' : 'Skip cover/divider scan'}
                        aria-label={page.excluded ? `Include page ${index + 1}` : `Skip page ${index + 1}`}
                        onClick={() => toggleExcludedPage(page.id)}
                        className={`rounded p-1 ${
                          page.excluded
                            ? 'text-amber-400 hover:bg-zinc-800'
                            : 'text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100'
                        }`}
                      >
                        {page.excluded ? (
                          <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                      </button>
                      {canStitchNext && (
                        <button
                          type="button"
                          disabled={isStitchingIdx !== null}
                          title="Stitch with next scan into 2-page wide spread"
                          aria-label={`Stitch page ${index + 1} with next`}
                          onClick={() => void handleStitchWithNext(index)}
                          className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-red-400 disabled:opacity-40"
                        >
                          <Columns2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        aria-label={`Move page ${index + 1} up`}
                        disabled={index === 0}
                        onClick={() => movePage(index, -1)}
                        className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                      >
                        <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move page ${index + 1} down`}
                        disabled={index === pages.length - 1}
                        onClick={() => movePage(index, 1)}
                        className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                      >
                        <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Remove page ${page.name}`}
                        onClick={() => removePage(page.id)}
                        className="rounded p-1 text-zinc-500 hover:bg-red-950/50 hover:text-red-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Column 2: Narration Script */}
        <section
          className={`flex flex-col gap-4 rounded-xl border border-zinc-800 bg-[#111114] p-5 ${
            isPagesExpanded ? 'lg:col-span-6' : 'lg:col-span-4'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">2. Narration Script</h2>
              <p className="text-xs text-zinc-400 font-mono-num">
                {parsedScriptPreview.length} page block{parsedScriptPreview.length === 1 ? '' : 's'} · {totalParsedLines} cue{totalParsedLines === 1 ? '' : 's'}
                {hasPendingScript ? ' · not yet applied' : cues.length > 0 ? ' · synced' : ''}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                onApplyScript(scriptRaw);
                setIsScriptDirty(false);
                setScriptNotice(`Applied ${parsedScriptPreview.length} page block(s) into ${totalParsedLines} subtitle cue(s).`);
              }}
              className={`rounded-lg px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
                hasPendingScript
                  ? 'bg-amber-400 text-zinc-950 hover:bg-amber-300'
                  : 'bg-zinc-100 text-zinc-950 hover:bg-zinc-300'
              }`}
            >
              {hasPendingScript ? 'Apply Script' : 'Parse Script'}
            </button>
          </div>

          <textarea
            aria-label="Narration script input"
            rows={14}
            dir="auto"
            value={scriptRaw}
            onChange={(e) => {
              onChangeScriptRaw(e.target.value);
              setIsScriptDirty(true);
              setScriptNotice(null);
            }}
            onPaste={(e) => {
              const pasted = e.clipboardData?.getData('text');
              if (typeof pasted !== 'string' || pasted.length === 0) return;
              const el = e.currentTarget;
              const start = el.selectionStart ?? scriptRaw.length;
              const end = el.selectionEnd ?? scriptRaw.length;
              const nextRaw = scriptRaw.slice(0, start) + pasted + scriptRaw.slice(end);
              const nextParsed = parseSubtitleScript(nextRaw);
              if (nextParsed.length > 0) {
                const nextLineCount = nextParsed.reduce((acc, p) => acc + p.lines.length, 0);
                window.setTimeout(() => {
                  onApplyScript(nextRaw);
                  setIsScriptDirty(false);
                  setScriptNotice(
                    `Auto-applied pasted script: ${nextParsed.length} page block(s) into ${nextLineCount} subtitle cue(s).`
                  );
                }, 0);
              }
            }}
            placeholder={`[Page 01]\nFirst sentence for page 1...\nSecond sentence for page 1...\n\n[Page 02]\nNarration for page 2...`}
            className="w-full flex-1 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-sm leading-relaxed text-zinc-100 placeholder:text-zinc-600 focus:border-zinc-600 focus:outline-none"
          />

          <div className="text-xs text-zinc-400">
            Pasting a script applies cues automatically. Supports <code className="font-mono text-zinc-300">[Page 01]</code>,{' '}
            <code className="font-mono text-zinc-300">Page 1:</code>, or{' '}
            <code className="font-mono text-zinc-300">&lt;substitute /&gt;</code> blocks.
          </div>

          {hasPendingScript && !scriptNotice && (
            <p className="text-xs font-medium text-amber-400">
              Your script edits haven&apos;t been applied to subtitle cues yet — click Apply Script above.
            </p>
          )}
          {scriptNotice && <p className="text-xs text-emerald-400">{scriptNotice}</p>}
        </section>

        {/* Column 3: Voice-Over Audio & BGM */}
        <section
          className={`flex flex-col gap-4 rounded-xl border border-zinc-800 bg-[#111114] p-5 ${
            isPagesExpanded ? 'lg:col-span-6' : 'lg:col-span-3'
          }`}
        >
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">3. Voice-Over</h2>
              <p className="text-xs text-zinc-400">WAV, MP3, or M4A</p>
            </div>
            <button
              type="button"
              onClick={() => audioInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-100 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-zinc-300 whitespace-nowrap shrink-0"
            >
              <AudioLines className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Upload Audio</span>
            </button>
            <input
              ref={audioInputRef}
              type="file"
              accept="audio/*"
              className="hidden"
              aria-label="Upload voice-over audio file"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) onUploadAudio(f);
                e.target.value = '';
              }}
            />
          </div>

          {audioInfo ? (
            <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
              <div>
                <p className="truncate text-xs font-semibold text-zinc-100">{audioInfo.name}</p>
                <p className="mt-0.5 text-xs text-zinc-400 font-mono-num">
                  {formatTimecode(audioInfo.durationSec)} · {(audioInfo.sampleRate / 1000).toFixed(1)} kHz
                </p>
              </div>

              <div
                aria-hidden="true"
                className="flex h-12 items-center gap-[2px] rounded border border-zinc-800/80 bg-[#09090b] px-2"
              >
                {audioInfo.peaks.slice(0, 64).map((peak, i) => (
                  <div
                    key={i}
                    className="flex-1 rounded-xs bg-red-500/80"
                    style={{ height: `${Math.max(8, Math.round(peak * 90))}%` }}
                  />
                ))}
              </div>

              <audio controls src={audioInfo.url} className="w-full h-8" />
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-zinc-800 bg-zinc-950/60 p-5 text-center">
              <AudioLines className="mb-2 h-5 w-5 text-zinc-500" aria-hidden="true" />
              <p className="text-xs font-medium text-zinc-300">No voice-over uploaded</p>
              <p className="mt-1 text-[11px] text-zinc-500">
                Upload narration audio to unlock waveform syncing and MP4 muxing.
              </p>
            </div>
          )}

          {/* Background Music (BGM) + Auto-Ducking */}
          <div className="flex flex-col gap-3 border-t border-zinc-800 pt-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-zinc-100">Background Music (BGM)</h3>
                <p className="text-[11px] text-zinc-500">Loops & auto-ducks under voice</p>
              </div>
              <button
                type="button"
                onClick={() => bgmInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
              >
                <Music2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{bgmInfo ? 'Replace BGM' : 'Add BGM'}</span>
              </button>
              <input
                ref={bgmInputRef}
                type="file"
                accept="audio/*"
                className="hidden"
                aria-label="Upload background music file"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) onUploadBgm(f);
                  e.target.value = '';
                }}
              />
            </div>

            {bgmInfo ? (
              <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-zinc-100">{bgmInfo.name}</p>
                    <p className="text-[11px] text-zinc-400 font-mono-num">
                      {formatTimecode(bgmInfo.durationSec)} loop
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label="Remove background music"
                    onClick={onRemoveBgm}
                    className="rounded p-1 text-zinc-500 hover:bg-red-950/50 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>

                <div className="flex flex-col gap-1">
                  <div className="flex justify-between text-[11px]">
                    <label htmlFor="bgm-vol-slider" className="text-zinc-300 font-medium">
                      Music Level
                    </label>
                    <span className="font-mono-num text-red-400">
                      {Math.round(bgmInfo.volume * 100)}%
                    </span>
                  </div>
                  <input
                    id="bgm-vol-slider"
                    type="range"
                    min={0.05}
                    max={1}
                    step={0.05}
                    value={bgmInfo.volume}
                    onChange={(e) => onUpdateBgm({ volume: Number(e.target.value) })}
                    className="w-full accent-red-600"
                  />
                </div>

                <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={bgmInfo.autoDuck}
                    onChange={(e) => onUpdateBgm({ autoDuck: e.target.checked })}
                    className="h-3.5 w-3.5 accent-red-600"
                  />
                  <span>Auto-duck BGM during narration cues</span>
                </label>
              </div>
            ) : (
              <p className="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/40 px-3 py-3 text-[11px] text-zinc-500">
                Optional: attach an ambient track. KomaCut automatically ducks music when voice cues speak.
              </p>
            )}
          </div>

          <div className="mt-auto border-t border-zinc-800 pt-3 text-xs leading-relaxed text-zinc-400">
            Next step: censor panels in <strong className="text-zinc-200">Blur Tool</strong>, then sync cues in <strong className="text-zinc-200">Voice Sync</strong>.
          </div>
        </section>
      </div>

      {/* Full-size Page Lightbox Modal */}
      {inspectedPageIndex !== null && pages[inspectedPageIndex] && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Inspect page ${inspectedPageIndex + 1}`}
          onClick={() => updateInspectedPageIndex(null)}
          className="fixed inset-0 z-50 flex flex-col bg-black/90 p-4 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="mx-auto flex w-full max-w-6xl items-center justify-between gap-4 rounded-lg border border-zinc-800 bg-[#111114] px-4 py-2.5"
          >
            <div className="min-w-0">
              <p className="truncate text-xs font-semibold text-zinc-100">
                <span className="font-mono-num text-red-400">
                  {String(inspectedPageIndex + 1).padStart(2, '0')} / {String(pages.length).padStart(2, '0')}
                </span>{' '}
                · {pages[inspectedPageIndex].name}
              </p>
              <p className="text-[11px] text-zinc-400 font-mono-num">
                {pages[inspectedPageIndex].width}×{pages[inspectedPageIndex].height}
                {pages[inspectedPageIndex].width > pages[inspectedPageIndex].height * 1.05
                  ? ' · Wide Spread'
                  : ''}
              </p>
            </div>

            <div className="flex items-center gap-2">
              <select
                aria-label="Lightbox camera preset"
                value={pages[inspectedPageIndex].cameraPreset ?? 'scroll'}
                onChange={(e) =>
                  updateCameraPreset(
                    pages[inspectedPageIndex].id,
                    e.target.value as CameraPreset
                  )
                }
                className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
              >
                <option value="scroll">Scroll</option>
                <option value="zoom-in">Zoom In</option>
                <option value="hold-panel">Hold Panel</option>
                <option value="climax-shake">Climax Shake</option>
              </select>

              <select
                aria-label="Lightbox spread layout"
                value={pages[inspectedPageIndex].spreadMode}
                onChange={(e) =>
                  updateSpreadMode(
                    pages[inspectedPageIndex].id,
                    e.target.value as PageSpreadMode
                  )
                }
                className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:border-zinc-600 focus:outline-none"
              >
                <option value="auto">Auto</option>
                <option value="two-column">2-Col</option>
                <option value="wide">Wide 16:9</option>
              </select>

              <button
                type="button"
                aria-label="Previous page"
                disabled={inspectedPageIndex === 0}
                onClick={() => updateInspectedPageIndex((i) => (i !== null && i > 0 ? i - 1 : i))}
                className="rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-30"
              >
                <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Next page"
                disabled={inspectedPageIndex === pages.length - 1}
                onClick={() =>
                  updateInspectedPageIndex((i) =>
                    i !== null && i < pages.length - 1 ? i + 1 : i
                  )
                }
                className="rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-200 hover:bg-zinc-800 disabled:opacity-30"
              >
                <ChevronRight className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Close page preview"
                onClick={() => updateInspectedPageIndex(null)}
                className="rounded-lg border border-zinc-700 bg-zinc-900 p-1.5 text-zinc-200 hover:bg-zinc-800"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div
            onClick={(e) => e.stopPropagation()}
            className="mx-auto mt-3 flex min-h-0 flex-1 items-center justify-center overflow-hidden"
          >
            <img
              src={pages[inspectedPageIndex].url}
              alt={`Full size Page ${inspectedPageIndex + 1}: ${pages[inspectedPageIndex].name}`}
              referrerPolicy="no-referrer"
              className="max-h-full max-w-full rounded-lg border border-zinc-800 bg-zinc-950 object-contain shadow-2xl"
            />
          </div>
        </div>
      )}
    </div>
  );
}
