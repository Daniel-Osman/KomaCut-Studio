import type {
  BlurRegion,
  CameraPreset,
  MangaPageItem,
  PageSpreadMode,
  SpreadSettings,
  SubtitleCue,
  ZoomFocus,
} from '../types/manga';

export type CritiqueSeverity = 'high' | 'medium' | 'low';

export type CritiqueCategory =
  | 'subtitle-sync'
  | 'subtitle-readability'
  | 'pacing-scroll'
  | 'uncensored-region'
  | 'layout-crop'
  | 'audio-ducking'
  | 'other';

export interface VideoCritiqueIssue {
  timestampSec: number;
  severity: CritiqueSeverity;
  category: CritiqueCategory;
  pageNumber?: number;
  cueId?: string;
  description: string;
  fixAction: string;
}

export interface CuePatch {
  id: string;
  startSec?: number;
  endSec?: number;
  text?: string;
}

export interface BlurPatchInput {
  x: number;
  y: number;
  w: number;
  h: number;
  style?: 'gaussian' | 'mosaic' | 'dark';
  shape?: 'rect' | 'ellipse' | 'brush';
  intensity?: number;
  feather?: number;
  label?: string;
}

export interface PagePatch {
  pageNumber: number;
  cameraPreset?: CameraPreset;
  spreadMode?: PageSpreadMode;
  zoomFocus?: ZoomFocus;
  addBlurs?: BlurPatchInput[];
  clearAiBlurs?: boolean;
}

export interface SettingsPatch {
  staggerDelay?: number;
  transDuration?: number;
  subtitleFontSize?: number;
  autoWideSpreads?: boolean;
}

export interface VideoCritiquePatch {
  cueUpdates?: CuePatch[];
  pageUpdates?: PagePatch[];
  settingsUpdates?: SettingsPatch;
}

export interface VideoWatchReport {
  overallScore: number;
  passed: boolean;
  summary: string;
  videoDurationSec: number;
  issues: VideoCritiqueIssue[];
  patches: VideoCritiquePatch;
  contactSheetDataUrl?: string;
}

const VALID_CAMERA_PRESETS = new Set<CameraPreset>([
  'scroll',
  'zoom-in',
  'hold-panel',
  'climax-shake',
]);

const VALID_SPREAD_MODES = new Set<PageSpreadMode>(['auto', 'two-column', 'wide']);

function clampNum(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

export function normalizeBlurRegion(input: BlurPatchInput, id: string): BlurRegion {
  const x = clampNum(input.x, 0, 0.95);
  const y = clampNum(input.y, 0, 0.95);
  const w = clampNum(input.w, 0.03, 1 - x);
  const h = clampNum(input.h, 0.03, 1 - y);
  const style = input.style === 'mosaic' || input.style === 'dark' ? input.style : 'gaussian';
  const shape = input.shape === 'rect' || input.shape === 'brush' ? input.shape : 'ellipse';

  return {
    id,
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
    style,
    shape,
    intensity: Math.round(clampNum(input.intensity ?? 20, 4, 40)),
    feather: Math.round(clampNum(input.feather ?? 12, 0, 30)),
    label: (input.label || 'Watch-Fix Blur').slice(0, 48),
  };
}

function computeRectIoU(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number }
): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.w, b.x + b.w);
  const y2 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const union = a.w * a.h + b.w * b.h - inter;
  return union > 0 ? inter / union : 0;
}

export function hasActionablePatches(patches?: VideoCritiquePatch | null): boolean {
  if (!patches) return false;
  const hasCues = Array.isArray(patches.cueUpdates) && patches.cueUpdates.length > 0;
  const hasPages = Array.isArray(patches.pageUpdates) && patches.pageUpdates.length > 0;
  const s = patches.settingsUpdates;
  const hasSettings = Boolean(
    s &&
      (s.staggerDelay !== undefined ||
        s.transDuration !== undefined ||
        s.subtitleFontSize !== undefined ||
        s.autoWideSpreads !== undefined)
  );
  return hasCues || hasPages || hasSettings;
}

export function shouldContinueRefining(
  report: VideoWatchReport,
  targetScore = 85
): boolean {
  const hasHigh = report.issues.some((i) => i.severity === 'high');
  if (!hasActionablePatches(report.patches)) return false;
  return report.overallScore < targetScore || hasHigh;
}

/**
 * Deterministically and safely applies AI video-watch critique patches onto project state.
 * Preserves monotonic non-overlapping subtitle cue boundaries, clamps coordinates,
 * and deduplicates overlapping blur regions across multi-pass self-correction loops.
 */
export function applyCritiquePatches(
  state: {
    pages: MangaPageItem[];
    cues: SubtitleCue[];
    settings: SpreadSettings;
    totalDurationSec?: number;
  },
  patches: VideoCritiquePatch
): {
  pages: MangaPageItem[];
  cues: SubtitleCue[];
  settings: SpreadSettings;
  appliedChanges: string[];
} {
  const appliedChanges: string[] = [];

  // 1. Settings Updates
  let nextSettings: SpreadSettings = { ...state.settings };
  if (patches.settingsUpdates) {
    const su = patches.settingsUpdates;
    if (typeof su.staggerDelay === 'number' && Number.isFinite(su.staggerDelay)) {
      const clamped = Number(clampNum(su.staggerDelay, 0.4, 5.0).toFixed(2));
      if (clamped !== nextSettings.staggerDelay) {
        appliedChanges.push(`Updated staggerDelay ${nextSettings.staggerDelay}s → ${clamped}s`);
        nextSettings.staggerDelay = clamped;
      }
    }
    if (typeof su.transDuration === 'number' && Number.isFinite(su.transDuration)) {
      const clamped = Number(clampNum(su.transDuration, 0.25, 2.0).toFixed(2));
      if (clamped !== nextSettings.transDuration) {
        appliedChanges.push(`Updated transDuration ${nextSettings.transDuration}s → ${clamped}s`);
        nextSettings.transDuration = clamped;
      }
    }
    if (typeof su.subtitleFontSize === 'number' && Number.isFinite(su.subtitleFontSize)) {
      const clamped = Math.round(clampNum(su.subtitleFontSize, 20, 56));
      if (clamped !== nextSettings.subtitleFontSize) {
        appliedChanges.push(
          `Updated subtitleFontSize ${nextSettings.subtitleFontSize}px → ${clamped}px`
        );
        nextSettings.subtitleFontSize = clamped;
      }
    }
    if (typeof su.autoWideSpreads === 'boolean' && su.autoWideSpreads !== nextSettings.autoWideSpreads) {
      appliedChanges.push(
        `Updated autoWideSpreads ${String(nextSettings.autoWideSpreads)} → ${String(su.autoWideSpreads)}`
      );
      nextSettings.autoWideSpreads = su.autoWideSpreads;
    }
  }

  // 2. Page Updates (camera presets, spread modes, zoom focus, blur regions)
  let nextPages: MangaPageItem[] = state.pages.map((p) => ({
    ...p,
    blurs: [...p.blurs],
  }));

  if (Array.isArray(patches.pageUpdates)) {
    for (const pu of patches.pageUpdates) {
      const idx = Math.round(pu.pageNumber) - 1;
      if (idx < 0 || idx >= nextPages.length) continue;

      const page = nextPages[idx];
      let updatedPage = { ...page, blurs: [...page.blurs] };

      if (pu.cameraPreset && VALID_CAMERA_PRESETS.has(pu.cameraPreset)) {
        if (updatedPage.cameraPreset !== pu.cameraPreset) {
          appliedChanges.push(
            `Page ${String(idx + 1).padStart(2, '0')} cameraPreset → ${pu.cameraPreset}`
          );
          updatedPage.cameraPreset = pu.cameraPreset;
        }
      }

      if (pu.spreadMode && VALID_SPREAD_MODES.has(pu.spreadMode)) {
        if (updatedPage.spreadMode !== pu.spreadMode) {
          appliedChanges.push(
            `Page ${String(idx + 1).padStart(2, '0')} spreadMode → ${pu.spreadMode}`
          );
          updatedPage.spreadMode = pu.spreadMode;
        }
      }

      if (pu.zoomFocus) {
        updatedPage.zoomFocus = {
          x: Number(clampNum(pu.zoomFocus.x, 0.05, 0.95).toFixed(3)),
          y: Number(clampNum(pu.zoomFocus.y, 0.05, 0.95).toFixed(3)),
          scale: Number(clampNum(pu.zoomFocus.scale, 1.0, 1.6).toFixed(2)),
        };
        appliedChanges.push(
          `Page ${String(idx + 1).padStart(2, '0')} zoomFocus → (${updatedPage.zoomFocus.x}, ${updatedPage.zoomFocus.y}) @ ${updatedPage.zoomFocus.scale}x`
        );
      }

      if (pu.clearAiBlurs) {
        const before = updatedPage.blurs.length;
        updatedPage.blurs = updatedPage.blurs.filter(
          (b) => !b.id.startsWith('ai-blur-') && !b.id.startsWith('watch-blur-')
        );
        if (updatedPage.blurs.length !== before) {
          appliedChanges.push(`Cleared prior AI blur regions on Page ${String(idx + 1).padStart(2, '0')}`);
        }
      }

      if (Array.isArray(pu.addBlurs)) {
        for (const rawBlur of pu.addBlurs) {
          const candidate = normalizeBlurRegion(
            rawBlur,
            `watch-blur-${idx + 1}-${updatedPage.blurs.length + 1}`
          );
          const duplicate = updatedPage.blurs.some((existing) => computeRectIoU(existing, candidate) > 0.65);
          if (!duplicate) {
            updatedPage.blurs.push(candidate);
            appliedChanges.push(
              `Added ${candidate.style} blur on Page ${String(idx + 1).padStart(2, '0')} (${candidate.x.toFixed(
                2
              )}, ${candidate.y.toFixed(2)})`
            );
          }
        }
      }

      nextPages[idx] = updatedPage;
    }
  }

  // 3. Subtitle Cue Updates + Monotonic Non-Overlapping Sanitizer
  let nextCues: SubtitleCue[] = state.cues.map((c) => ({ ...c }));
  if (Array.isArray(patches.cueUpdates) && patches.cueUpdates.length > 0) {
    const patchMap = new Map(patches.cueUpdates.map((cu) => [cu.id, cu]));
    let anyCueTouched = false;

    nextCues = nextCues.map((cue) => {
      const p = patchMap.get(cue.id);
      if (!p) return cue;

      const updated: SubtitleCue = { ...cue };
      if (typeof p.startSec === 'number' && Number.isFinite(p.startSec)) {
        updated.startSec = Number(Math.max(0, p.startSec).toFixed(2));
      }
      if (typeof p.endSec === 'number' && Number.isFinite(p.endSec)) {
        updated.endSec = Number(Math.max(updated.startSec + 0.35, p.endSec).toFixed(2));
      }
      if (typeof p.text === 'string' && p.text.trim().length > 0) {
        updated.text = p.text.trim();
      }
      if (
        updated.startSec !== cue.startSec ||
        updated.endSec !== cue.endSec ||
        updated.text !== cue.text
      ) {
        anyCueTouched = true;
        appliedChanges.push(
          `Adjusted ${cue.id} timing ${cue.startSec.toFixed(2)}–${cue.endSec.toFixed(
            2
          )}s → ${updated.startSec.toFixed(2)}–${updated.endSec.toFixed(2)}s`
        );
      }
      return updated;
    });

    if (anyCueTouched && nextCues.length > 0) {
      const maxBound =
        state.totalDurationSec && state.totalDurationSec > 1
          ? state.totalDurationSec
          : undefined;

      for (let i = 0; i < nextCues.length; i++) {
        const prevEnd = i > 0 ? nextCues[i - 1].endSec : 0;
        const start = Number(Math.max(prevEnd, nextCues[i].startSec).toFixed(2));
        let end = Number(Math.max(start + 0.35, nextCues[i].endSec).toFixed(2));
        if (maxBound !== undefined && end > maxBound) {
          end = Number(Math.max(start + 0.35, maxBound).toFixed(2));
        }
        nextCues[i] = { ...nextCues[i], startSec: start, endSec: end };
      }
    }
  }

  return {
    pages: nextPages,
    cues: nextCues,
    settings: nextSettings,
    appliedChanges,
  };
}
