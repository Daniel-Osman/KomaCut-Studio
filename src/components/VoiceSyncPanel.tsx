import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Crosshair,
  Download,
  ExternalLink,
  Keyboard,
  Maximize2,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  StepForward,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AudioTrackInfo,
  MangaPageItem,
  PageWindow,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';
import { blobToBase64 } from '../utils/audioUtils';
import {
  buildBakedPageCache,
  releaseBakedPageCache,
  renderStageFrame,
} from '../utils/canvasRenderer';
import { DEFAULT_SPREAD_SETTINGS } from '../utils/demoData';
import { exportToSrt, formatTimecode } from '../utils/parsers';
import {
  canvasXToTime,
  computeTimelineZoomWindow,
  getActiveCueAtTime,
  removeCueAndCompact,
  rippleShiftCuesFromIndex,
  sanitizeAlignedCues,
  snapCueBoundary,
  snapCueStartAndRipple,
  timeToCanvasX,
  zoomTimelineAtAnchor,
} from '../utils/timeline';

interface VoiceSyncPanelProps {
  isActive?: boolean;
  pages?: MangaPageItem[];
  settings?: SpreadSettings;
  imageCache?: Map<string, HTMLImageElement>;
  imagesVersion?: number;
  audioInfo: AudioTrackInfo | null;
  audioFileBlob: Blob | null;
  cues: SubtitleCue[];
  windows: PageWindow[];
  totalDuration: number;
  onChangeCues: (cues: SubtitleCue[]) => void;
  onResetProportional: () => void;
  onJumpToPreview?: (timeSec: number) => void;
  initialTimeSec?: number;
  initialZoomLevel?: number;
  initialViewStartSec?: number;
  onUiStateChange?: (patch: {
    syncTimeSec?: number;
    syncZoomLevel?: number;
    syncViewStartSec?: number;
  }) => void;
}

const ZOOM_STEPS = [1, 1.5, 2, 3, 4, 6, 8, 12, 16];

export function VoiceSyncPanel({
  isActive = true,
  pages = [],
  settings = DEFAULT_SPREAD_SETTINGS,
  imageCache,
  imagesVersion = 0,
  audioInfo,
  audioFileBlob,
  cues,
  windows,
  totalDuration,
  onChangeCues,
  onResetProportional,
  onJumpToPreview,
  initialTimeSec = 0,
  initialZoomLevel = 1,
  initialViewStartSec = 0,
  onUiStateChange,
}: VoiceSyncPanelProps) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const timelineCanvasRef = useRef<HTMLCanvasElement>(null);
  const miniStageCanvasRef = useRef<HTMLCanvasElement>(null);
  const rafRef = useRef<number | null>(null);
  const lastUiReportRef = useRef<number>(0);

  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(initialTimeSec);
  const [zoomLevel, setZoomLevel] = useState(initialZoomLevel);
  const [viewStartSec, setViewStartSec] = useState(initialViewStartSec);
  const [tapMode, setTapMode] = useState(false);
  const [tapCueIndex, setTapCueIndex] = useState(0);
  const [isAutoSyncing, setIsAutoSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [skippedCueIds, setSkippedCueIds] = useState<string[]>([]);

  const cuesRef = useRef(cues);
  cuesRef.current = cues;
  const tapIndexRef = useRef(tapCueIndex);
  tapIndexRef.current = tapCueIndex;
  const onUiStateChangeRef = useRef(onUiStateChange);
  onUiStateChangeRef.current = onUiStateChange;

  const zoomWindow = useMemo(
    () => computeTimelineZoomWindow(totalDuration, zoomLevel, viewStartSec),
    [totalDuration, zoomLevel, viewStartSec]
  );
  const zoomWindowRef = useRef(zoomWindow);
  zoomWindowRef.current = zoomWindow;

  const bakedMiniCache = useMemo(() => {
    if (!imageCache || pages.length === 0) return undefined;
    return buildBakedPageCache(pages, imageCache, 1280);
  }, [pages, imageCache, imagesVersion]);

  useEffect(() => {
    return () => {
      releaseBakedPageCache(bakedMiniCache);
    };
  }, [bakedMiniCache]);

  const activeWindowsAtTime = useMemo(
    () =>
      windows.filter(
        (w) => currentTime >= w.enterStart && currentTime <= w.exitEnd
      ),
    [windows, currentTime]
  );
  const activeCueNow = useMemo(
    () => getActiveCueAtTime(cues, currentTime),
    [cues, currentTime]
  );

  // Keep viewStartSec clamped when totalDuration or zoomLevel changes
  useEffect(() => {
    if (zoomWindow.viewStartSec !== viewStartSec) {
      setViewStartSec(zoomWindow.viewStartSec);
    }
  }, [zoomWindow.viewStartSec, viewStartSec]);

  // Sync audio element initial timestamp when loaded
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio || initialTimeSec <= 0) return;
    const syncInitial = () => {
      const target = Math.min(initialTimeSec, Math.max(0, audio.duration || initialTimeSec));
      if (Math.abs(audio.currentTime - target) > 0.1) {
        audio.currentTime = target;
      }
    };
    if (audio.readyState >= 1) {
      syncInitial();
    } else {
      audio.addEventListener('loadedmetadata', syncInitial, { once: true });
      return () => audio.removeEventListener('loadedmetadata', syncInitial);
    }
  }, [audioInfo?.url, initialTimeSec]);

  // Sync audio time smoothly & auto-follow playhead when zoomed
  useEffect(() => {
    const tick = () => {
      if (audioRef.current) {
        const t = audioRef.current.currentTime;
        setCurrentTime(t);
        const zw = zoomWindowRef.current;
        let nextViewStart = zw.viewStartSec;
        if (zw.zoomLevel > 1 && (t < zw.viewStartSec || t > zw.viewEndSec)) {
          const next = computeTimelineZoomWindow(totalDuration, zw.zoomLevel, t - zw.viewDurationSec * 0.15);
          nextViewStart = next.viewStartSec;
          setViewStartSec(nextViewStart);
        }
        const now = performance.now();
        if (now - lastUiReportRef.current >= 450) {
          lastUiReportRef.current = now;
          onUiStateChangeRef.current?.({
            syncTimeSec: Number(t.toFixed(2)),
            syncViewStartSec: Number(nextViewStart.toFixed(2)),
          });
        }
        if (audioRef.current.ended) {
          setIsPlaying(false);
          setTapMode(false);
        }
      }
      if (isPlaying) {
        rafRef.current = requestAnimationFrame(tick);
      }
    };

    if (isPlaying) {
      rafRef.current = requestAnimationFrame(tick);
    }
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [isPlaying, totalDuration]);

  // Pause audio if switching away from Voice Sync tab (preserving playhead & zoom)
  useEffect(() => {
    if (isActive) return;
    if (audioRef.current && !audioRef.current.paused) {
      audioRef.current.pause();
    }
    setIsPlaying(false);
    setTapMode(false);
  }, [isActive]);

  // Spacebar listener when Tap-to-Sync is active
  useEffect(() => {
    if (!isActive || !tapMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        e.preventDefault();
        handleMarkNextCue();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  // Non-passive wheel listener on waveform canvas for smooth cursor-anchored zoom & pan
  useEffect(() => {
    const canvas = timelineCanvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const zw = zoomWindowRef.current;

      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        const shiftSec = (delta / Math.max(200, rect.width)) * zw.viewDurationSec * 0.8;
        const next = computeTimelineZoomWindow(totalDuration, zw.zoomLevel, zw.viewStartSec + shiftSec);
        setViewStartSec(next.viewStartSec);
        onUiStateChangeRef.current?.({ syncViewStartSec: Number(next.viewStartSec.toFixed(2)) });
      } else {
        const factor = e.deltaY < 0 ? 1.35 : 1 / 1.35;
        const nextZoom = Math.max(1, Math.min(16, Number((zw.zoomLevel * factor).toFixed(2))));
        const next = zoomTimelineAtAnchor(totalDuration, zw, nextZoom, ratio);
        setZoomLevel(next.zoomLevel);
        setViewStartSec(next.viewStartSec);
        onUiStateChangeRef.current?.({
          syncZoomLevel: next.zoomLevel,
          syncViewStartSec: Number(next.viewStartSec.toFixed(2)),
        });
      }
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, [totalDuration]);

  // Paint Waveform + Time Ruler + Cue Blocks + Page Windows Canvas
  useEffect(() => {
    const canvas = timelineCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const zw = zoomWindow;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, w, h);

    // Top Band: Page Window Spans
    const pageBandH = 24;
    ctx.fillStyle = '#111114';
    ctx.fillRect(0, 0, w, pageBandH);

    windows.forEach((win, i) => {
      if (win.exitEnd < zw.viewStartSec || win.enterStart > zw.viewEndSec) return;
      const x1 = timeToCanvasX(win.enterStart, zw, w);
      const x2 = timeToCanvasX(win.exitEnd, zw, w);
      const drawX = Math.max(0, x1);
      const drawW = Math.min(w, x2) - drawX;
      if (drawW <= 0) return;

      ctx.fillStyle = i % 2 === 0 ? 'rgba(220, 38, 38, 0.16)' : 'rgba(63, 63, 70, 0.28)';
      ctx.fillRect(drawX, 2, Math.max(2, drawW), pageBandH - 4);
      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.strokeRect(drawX, 2, Math.max(2, drawW), pageBandH - 4);

      if (drawW >= 48) {
        ctx.fillStyle = '#e4e4e7';
        ctx.font = '600 11px "JetBrains Mono", monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(`P${String(win.pageIndex + 1).padStart(2, '0')} (${win.slot})`, drawX + 6, pageBandH / 2);
      }
    });

    // Time Ruler Grid & Ticks
    const rulerTop = pageBandH;
    const rulerH = 18;
    ctx.fillStyle = '#0d0d10';
    ctx.fillRect(0, rulerTop, w, rulerH);

    const targetTicks = 10;
    const rawStep = zw.viewDurationSec / targetTicks;
    const niceSteps = [0.2, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const tickStep = niceSteps.find((s) => s >= rawStep) ?? 60;
    const firstTick = Math.ceil(zw.viewStartSec / tickStep) * tickStep;

    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.textBaseline = 'middle';
    for (let t = firstTick; t <= zw.viewEndSec + 0.001; t += tickStep) {
      const tx = timeToCanvasX(t, zw, w);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(tx, rulerTop);
      ctx.lineTo(tx, h - 32);
      ctx.stroke();

      ctx.fillStyle = '#71717a';
      const label = tickStep < 1 ? `${t.toFixed(1)}s` : formatTimecode(t).slice(0, 5);
      ctx.fillText(label, tx + 3, rulerTop + rulerH / 2);
    }

    // Middle Band: Waveform Peaks
    const waveTop = rulerTop + rulerH + 4;
    const waveH = h - waveTop - 36;
    const waveMid = waveTop + waveH / 2;

    if (audioInfo && audioInfo.peaks.length > 0 && audioInfo.durationSec > 0) {
      const peaks = audioInfo.peaks;
      const peakStepSec = audioInfo.durationSec / peaks.length;
      const startIdx = Math.max(0, Math.floor(zw.viewStartSec / peakStepSec) - 1);
      const endIdx = Math.min(peaks.length - 1, Math.ceil(zw.viewEndSec / peakStepSec) + 1);
      const barW = Math.max(2, (peakStepSec / zw.viewDurationSec) * w);

      for (let idx = startIdx; idx <= endIdx; idx++) {
        const peakSec = idx * peakStepSec;
        const bx = timeToCanvasX(peakSec, zw, w);
        const bh = Math.max(3, peaks[idx] * (waveH * 0.86));
        ctx.fillStyle = peakSec <= currentTime ? '#ef4444' : '#3f3f46';
        ctx.fillRect(bx, waveMid - bh / 2, Math.max(1.5, barW - 1), bh);
      }
    } else {
      ctx.fillStyle = '#52525b';
      ctx.font = '500 12px "Plus Jakarta Sans", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Upload voice-over audio to inspect waveform peaks', w / 2, waveMid);
      ctx.textAlign = 'left';
    }

    // Bottom Band: Subtitle Cue Regions
    const cueBandY = h - 30;
    const cueBandH = 26;
    cues.forEach((cue, idx) => {
      if (cue.endSec < zw.viewStartSec || cue.startSec > zw.viewEndSec) return;
      const cx1 = Math.max(0, timeToCanvasX(cue.startSec, zw, w));
      const cx2 = Math.min(w, timeToCanvasX(cue.endSec, zw, w));
      const cw = cx2 - cx1;
      if (cw <= 0) return;

      const isCurrent = currentTime >= cue.startSec && currentTime <= cue.endSec;
      ctx.fillStyle = isCurrent ? 'rgba(220, 38, 38, 0.38)' : 'rgba(39, 39, 42, 0.75)';
      ctx.fillRect(cx1, cueBandY, Math.max(2, cw - 1), cueBandH);
      ctx.strokeStyle = isCurrent ? '#ef4444' : '#52525b';
      ctx.strokeRect(cx1, cueBandY, Math.max(2, cw - 1), cueBandH);

      if (cw >= 24) {
        ctx.fillStyle = '#f4f4f5';
        ctx.font = '600 11px "JetBrains Mono", monospace';
        ctx.textBaseline = 'middle';
        ctx.fillText(`#${idx + 1}`, cx1 + 5, cueBandY + cueBandH / 2);
      }
    });

    // Playhead (only if within zoomed viewport)
    if (currentTime >= zw.viewStartSec && currentTime <= zw.viewEndSec) {
      const px = timeToCanvasX(currentTime, zw, w);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, h);
      ctx.stroke();
    }
  }, [audioInfo, cues, windows, currentTime, zoomWindow]);

  // Paint side-by-side live miniature manga spread canvas synced to Voice Sync playhead
  useEffect(() => {
    if (!isActive || !miniStageCanvasRef.current || !imageCache) return;
    const canvas = miniStageCanvasRef.current;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    renderStageFrame(
      ctx,
      canvas.width,
      canvas.height,
      currentTime,
      pages,
      windows,
      cues,
      settings,
      imageCache,
      bakedMiniCache
    );
  }, [isActive, currentTime, pages, windows, cues, settings, imageCache, imagesVersion, bakedMiniCache]);

  const handleZoomStep = (direction: 1 | -1) => {
    const anchorRatio =
      currentTime >= zoomWindow.viewStartSec && currentTime <= zoomWindow.viewEndSec
        ? (currentTime - zoomWindow.viewStartSec) / Math.max(0.01, zoomWindow.viewDurationSec)
        : 0.5;

    let nextZoom = zoomLevel;
    if (direction > 0) {
      nextZoom = ZOOM_STEPS.find((z) => z > zoomLevel + 0.05) ?? 16;
    } else {
      const lower = [...ZOOM_STEPS].reverse().find((z) => z < zoomLevel - 0.05);
      nextZoom = lower ?? 1;
    }
    const next = zoomTimelineAtAnchor(totalDuration, zoomWindow, nextZoom, anchorRatio);
    setZoomLevel(next.zoomLevel);
    setViewStartSec(next.viewStartSec);
    onUiStateChange?.({
      syncZoomLevel: next.zoomLevel,
      syncViewStartSec: Number(next.viewStartSec.toFixed(2)),
    });
  };

  const handleResetZoom = () => {
    setZoomLevel(1);
    setViewStartSec(0);
    onUiStateChange?.({ syncZoomLevel: 1, syncViewStartSec: 0 });
  };

  const togglePlay = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (isPlaying) {
      audio.pause();
      setIsPlaying(false);
      onUiStateChange?.({ syncTimeSec: Number(audio.currentTime.toFixed(2)) });
    } else {
      await audio.play();
      setIsPlaying(true);
    }
  };

  const seekTo = (sec: number) => {
    const clamped = Math.max(0, Math.min(totalDuration, sec));
    setCurrentTime(clamped);
    if (audioRef.current) {
      audioRef.current.currentTime = clamped;
    }
    onUiStateChange?.({ syncTimeSec: Number(clamped.toFixed(2)) });
  };

  const handleMarkNextCue = () => {
    const t = audioRef.current ? audioRef.current.currentTime : currentTime;
    const idx = tapIndexRef.current;
    const updated = snapCueBoundary(cuesRef.current, idx, t);
    onChangeCues(updated);
    if (idx + 1 < cuesRef.current.length) {
      setTapCueIndex(idx + 1);
    } else {
      setTapMode(false);
      setSyncMessage('Completed Tap-to-Sync across all subtitle cues.');
    }
  };

  const handleToggleTapMode = async (startFromIdx = 0) => {
    if (tapMode) {
      setTapMode(false);
      if (audioRef.current && isPlaying) {
        audioRef.current.pause();
        setIsPlaying(false);
      }
      return;
    }

    if (!audioRef.current || cues.length === 0) return;
    const safeIdx = Math.max(0, Math.min(cues.length - 1, startFromIdx));
    const startPos = safeIdx === 0 ? 0 : Math.max(0, cues[safeIdx].startSec - 0.6);
    setTapCueIndex(safeIdx);
    setTapMode(true);
    setSyncError(null);
    setSyncMessage(
      safeIdx === 0
        ? 'Tap Spacebar (or click Mark End of Cue) as each sentence ends.'
        : `Tap-to-Sync starting from Cue #${safeIdx + 1} (${formatTimecode(startPos)}). Press Spacebar when it ends.`
    );
    audioRef.current.currentTime = startPos;
    setCurrentTime(startPos);
    await audioRef.current.play();
    setIsPlaying(true);
  };

  const handleAutoAlignAi = async () => {
    if (cues.length === 0) {
      setSyncError('Parse your narration script first before running AI alignment.');
      return;
    }
    if (!audioInfo) {
      setSyncError('Upload a voice-over audio file first.');
      return;
    }

    setIsAutoSyncing(true);
    setSyncError(null);
    setSyncMessage(null);

    try {
      let audioBase64: string | undefined;
      let audioAssetUrl: string | undefined;
      if (audioFileBlob) {
        audioBase64 = await blobToBase64(audioFileBlob);
      } else if (audioInfo.url.startsWith('/assets/')) {
        audioAssetUrl = audioInfo.url;
      } else if (!audioInfo.isDemo) {
        const res = await fetch(audioInfo.url);
        const blob = await res.blob();
        audioBase64 = await blobToBase64(blob);
      }

      const resp = await fetch('/api/sync-audio', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          audioBase64,
          audioAssetUrl,
          useDemoAudio: Boolean(audioInfo.isDemo && !audioFileBlob),
          mimeType: audioInfo.mimeType,
          cues: cues.map((c) => ({ id: c.id, pageNumber: c.pageNumber, text: c.text })),
          totalDurationSec: audioInfo.durationSec,
        }),
      });

      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'AI alignment failed.');
      }

      const { cues: sanitized, skippedIds, updatedCount } = sanitizeAlignedCues(
        cues,
        data.aligned || [],
        audioInfo.durationSec
      );

      onChangeCues(sanitized);
      setSkippedCueIds(skippedIds);
      if (skippedIds.length > 0) {
        setSyncMessage(
          `Aligned ${updatedCount} cue(s). AI detected ${skippedIds.length} unspoken/skipped line(s) in the audio and kept later cues synced.`
        );
      } else {
        setSyncMessage(`Aligned all ${updatedCount} subtitle cue(s) cleanly to voice-over narration.`);
      }
    } catch (err) {
      setSyncError(err instanceof Error ? err.message : 'AI alignment error.');
    } finally {
      setIsAutoSyncing(false);
    }
  };

  const handleDownloadSrt = () => {
    const srt = exportToSrt(cues);
    const blob = new Blob([srt], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'komacut-subtitles.srt';
    a.click();
    URL.revokeObjectURL(url);
  };

  const updateCue = (id: string, patch: Partial<SubtitleCue>) => {
    onChangeCues(cues.map((c) => (c.id === id ? { ...c, ...patch } : c)));
    setSkippedCueIds((prev) => prev.filter((sid) => sid !== id));
  };

  const handleSnapCueToPlayhead = (idx: number) => {
    const updated = snapCueStartAndRipple(cues, idx, currentTime);
    onChangeCues(updated);
    setSyncError(null);
    setSyncMessage(
      `Anchored Cue #${idx + 1} and all following cues to ${formatTimecode(currentTime)}.`
    );
  };

  const handleRippleNudgeCue = (idx: number, deltaSec: number) => {
    const updated = rippleShiftCuesFromIndex(cues, idx, deltaSec);
    onChangeCues(updated);
    setSyncError(null);
    setSyncMessage(
      `Shifted Cue #${idx + 1} and all following cues by ${deltaSec > 0 ? '+' : ''}${deltaSec.toFixed(1)}s.`
    );
  };

  const handleDeleteCue = (idx: number) => {
    const target = cues[idx];
    if (!target) return;
    const updated = removeCueAndCompact(cues, idx, true);
    onChangeCues(updated);
    setSkippedCueIds((prev) => prev.filter((id) => id !== target.id));
    setSyncError(null);
    setSyncMessage(
      `Removed Cue #${idx + 1} and compacted following cues into its slot.`
    );
  };

  const handleRemoveAllSkippedCues = () => {
    if (skippedCueIds.length === 0) return;
    const skippedSet = new Set(skippedCueIds);
    let next = [...cues];
    for (let i = next.length - 1; i >= 0; i--) {
      if (skippedSet.has(next[i].id)) {
        next = removeCueAndCompact(next, i, true);
      }
    }
    onChangeCues(next);
    setSkippedCueIds([]);
    setSyncMessage('Removed all AI-flagged unspoken cues cleanly.');
  };

  const maxViewStart = Math.max(0, totalDuration - zoomWindow.viewDurationSec);

  return (
    <div className="mx-auto flex w-full max-w-[1440px] flex-col gap-5 p-6">
      {audioInfo && <audio ref={audioRef} src={audioInfo.url} preload="auto" />}

      {/* Top Transport & Sync Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-zinc-800 bg-[#111114] p-4">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            disabled={!audioInfo}
            onClick={togglePlay}
            className="inline-flex items-center gap-2 rounded-lg bg-zinc-100 px-4 py-2 text-xs font-semibold text-zinc-950 transition-colors hover:bg-zinc-300 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" aria-hidden="true" /> : <Play className="h-3.5 w-3.5" aria-hidden="true" />}
            <span>{isPlaying ? 'Pause Audio' : 'Play Audio'}</span>
          </button>

          <span className="font-mono-num text-xs text-zinc-300">
            {formatTimecode(currentTime)} / {formatTimecode(totalDuration)}
          </span>

          <button
            type="button"
            disabled={!audioInfo || cues.length === 0}
            onClick={() => void handleToggleTapMode(0)}
            className={`inline-flex items-center gap-2 rounded-lg border px-3.5 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 ${
              tapMode
                ? 'border-red-500 bg-red-600 text-white hover:bg-red-700'
                : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:bg-zinc-800 disabled:opacity-40'
            }`}
          >
            <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{tapMode ? 'Stop Tap-to-Sync' : 'Tap Spacebar to Sync'}</span>
          </button>

          {tapMode && (
            <button
              type="button"
              onClick={handleMarkNextCue}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-bold text-zinc-950 hover:bg-amber-400 whitespace-nowrap shrink-0"
            >
              <StepForward className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Mark End of Cue #{tapCueIndex + 1}</span>
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            disabled={isAutoSyncing || !audioInfo || cues.length === 0}
            onClick={handleAutoAlignAi}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-zinc-100 transition-colors hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Sparkles className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
            <span>{isAutoSyncing ? 'Aligning...' : 'Auto-Align with AI'}</span>
          </button>

          <button
            type="button"
            disabled={cues.length === 0}
            onClick={onResetProportional}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Reset Proportional</span>
          </button>

          <button
            type="button"
            disabled={cues.length === 0}
            onClick={handleDownloadSrt}
            className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Export .SRT</span>
          </button>
        </div>
      </div>

      {syncMessage && <p className="text-xs text-emerald-400">{syncMessage}</p>}
      {syncError && <p className="text-xs text-red-400">{syncError}</p>}

      {skippedCueIds.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-700/60 bg-amber-950/20 px-4 py-3 text-xs text-amber-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" aria-hidden="true" />
            <span>
              <strong>{skippedCueIds.length} script line(s)</strong> were not heard in your uploaded voice-over audio. They are highlighted below so following scenes stay locked.
            </span>
          </div>
          <button
            type="button"
            onClick={handleRemoveAllSkippedCues}
            className="rounded-lg border border-amber-600/70 bg-amber-900/50 px-3 py-1.5 text-[11px] font-semibold text-amber-100 hover:bg-amber-800/70 whitespace-nowrap shrink-0"
          >
            Remove Missing Cues ({skippedCueIds.length})
          </button>
        </div>
      )}

      {/* Active Tap-to-Sync Cue Banner */}
      {tapMode && cues[tapCueIndex] && (
        <div className="rounded-xl border border-red-800/70 bg-red-950/20 p-4">
          <div className="flex items-center justify-between text-xs text-red-300">
            <span className="font-mono-num font-semibold">
              Listening to Cue #{tapCueIndex + 1} · Page {cues[tapCueIndex].pageNumber}
            </span>
            <span>Press SPACE when this sentence ends</span>
          </div>
          <p
            dir={cues[tapCueIndex].isRtl ? 'rtl' : 'ltr'}
            className="mt-2 font-arabic text-lg font-bold text-white"
          >
            {cues[tapCueIndex].text}
          </p>
        </div>
      )}

      {/* Waveform + Cue Timeline Canvas with Zoom & Pan */}
      <div className="flex flex-col gap-2.5 rounded-xl border border-zinc-800 bg-[#111114] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-zinc-400">
          <span>
            Click anywhere on the waveform timeline to seek playhead · Scroll mouse wheel to zoom
          </span>

          <div className="flex flex-wrap items-center gap-2">
            {zoomWindow.zoomLevel > 1 && (
              <span className="font-mono-num text-[11px] text-zinc-400">
                {formatTimecode(zoomWindow.viewStartSec)} – {formatTimecode(zoomWindow.viewEndSec)}
              </span>
            )}

            <div className="inline-flex items-center rounded-lg border border-zinc-700 bg-zinc-950 p-0.5">
              <button
                type="button"
                aria-label="Zoom out waveform"
                disabled={zoomWindow.zoomLevel <= 1}
                onClick={() => handleZoomStep(-1)}
                className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
              >
                <ZoomOut className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <span
                data-testid="waveform-zoom-readout"
                className="min-w-[44px] px-1.5 text-center font-mono-num text-[11px] font-semibold text-zinc-200"
              >
                {zoomWindow.zoomLevel.toFixed(1)}x
              </span>
              <button
                type="button"
                aria-label="Zoom in waveform"
                disabled={zoomWindow.zoomLevel >= 16}
                onClick={() => handleZoomStep(1)}
                className="rounded p-1.5 text-zinc-300 hover:bg-zinc-800 disabled:opacity-35"
              >
                <ZoomIn className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            {zoomWindow.zoomLevel > 1 && (
              <button
                type="button"
                aria-label="Reset waveform zoom"
                onClick={handleResetZoom}
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap shrink-0"
              >
                <Maximize2 className="h-3 w-3" aria-hidden="true" />
                <span>Fit 1x</span>
              </button>
            )}

            <span className="font-mono-num text-zinc-500">
              {cues.length} cues · {windows.length} beats
            </span>
          </div>
        </div>

        <canvas
          ref={timelineCanvasRef}
          width={1320}
          height={166}
          data-testid="waveform-timeline-canvas"
          data-zoom={zoomWindow.zoomLevel.toFixed(1)}
          onClick={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            seekTo(canvasXToTime(ratio, zoomWindow));
          }}
          className="h-[166px] w-full cursor-pointer rounded-lg border border-zinc-800"
        />

        {zoomWindow.zoomLevel > 1 && maxViewStart > 0 && (
          <div className="flex items-center gap-3 pt-0.5">
            <label htmlFor="waveform-pan-slider" className="text-[11px] text-zinc-400 whitespace-nowrap shrink-0">
              Pan View
            </label>
            <input
              id="waveform-pan-slider"
              type="range"
              aria-label="Pan zoomed waveform timeline"
              min={0}
              max={maxViewStart}
              step={0.05}
              value={zoomWindow.viewStartSec}
              onChange={(e) => {
                const val = Number(e.target.value);
                setViewStartSec(val);
                onUiStateChange?.({ syncViewStartSec: Number(val.toFixed(2)) });
              }}
              className="w-full accent-red-600 cursor-pointer"
            />
          </div>
        )}
      </div>

      {/* Side-by-Side Live Manga Stage + Cue Timing Editor */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left Sticky Stage: Live Active Spread Preview & Clickable Page Storyboard */}
        <aside className="flex flex-col gap-3 rounded-xl border border-zinc-800 bg-[#111114] p-4 lg:col-span-5 lg:sticky lg:top-20 lg:self-start">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">Live Manga Sync Monitor</h2>
              <p className="text-[11px] text-zinc-400 font-mono-num">
                {activeWindowsAtTime.length > 0
                  ? activeWindowsAtTime
                      .map((w) => `P${String(w.pageIndex + 1).padStart(2, '0')} (${w.slot})`)
                      .join(' + ')
                  : 'Waiting on timeline'}
                {activeCueNow ? ` · Block [Page ${activeCueNow.pageNumber}]` : ''}
              </p>
            </div>
            {onJumpToPreview && (
              <button
                type="button"
                onClick={() => onJumpToPreview(currentTime)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-semibold text-zinc-200 hover:border-red-600 hover:text-white whitespace-nowrap shrink-0"
              >
                <ExternalLink className="h-3 w-3 text-red-400" aria-hidden="true" />
                <span>Open Preview Here</span>
              </button>
            )}
          </div>

          <div className="overflow-hidden rounded-lg border border-zinc-800 bg-black">
            {pages.length > 0 && imageCache ? (
              <canvas
                ref={miniStageCanvasRef}
                width={768}
                height={432}
                data-testid="sync-mini-stage-canvas"
                className="aspect-video w-full block bg-[#050507]"
              />
            ) : (
              <div className="flex aspect-video w-full items-center justify-center bg-[#050507] px-4 text-center text-xs text-zinc-500">
                Upload manga pages in Import &amp; Order to inspect live side-by-side spread sync here.
              </div>
            )}
          </div>

          {activeCueNow && (
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/90 px-3 py-2">
              <div className="flex items-center justify-between text-[10px] text-zinc-400 font-mono-num">
                <span>Active Cue · Page {activeCueNow.pageNumber}</span>
                <span>
                  {formatTimecode(activeCueNow.startSec)} → {formatTimecode(activeCueNow.endSec)}
                </span>
              </div>
              <p
                dir={activeCueNow.isRtl ? 'rtl' : 'ltr'}
                className={`mt-1 text-xs leading-relaxed text-zinc-100 ${
                  activeCueNow.isRtl ? 'font-arabic text-right' : 'text-left'
                }`}
              >
                {activeCueNow.text}
              </p>
            </div>
          )}

          {windows.length > 0 && (
            <div className="flex flex-col gap-1.5 border-t border-zinc-800 pt-3">
              <div className="flex items-center justify-between text-[11px] text-zinc-400">
                <span className="font-medium text-zinc-300">Click Page to Jump Playhead</span>
                <span className="font-mono-num">{windows.length} visual beats</span>
              </div>
              <div className="grid max-h-[220px] grid-cols-3 gap-2 overflow-y-auto pr-1 sm:grid-cols-4">
                {windows.map((win, idx) => {
                  const pg = pages[win.pageIndex];
                  if (!pg) return null;
                  const isVisuallyActive =
                    currentTime >= win.enterStart && currentTime <= win.exitEnd;
                  return (
                    <button
                      key={`${pg.id}-${idx}`}
                      type="button"
                      onClick={() => seekTo(win.enterStart + 0.05)}
                      title={`Jump to Page ${win.pageIndex + 1} (${win.slot}) @ ${formatTimecode(win.enterStart)}`}
                      className={`group flex flex-col overflow-hidden rounded-md border text-left transition-colors ${
                        isVisuallyActive
                          ? 'border-red-500 bg-red-950/25'
                          : 'border-zinc-800 bg-zinc-950 hover:border-zinc-600'
                      }`}
                    >
                      <div className="aspect-[3/4] w-full overflow-hidden bg-black">
                        <img
                          src={pg.url}
                          alt={`Jump to page ${win.pageIndex + 1}`}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <div className="flex items-center justify-between px-1.5 py-1 text-[10px] font-mono-num">
                        <span className={isVisuallyActive ? 'font-bold text-red-300' : 'text-zinc-300'}>
                          P{String(win.pageIndex + 1).padStart(2, '0')}
                        </span>
                        <span className="text-zinc-500">{formatTimecode(win.enterStart).slice(0, 5)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </aside>

        {/* Right Scrollable Cue Timing Table */}
        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-[#111114] lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-950/70 px-3.5 py-2.5 text-[11px] text-zinc-400">
            <span>
              Use <strong className="text-zinc-200">Anchor</strong> to pull a cue &amp; all following lines to the playhead, <strong className="text-zinc-200">±0.5s</strong> to ripple-nudge, or <strong className="text-zinc-200">Tap</strong> to re-sync from any row.
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-zinc-800 bg-zinc-950/60 text-zinc-400">
                  <th className="px-3 py-3 font-semibold">#</th>
                  <th className="px-2 py-3 font-semibold">Block</th>
                  <th className="px-2 py-3 font-semibold">Start (s)</th>
                  <th className="px-2 py-3 font-semibold">End (s)</th>
                  <th className="px-3 py-3 font-semibold">Subtitle Text</th>
                  <th className="px-3 py-3 text-right font-semibold">Sync &amp; Tools</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-800/70">
                {cues.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-center text-zinc-500">
                      No subtitle cues parsed yet. Add your script in Import &amp; Order.
                    </td>
                  </tr>
                ) : (
                  cues.map((cue, idx) => {
                    const isActive = currentTime >= cue.startSec && currentTime <= cue.endSec;
                    const isAiSkipped = skippedCueIds.includes(cue.id);
                    const isTooShort = cue.endSec - cue.startSec < 0.4;
                    const hasOverlapPrev = idx > 0 && cue.startSec < cues[idx - 1].endSec - 0.05;
                    const rowWarn = isAiSkipped || hasOverlapPrev || isTooShort;
                    return (
                      <tr
                        key={cue.id}
                        className={
                          isActive
                            ? 'bg-red-950/20'
                            : rowWarn
                            ? 'bg-amber-950/15 hover:bg-amber-950/25'
                            : 'hover:bg-zinc-900/40'
                        }
                      >
                        <td className="px-3 py-2.5 font-mono-num text-zinc-400">
                          <button
                            type="button"
                            onClick={() => seekTo(cue.startSec)}
                            className="inline-flex items-center gap-1 hover:text-white"
                            title={
                              isAiSkipped
                                ? 'AI flagged this line as skipped/omitted in voice-over audio'
                                : hasOverlapPrev
                                ? 'Overlaps previous cue'
                                : isTooShort
                                ? 'Very short cue (< 0.4s) — check if audio skipped this line'
                                : 'Seek playhead to cue start'
                            }
                          >
                            <span>{idx + 1}</span>
                            {rowWarn && (
                              <AlertTriangle className="h-3 w-3 text-amber-400 shrink-0" aria-hidden="true" />
                            )}
                          </button>
                        </td>
                        <td className="px-2 py-2.5 font-mono-num">
                          <button
                            type="button"
                            onClick={() => seekTo(cue.startSec)}
                            className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] font-semibold text-zinc-200 hover:border-red-500 hover:text-white whitespace-nowrap"
                            title="Jump waveform & page preview to this cue"
                          >
                            P{String(cue.pageNumber).padStart(2, '0')}
                          </button>
                        </td>
                        <td className="px-2 py-2.5">
                          <input
                            type="number"
                            step="0.1"
                            min="0"
                            aria-label={`Start time for cue ${idx + 1}`}
                            value={cue.startSec}
                            onChange={(e) =>
                              updateCue(cue.id, { startSec: Math.max(0, Number(e.target.value)) })
                            }
                            className="w-16 rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 font-mono-num text-zinc-100 focus:border-zinc-600 focus:outline-none"
                          />
                        </td>
                        <td className="px-2 py-2.5">
                          <input
                            type="number"
                            step="0.1"
                            min="0.1"
                            aria-label={`End time for cue ${idx + 1}`}
                            value={cue.endSec}
                            onChange={(e) =>
                              updateCue(cue.id, {
                                endSec: Math.max(cue.startSec + 0.1, Number(e.target.value)),
                              })
                            }
                            className="w-16 rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 font-mono-num text-zinc-100 focus:border-zinc-600 focus:outline-none"
                          />
                        </td>
                        <td className="px-3 py-2.5 min-w-[200px]">
                          <textarea
                            rows={2}
                            dir={cue.isRtl ? 'rtl' : 'ltr'}
                            aria-label={`Subtitle text for cue ${idx + 1}`}
                            value={cue.text}
                            onChange={(e) => updateCue(cue.id, { text: e.target.value })}
                            className={`w-full resize-none rounded border border-transparent bg-transparent px-1.5 py-1 text-sm leading-relaxed text-zinc-100 hover:border-zinc-800 focus:border-zinc-700 focus:bg-zinc-950 focus:outline-none ${
                              cue.isRtl ? 'font-arabic text-right' : 'text-left'
                            }`}
                          />
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="flex flex-wrap items-center justify-end gap-1">
                            <button
                              type="button"
                              aria-label={`Play from cue ${idx + 1}`}
                              onClick={async () => {
                                seekTo(cue.startSec);
                                if (audioRef.current && !isPlaying) {
                                  await audioRef.current.play();
                                  setIsPlaying(true);
                                }
                              }}
                              className="rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
                            >
                              Play
                            </button>
                            <button
                              type="button"
                              disabled={!audioInfo}
                              title={`Anchor Cue #${idx + 1} & following cues to playhead (${formatTimecode(currentTime)})`}
                              aria-label={`Anchor cue ${idx + 1} and following cues to playhead`}
                              onClick={() => handleSnapCueToPlayhead(idx)}
                              className="inline-flex items-center gap-1 rounded border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-300 hover:border-red-600 hover:text-white disabled:opacity-40 whitespace-nowrap"
                            >
                              <Crosshair className="h-3 w-3 text-red-400" aria-hidden="true" />
                              <span>Anchor</span>
                            </button>
                            <button
                              type="button"
                              title="Pull this cue & all following cues 0.5s earlier"
                              aria-label={`Shift cue ${idx + 1} and following 0.5 seconds earlier`}
                              onClick={() => handleRippleNudgeCue(idx, -0.5)}
                              className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 font-mono-num text-[10px] text-zinc-300 hover:bg-zinc-800 whitespace-nowrap"
                            >
                              -0.5s
                            </button>
                            <button
                              type="button"
                              title="Push this cue & all following cues 0.5s later"
                              aria-label={`Shift cue ${idx + 1} and following 0.5 seconds later`}
                              onClick={() => handleRippleNudgeCue(idx, 0.5)}
                              className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-1 font-mono-num text-[10px] text-zinc-300 hover:bg-zinc-800 whitespace-nowrap"
                            >
                              +0.5s
                            </button>
                            <button
                              type="button"
                              disabled={!audioInfo || tapMode}
                              title={`Start Tap-to-Sync from Cue #${idx + 1}`}
                              aria-label={`Tap sync from cue ${idx + 1}`}
                              onClick={() => void handleToggleTapMode(idx)}
                              className="rounded border border-zinc-800 bg-zinc-950 p-1 text-zinc-300 hover:bg-zinc-800 hover:text-white disabled:opacity-35"
                            >
                              <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              disabled={cues.length <= 1}
                              title="Delete skipped cue & compact following cues"
                              aria-label={`Delete cue ${idx + 1}`}
                              onClick={() => handleDeleteCue(idx)}
                              className="rounded border border-zinc-800 bg-zinc-950 p-1 text-zinc-400 hover:border-red-700 hover:bg-red-950/40 hover:text-red-300 disabled:opacity-30"
                            >
                              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
