import type { SubtitleCue } from '../types/manga';
import {
  createDefaultProjectUiState,
  sanitizeProjectName,
  type MergedEpisodeMarker,
  type SerializedAudioRecord,
  type SerializedBgmRecord,
  type SerializedPageRecord,
  type StoredProjectRecord,
} from './projectHelpers';
import { computePageWindows } from './timeline';

export interface MergeSourceInput {
  record: StoredProjectRecord;
  mediaBlobs?: Map<string, Blob>;
}

export interface EpisodeAudioPlacement {
  episodeIndex: number;
  sourceProjectId: string;
  startOffsetSec: number;
  durationSec: number;
  audio: SerializedAudioRecord | null;
  audioBlob: Blob | null;
}

export interface MergeProjectsOptions {
  newProjectId: string;
  mergedName?: string;
  /** Breathing silence gap (seconds) inserted between episodes, clamped to [0, 10] */
  gapSec?: number;
  /** Override merged audio record after browser-side voice-over concatenation */
  mergedAudio?: SerializedAudioRecord | null;
  mergedAudioBlob?: Blob | null;
  now?: number;
}

export interface MergeProjectsResult {
  record: StoredProjectRecord;
  mediaBlobs: Map<string, Blob>;
  episodePlacements: EpisodeAudioPlacement[];
  totalDurationSec: number;
  episodeMarkers: MergedEpisodeMarker[];
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

function buildSafeBlobKey(prefix: string, raw: string): string {
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 64);
  const full = `${prefix}_${safe}`.replace(/[^a-zA-Z0-9_-]/g, '_');
  return full.slice(0, 128);
}

/**
 * Computes the effective timeline duration of a single episode record.
 */
export function computeEpisodeDurationSec(record: StoredProjectRecord): number {
  const audioDur = record.audio?.durationSec ?? 0;
  let maxCueEnd = 0;
  for (const cue of record.cues) {
    if (cue.endSec > maxCueEnd) maxCueEnd = cue.endSec;
  }

  let windowTotal = 0;
  if (record.pages.length > 0 && audioDur <= 0 && maxCueEnd <= 0) {
    const res = computePageWindows(
      record.pages.map((p) => ({ ...p })),
      record.cues,
      record.settings,
      0
    );
    windowTotal = res.totalDuration;
  }

  return Math.max(0, round2(Math.max(audioDur, maxCueEnd, windowTotal)));
}

/**
 * Rebuilds a clean [Page XX] narration script from merged subtitle cues so
 * scriptRaw always stays in sync with the merged timeline without false warnings.
 */
function buildMergedScriptFromCues(cues: SubtitleCue[]): string {
  if (cues.length === 0) return '';
  const groups = new Map<number, string[]>();
  const order: number[] = [];
  for (const cue of cues) {
    let list = groups.get(cue.pageNumber);
    if (!list) {
      list = [];
      groups.set(cue.pageNumber, list);
      order.push(cue.pageNumber);
    }
    const line = cue.text.trim();
    if (line) list.push(line);
  }
  return order
    .map((num) => `[Page ${String(num).padStart(2, '0')}]\n${groups.get(num)!.join('\n')}`)
    .join('\n\n');
}

/**
 * Builds a sensible default compilation title from the selected episode names.
 */
export function suggestMergedProjectName(names: string[]): string {
  const cleaned = names.map((n) => n.trim()).filter(Boolean);
  if (cleaned.length === 0) return 'Merged Compilation';
  if (cleaned.length === 1) return sanitizeProjectName(`${cleaned[0]} Compilation`);
  if (cleaned.length === 2) {
    return sanitizeProjectName(`${cleaned[0]} + ${cleaned[1]}`, 'Merged Compilation');
  }
  return sanitizeProjectName(
    `${cleaned[0]} + ${cleaned.length - 1} More (Compilation)`,
    'Merged Compilation'
  );
}

/**
 * Purely merges 2+ episode project records into a single independent compilation project.
 * - Remaps all page IDs, blur IDs, cue IDs, and [Page N] block numbers sequentially to avoid collisions.
 * - Binds each episode's active pages to its own remapped cue block numbers so cues never drift across episodes.
 * - Clones referenced media blobs under fresh project-scoped keys so originals stay untouched.
 * - Preserves per-episode timestamp markers for YouTube compilation chapters.
 */
export function mergeProjectRecords(
  sources: MergeSourceInput[],
  options: MergeProjectsOptions
): MergeProjectsResult {
  if (sources.length < 2) {
    throw new Error('Select at least 2 projects to merge.');
  }

  const now = options.now ?? Date.now();
  const gapSec = Math.max(0, Math.min(10, Number(options.gapSec ?? 1.0) || 0));
  const newProjectId = options.newProjectId;
  const mergedName = sanitizeProjectName(
    options.mergedName || suggestMergedProjectName(sources.map((s) => s.record.name)),
    'Merged Compilation'
  );

  const mergedPages: SerializedPageRecord[] = [];
  const mergedCues: SubtitleCue[] = [];
  const mergedFilenames: string[] = [];
  const mergedBlobs = new Map<string, Blob>();
  const episodePlacements: EpisodeAudioPlacement[] = [];
  const episodeMarkers: MergedEpisodeMarker[] = [];

  let cursorSec = 0;
  let nextBlockNum = 1;
  let runningCueIdx = 1;

  let chosenBgm: SerializedBgmRecord | null = null;
  let chosenBgmBlob: Blob | null = null;

  for (let epIdx = 0; epIdx < sources.length; epIdx++) {
    const { record, mediaBlobs } = sources[epIdx];
    const epStartSec = round2(cursorSec);
    const epDurationSec = computeEpisodeDurationSec(record);

    // If this episode itself was already a compilation, preserve its nested chapter titles offset cleanly
    if (record.episodeMarkers && record.episodeMarkers.length > 0) {
      for (const m of record.episodeMarkers) {
        episodeMarkers.push({
          ...m,
          startSec: round2(m.startSec + epStartSec),
        });
      }
    } else {
      episodeMarkers.push({
        sourceProjectId: record.id,
        title: record.name,
        startSec: epStartSec,
        durationSec: epDurationSec,
        pageCount: record.pages.length,
        cueCount: record.cues.length,
      });
    }

    // Build dense ascending block-number remap strictly scoped to this episode
    const orderedBlocks: number[] = [];
    const seenBlocks = new Set<number>();
    for (const cue of record.cues) {
      if (!seenBlocks.has(cue.pageNumber)) {
        seenBlocks.add(cue.pageNumber);
        orderedBlocks.push(cue.pageNumber);
      }
    }
    const blockMap = new Map<number, number>();
    for (const oldNum of orderedBlocks) {
      blockMap.set(oldNum, nextBlockNum++);
    }

    // Resolve per-page scriptBlockNumber matching timeline.ts sequential binding rules
    // so cues from this episode stay locked to this episode's pages.
    let orderedCursor = 0;
    for (let pIdx = 0; pIdx < record.pages.length; pIdx++) {
      const page = record.pages[pIdx];
      const newPageId = `ep${epIdx + 1}_${page.id}`.replace(/[^a-zA-Z0-9_-]/g, '_');

      let resolvedBlock: number | null = null;
      if (!page.excluded && orderedBlocks.length > 0) {
        const explicitNum = page.scriptBlockNumber;
        if (typeof explicitNum === 'number' && blockMap.has(explicitNum)) {
          resolvedBlock = blockMap.get(explicitNum)!;
          if (orderedBlocks[orderedCursor] === explicitNum) {
            orderedCursor++;
          }
        } else {
          const nextOld = orderedBlocks[orderedCursor];
          if (nextOld !== undefined) {
            resolvedBlock = blockMap.get(nextOld)!;
            orderedCursor++;
          }
        }
      }

      let nextBlobKey: string | undefined;
      if (page.blobKey) {
        const blob = mediaBlobs?.get(page.blobKey);
        if (blob) {
          nextBlobKey = buildSafeBlobKey(`blob_${newProjectId}`, newPageId);
          mergedBlobs.set(nextBlobKey, blob);
        } else {
          // Retain key reference only if no static url fallback exists? No: if missing, keep url if present
          nextBlobKey = page.url ? undefined : page.blobKey;
        }
      }

      mergedPages.push({
        id: newPageId,
        name: page.name,
        url: page.url,
        blobKey: nextBlobKey,
        width: page.width,
        height: page.height,
        spreadMode: page.spreadMode,
        cameraPreset: page.cameraPreset,
        zoomFocus: page.zoomFocus ? { ...page.zoomFocus } : undefined,
        blurs: page.blurs.map((b, bIdx) => ({
          ...b,
          id: `b_${epIdx + 1}_${pIdx + 1}_${bIdx + 1}`,
          points: b.points ? b.points.map((pt) => ({ ...pt })) : undefined,
        })),
        scriptBlockNumber: resolvedBlock,
        excluded: Boolean(page.excluded),
        stitchedSourceNames: page.stitchedSourceNames ? [...page.stitchedSourceNames] : undefined,
      });

      if (page.name.trim()) {
        mergedFilenames.push(page.name.trim());
      }
    }

    // Offset and renumber all cues from this episode
    for (const cue of record.cues) {
      const remappedBlock = blockMap.get(cue.pageNumber) ?? nextBlockNum;
      mergedCues.push({
        id: `cue-${runningCueIdx++}`,
        pageNumber: remappedBlock,
        text: cue.text,
        isRtl: cue.isRtl,
        startSec: round2(cue.startSec + epStartSec),
        endSec: round2(Math.max(cue.startSec + 0.05, cue.endSec) + epStartSec),
      });
    }

    const epAudioBlob = record.audio?.blobKey
      ? mediaBlobs?.get(record.audio.blobKey) ?? null
      : null;
    episodePlacements.push({
      episodeIndex: epIdx,
      sourceProjectId: record.id,
      startOffsetSec: epStartSec,
      durationSec: epDurationSec,
      audio: record.audio ? { ...record.audio } : null,
      audioBlob: epAudioBlob,
    });

    // Pick first available BGM track across episodes (cloned cleanly)
    if (!chosenBgm && record.bgm) {
      chosenBgm = { ...record.bgm };
      if (record.bgm.blobKey) {
        chosenBgmBlob = mediaBlobs?.get(record.bgm.blobKey) ?? null;
      }
    }

    cursorSec = round2(epStartSec + epDurationSec + (epIdx < sources.length - 1 ? gapSec : 0));
  }

  let finalBgm: SerializedBgmRecord | null = null;
  if (chosenBgm) {
    if (chosenBgm.blobKey && chosenBgmBlob) {
      const nextBgmKey = buildSafeBlobKey(`blob_${newProjectId}`, `bgm_${now}`);
      mergedBlobs.set(nextBgmKey, chosenBgmBlob);
      finalBgm = { ...chosenBgm, url: '', blobKey: nextBgmKey };
    } else if (chosenBgm.url) {
      finalBgm = { ...chosenBgm, blobKey: undefined };
    }
  }

  let finalAudio: SerializedAudioRecord | null = options.mergedAudio ?? null;
  if (finalAudio && options.mergedAudioBlob) {
    const audioKey = finalAudio.blobKey || buildSafeBlobKey(`blob_${newProjectId}`, `audio_${now}`);
    mergedBlobs.set(audioKey, options.mergedAudioBlob);
    finalAudio = { ...finalAudio, blobKey: audioKey, url: '' };
  }

  const baseSettings = { ...sources[0].record.settings };
  const mergedRecord: StoredProjectRecord = {
    id: newProjectId,
    name: mergedName,
    createdAt: now,
    updatedAt: now,
    isDemo: false,
    filenameListRaw: mergedFilenames.join('\n'),
    scriptRaw: buildMergedScriptFromCues(mergedCues),
    pages: mergedPages,
    cues: mergedCues,
    settings: baseSettings,
    audio: finalAudio,
    bgm: finalBgm,
    uiState: {
      ...createDefaultProjectUiState(mergedPages[0]?.id ?? ''),
      activeTab: 'preview',
    },
    episodeMarkers,
  };

  return {
    record: mergedRecord,
    mediaBlobs: mergedBlobs,
    episodePlacements,
    totalDurationSec: cursorSec,
    episodeMarkers,
  };
}
