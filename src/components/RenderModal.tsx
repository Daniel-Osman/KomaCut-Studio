import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eye,
  Film,
  HardDrive,
  Image as ImageIcon,
  Layers,
  Minimize2,
  RefreshCw,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AudioTrackInfo,
  BgmTrackInfo,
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
  renderYouTubeThumbnail,
} from '../utils/canvasRenderer';
import { exportToSrt, formatTimecode, hasUnappliedScriptChanges } from '../utils/parsers';
import { extractPageTurnTriggerTimes } from '../utils/sfxSynth';
import { computePageWindows } from '../utils/timeline';
import {
  applyCritiquePatches,
  hasActionablePatches,
  shouldContinueRefining,
  type VideoWatchReport,
} from '../utils/videoCriticCore';
import type {
  MergedEpisodeMarker,
  SavedRenderRecord,
  StoredProjectMeta,
} from '../utils/projectHelpers';
import {
  deleteRenderRecord,
  hasMediaBlob,
  listAllRenderRecords,
  listRenderRecordsForProject,
  loadMediaBlob,
  loadProjectRecord,
  rehydrateProjectMedia,
  saveMediaBlob,
  saveRenderRecord,
} from '../utils/projectStore';
import {
  getYouTubeEncodingSpec,
  isWebCodecsMp4Supported,
  renderWithWebCodecs,
  resolveVideoEncoderConfig,
  type ExportProfile,
  type WebCodecsAcceleration,
} from '../utils/webcodecsRenderer';
import { buildYouTubePackage } from '../utils/youtubePackager';
import type { TopBarRenderIndicator } from './TopBar';

type ExportPresetId =
  | 'youtube-standard'
  | 'youtube-smooth'
  | 'youtube-vp9'
  | 'master'
  | 'custom';

interface ExportPresetOption {
  id: Exclude<ExportPresetId, 'custom'>;
  label: string;
  subtitle: string;
  resolution: '1440p' | '1080p' | '720p';
  fps: 24 | 30 | 60;
  exportProfile: ExportProfile;
  motionBlur: number;
  smoothScroll: boolean;
  burnSubtitles: boolean;
  hideBadges: boolean;
}

const YOUTUBE_EXPORT_PRESETS: ExportPresetOption[] = [
  {
    id: 'youtube-standard',
    label: 'YouTube Recommended',
    subtitle: '1080p · 30fps · 8 Mbps · +faststart',
    resolution: '1080p',
    fps: 30,
    exportProfile: 'youtube',
    motionBlur: 1,
    smoothScroll: true,
    burnSubtitles: true,
    hideBadges: true,
  },
  {
    id: 'youtube-smooth',
    label: 'YouTube 60fps Smooth',
    subtitle: '1080p · 60fps · 12 Mbps · Fluid Pan',
    resolution: '1080p',
    fps: 60,
    exportProfile: 'youtube',
    motionBlur: 0.5,
    smoothScroll: true,
    burnSubtitles: true,
    hideBadges: true,
  },
  {
    id: 'youtube-vp9',
    label: 'YouTube 1440p (VP9)',
    subtitle: '2560×1440 · 30fps · Forces Crisp VP9',
    resolution: '1440p',
    fps: 30,
    exportProfile: 'youtube',
    motionBlur: 1,
    smoothScroll: true,
    burnSubtitles: true,
    hideBadges: true,
  },
  {
    id: 'master',
    label: 'Studio Master',
    subtitle: '1080p · 30fps · Max Bitrate Archive',
    resolution: '1080p',
    fps: 30,
    exportProfile: 'master',
    motionBlur: 1,
    smoothScroll: true,
    burnSubtitles: true,
    hideBadges: true,
  },
];

interface RenderModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  projectName: string;
  projects?: StoredProjectMeta[];
  pages: MangaPageItem[];
  windows: PageWindow[];
  cues: SubtitleCue[];
  scriptRaw: string;
  episodeMarkers?: MergedEpisodeMarker[];
  totalDuration: number;
  settings: SpreadSettings;
  audioInfo: AudioTrackInfo | null;
  audioFileBlob: Blob | null;
  bgmInfo: BgmTrackInfo | null;
  bgmFileBlob: Blob | null;
  imageCache: Map<string, HTMLImageElement>;
  onApplyAgentFixes?: (next: {
    pages: MangaPageItem[];
    cues: SubtitleCue[];
    settings: SpreadSettings;
  }) => void;
  onChangeSettings?: (patch: Partial<SpreadSettings>) => void;
  onApplyScript?: (raw: string) => void;
  onRenderStatusChange?: (indicator: TopBarRenderIndicator) => void;
}

function formatSavedAge(ts: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleDateString();
}

function extractPartSortKey(name: string): number {
  const m = name.match(/part\s*(\d+)/i);
  if (m) return Number(m[1]);
  if (/demo/i.test(name)) return 1;
  return 999;
}

export function RenderModal({
  isOpen,
  onClose,
  projectId,
  projectName,
  projects = [],
  pages,
  windows,
  cues,
  scriptRaw,
  episodeMarkers,
  totalDuration,
  settings,
  audioInfo,
  audioFileBlob,
  bgmInfo,
  bgmFileBlob,
  imageCache,
  onApplyAgentFixes,
  onChangeSettings,
  onApplyScript,
  onRenderStatusChange,
}: RenderModalProps) {
  const [modalMode, setModalMode] = useState<'single' | 'chapter'>('single');
  const [exportPreset, setExportPreset] = useState<ExportPresetId>('youtube-standard');
  const [exportProfile, setExportProfile] = useState<ExportProfile>('youtube');
  const [resolution, setResolution] = useState<'1440p' | '1080p' | '720p'>('1080p');
  const [fps, setFps] = useState<24 | 30 | 60>(30);
  const [clipRange, setClipRange] = useState<'full' | '10s'>('full');
  const [engine, setEngine] = useState<'auto' | 'gpu' | 'cpu' | 'ffmpeg'>('auto');
  const [burnSubtitles, setBurnSubtitles] = useState(true);
  const [hideBadges, setHideBadges] = useState(true);
  const [autoWatchAndFix, setAutoWatchAndFix] = useState(false);
  const [localMotionBlur, setLocalMotionBlur] = useState<number>(settings.motionBlur ?? 1.0);
  const [localSmoothScroll, setLocalSmoothScroll] = useState<boolean>(settings.smoothScroll !== false);

  const applyExportPreset = (preset: ExportPresetOption) => {
    setExportPreset(preset.id);
    setResolution(preset.resolution);
    setFps(preset.fps);
    setExportProfile(preset.exportProfile);
    setBurnSubtitles(preset.burnSubtitles);
    setHideBadges(preset.hideBadges);
    setLocalMotionBlur(preset.motionBlur);
    setLocalSmoothScroll(preset.smoothScroll);
    onChangeSettings?.({
      motionBlur: preset.motionBlur,
      smoothScroll: preset.smoothScroll,
    });
  };

  useEffect(() => {
    setLocalMotionBlur(settings.motionBlur ?? 1.0);
    setLocalSmoothScroll(settings.smoothScroll !== false);
  }, [settings.motionBlur, settings.smoothScroll]);

  const [status, setStatus] = useState<
    'idle' | 'rendering' | 'encoding' | 'watching' | 'done' | 'error'
  >('idle');
  const [usedEngineLabel, setUsedEngineLabel] = useState<string>('FFmpeg MP4');
  const [progress, setProgress] = useState({ current: 0, total: 0 });
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const [fileSizeBytes, setFileSizeBytes] = useState<number>(0);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Saved renders history (IndexedDB + uploads/renders on server)
  const [savedRenders, setSavedRenders] = useState<SavedRenderRecord[]>([]);
  const [allRenders, setAllRenders] = useState<SavedRenderRecord[]>([]);
  const [verifiedLocalBlobs, setVerifiedLocalBlobs] = useState<Record<string, boolean>>({});
  const [serverArchiveNote, setServerArchiveNote] = useState<string | null>(null);
  const [activeRenderId, setActiveRenderId] = useState<string | null>(null);
  const [renderingProjectName, setRenderingProjectName] = useState<string | null>(null);

  // Chapter Queue & Part Merger state
  const [queueOrder, setQueueOrder] = useState<string[]>([]);
  const [includedPartIds, setIncludedPartIds] = useState<Record<string, boolean>>({});
  const [chapterOutputName, setChapterOutputName] = useState('Berserk Ch. 001 — Full Chapter');
  const [introEnabled, setIntroEnabled] = useState(true);
  const [introTitle, setIntroTitle] = useState('بيرسيرك — الفصل الأول');
  const [introSubtitle, setIntroSubtitle] = useState('Сияние الظلال · القصة الكاملة');
  const [introDurationSec, setIntroDurationSec] = useState(2.5);
  const [outroEnabled, setOutroEnabled] = useState(true);
  const [outroTitle, setOutroTitle] = useState('نهاية الفصل الأول');
  const [outroSubtitle, setOutroSubtitle] = useState('اشترك لمتابعة الفصل القادم');
  const [outroDurationSec, setOutroDurationSec] = useState(3.0);
  const [mergeFadeAudio, setMergeFadeAudio] = useState(true);
  const [batchProgressText, setBatchProgressText] = useState<string | null>(null);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [isMergingChapter, setIsMergingChapter] = useState(false);
  const [mergedChapterRecord, setMergedChapterRecord] = useState<SavedRenderRecord | null>(null);
  const [chapterError, setChapterError] = useState<string | null>(null);

  // Video Watch & Self-Fix state
  const [lastJobId, setLastJobId] = useState<string | null>(null);
  const [lastMp4Blob, setLastMp4Blob] = useState<Blob | null>(null);
  const [watchReport, setWatchReport] = useState<VideoWatchReport | null>(null);
  const [appliedFixLog, setAppliedFixLog] = useState<string[]>([]);
  const [isWatching, setIsWatching] = useState(false);
  const [watchError, setWatchError] = useState<string | null>(null);

  // YouTube Packaging state
  const initialPack = useMemo(
    () => buildYouTubePackage(pages, cues, undefined, episodeMarkers),
    [pages, cues, episodeMarkers]
  );
  const [ytTitle, setYtTitle] = useState(initialPack.title);
  const [ytDesc, setYtDesc] = useState(initialPack.description);
  const [ytTags, setYtTags] = useState<string[]>(initialPack.tags);
  const [thumbPageIndex, setThumbPageIndex] = useState(0);
  const [isOptimizingYt, setIsOptimizingYt] = useState(false);
  const [ytError, setYtError] = useState<string | null>(null);
  const [copiedChapters, setCopiedChapters] = useState(false);

  const cancelRef = useRef(false);
  const sessionRenderBlobsRef = useRef<Map<string, Blob>>(new Map());
  const activeJobProjectIdRef = useRef<string | null>(null);
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;
  const statusRef = useRef(status);
  statusRef.current = status;

  useEffect(() => {
    setYtTitle(initialPack.title);
    setYtDesc(initialPack.description);
    setYtTags(initialPack.tags);
  }, [initialPack]);

  // Synchronize queueOrder with available projects cleanly while keeping user order
  useEffect(() => {
    const sortedDefaults = [...projects]
      .sort((a, b) => {
        const ka = extractPartSortKey(a.name);
        const kb = extractPartSortKey(b.name);
        if (ka !== kb) return ka - kb;
        return a.name.localeCompare(b.name, undefined, { numeric: true });
      })
      .map((p) => p.id);

    setQueueOrder((prev) => {
      const existingSet = new Set(sortedDefaults);
      const preserved = prev.filter((id) => existingSet.has(id));
      const added = sortedDefaults.filter((id) => !preserved.includes(id));
      return [...preserved, ...added];
    });

    setIncludedPartIds((prev) => {
      const next = { ...prev };
      for (const p of projects) {
        if (!(p.id in next)) {
          next[p.id] = p.pageCount > 0;
        }
      }
      return next;
    });
  }, [projects]);

  useEffect(() => {
    return () => {
      if (downloadUrl && downloadUrl.startsWith('blob:')) {
        URL.revokeObjectURL(downloadUrl);
      }
    };
  }, [downloadUrl]);

  const hydrateRenderRecordIntoView = useCallback(
    async (record: SavedRenderRecord) => {
      let nextUrl = record.downloadUrl || null;
      let loadedBlob: Blob | null = sessionRenderBlobsRef.current.get(record.id) ?? null;
      if (!loadedBlob && record.blobKey) {
        loadedBlob = await loadMediaBlob(record.blobKey);
      }
      if (loadedBlob) {
        nextUrl = URL.createObjectURL(loadedBlob);
      }
      if (!nextUrl) {
        setErrorMsg(
          'This earlier render is missing its local video file (browser storage rejected the 300MB+ file before server upload completed). Delete this entry and re-render — large MP4s now upload in 8 MB chunks automatically.'
        );
        return;
      }
      setDownloadUrl(nextUrl);
      setFileSizeBytes(record.sizeBytes);
      setUsedEngineLabel(record.engineLabel);
      setLastJobId(record.serverRenderId || record.id);
      setLastMp4Blob(loadedBlob);
      setActiveRenderId(record.id);
      setWatchReport((record.watchReport as VideoWatchReport | null) || null);
      setAppliedFixLog(Array.isArray(record.appliedFixLog) ? record.appliedFixLog : []);
      setErrorMsg(null);
      setStatus('done');
    },
    []
  );

  const handleDownloadLocalRecord = useCallback(async (record: SavedRenderRecord) => {
    let blob: Blob | null = sessionRenderBlobsRef.current.get(record.id) ?? null;
    if (!blob && record.blobKey) {
      blob = await loadMediaBlob(record.blobKey);
    }
    if (!blob) {
      setErrorMsg('Local MP4 blob is no longer in browser storage. Please delete and re-render.');
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `komacut-${record.id}.mp4`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }, []);

  const refreshSavedRenders = useCallback(
    async (targetProjId: string, restoreLatestIfIdle: boolean) => {
      const localList = await listRenderRecordsForProject(targetProjId);
      let serverList: SavedRenderRecord[] = [];
      try {
        const resp = await fetch(`/api/renders?projectId=${encodeURIComponent(targetProjId)}`);
        if (resp.ok) {
          const data = (await resp.json()) as {
            renders?: Array<SavedRenderRecord & { downloadUrl?: string }>;
          };
          serverList = Array.isArray(data.renders) ? data.renders : [];
        }
      } catch {
        // server list optional offline
      }

      const byId = new Map<string, SavedRenderRecord>();
      for (const item of localList) {
        byId.set(item.id, item);
      }
      for (const sItem of serverList) {
        const existing = Array.from(byId.values()).find(
          (l) => l.id === sItem.id || l.serverRenderId === sItem.id
        );
        if (existing) {
          byId.set(existing.id, {
            ...sItem,
            ...existing,
            serverRenderId: existing.serverRenderId || sItem.id,
            downloadUrl: sItem.downloadUrl || existing.downloadUrl,
          });
        } else {
          byId.set(sItem.id, {
            ...sItem,
            serverRenderId: sItem.id,
          });
        }
      }

      const merged = Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt);
      const localChecks = await Promise.all(
        merged.map(async (item) => {
          if (sessionRenderBlobsRef.current.has(item.id)) return [item.id, true] as const;
          if (!item.blobKey) return [item.id, false] as const;
          const exists = await hasMediaBlob(item.blobKey);
          return [item.id, exists] as const;
        })
      );
      if (currentProjectIdRef.current !== targetProjId) return;
      setVerifiedLocalBlobs(Object.fromEntries(localChecks));
      setSavedRenders(merged);

      const isBusyNow =
        statusRef.current === 'rendering' ||
        statusRef.current === 'encoding' ||
        statusRef.current === 'watching';
      if (restoreLatestIfIdle && !isBusyNow) {
        if (merged.length > 0) {
          await hydrateRenderRecordIntoView(merged[0]);
        } else {
          setStatus('idle');
          setDownloadUrl(null);
          setFileSizeBytes(0);
          setLastJobId(null);
          setLastMp4Blob(null);
          setActiveRenderId(null);
          setWatchReport(null);
          setAppliedFixLog([]);
          setErrorMsg(null);
        }
      }
    },
    [hydrateRenderRecordIntoView]
  );

  const refreshAllChapterRenders = useCallback(async () => {
    const localAll = await listAllRenderRecords();
    let serverAll: SavedRenderRecord[] = [];
    try {
      const resp = await fetch('/api/renders');
      if (resp.ok) {
        const data = (await resp.json()) as {
          renders?: Array<SavedRenderRecord & { downloadUrl?: string }>;
        };
        serverAll = Array.isArray(data.renders) ? data.renders : [];
      }
    } catch {
      // ignore offline
    }

    const byId = new Map<string, SavedRenderRecord>();
    for (const item of localAll) byId.set(item.id, item);
    for (const sItem of serverAll) {
      const existing = Array.from(byId.values()).find(
        (l) => l.id === sItem.id || l.serverRenderId === sItem.id
      );
      if (existing) {
        byId.set(existing.id, {
          ...sItem,
          ...existing,
          serverRenderId: existing.serverRenderId || sItem.id,
          downloadUrl: sItem.downloadUrl || existing.downloadUrl,
        });
      } else {
        byId.set(sItem.id, { ...sItem, serverRenderId: sItem.id });
      }
    }
    setAllRenders(Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt));
  }, []);

  // Reload saved render state whenever user switches projects or opens modal
  useEffect(() => {
    const isBusyNow =
      statusRef.current === 'rendering' ||
      statusRef.current === 'encoding' ||
      statusRef.current === 'watching';
    void refreshSavedRenders(projectId, !isBusyNow);
    void refreshAllChapterRenders();
  }, [projectId, isOpen, refreshSavedRenders, refreshAllChapterRenders]);

  // Report live render status to TopBar even while modal is minimized
  useEffect(() => {
    const pctVal = progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0;
    onRenderStatusChange?.({
      status,
      progressPct: pctVal,
    });
  }, [status, progress.current, progress.total, onRenderStatusChange]);

  const width = resolution === '1440p' ? 2560 : resolution === '1080p' ? 1920 : 1280;
  const height = resolution === '1440p' ? 1440 : resolution === '1080p' ? 1080 : 720;
  const activeEncodingSpec = useMemo(
    () => getYouTubeEncodingSpec(width, height, fps, exportProfile),
    [width, height, fps, exportProfile]
  );
  const exportDuration = clipRange === '10s' ? Math.min(totalDuration, 10) : totalDuration;
  const totalFrames = Math.max(1, Math.ceil(exportDuration * fps));

  const renderSinglePass = async (params: {
    passPages: MangaPageItem[];
    passWindows: PageWindow[];
    passCues: SubtitleCue[];
    passSettings: SpreadSettings;
    passDuration: number;
    passAudioInfo?: AudioTrackInfo | null;
    passAudioFileBlob?: Blob | null;
    passBgmInfo?: BgmTrackInfo | null;
    passBgmFileBlob?: Blob | null;
    passImageCache?: Map<string, HTMLImageElement>;
    passProjectName?: string;
  }): Promise<{
    downloadUrl: string;
    sizeBytes: number;
    jobId: string | null;
    mp4Blob: Blob | null;
    engineLabel: string;
  }> => {
    const passFrames = Math.max(1, Math.ceil(params.passDuration * fps));
    setProgress({ current: 0, total: passFrames });

    const useAudioInfo = params.passAudioInfo !== undefined ? params.passAudioInfo : audioInfo;
    const useAudioBlob = params.passAudioFileBlob !== undefined ? params.passAudioFileBlob : audioFileBlob;
    const useBgmInfo = params.passBgmInfo !== undefined ? params.passBgmInfo : bgmInfo;
    const useBgmBlob = params.passBgmFileBlob !== undefined ? params.passBgmFileBlob : bgmFileBlob;
    const useImageCache = params.passImageCache ?? imageCache;
    const useProjectName = params.passProjectName ?? projectName;

    const renderSettings: SpreadSettings = {
      ...params.passSettings,
      showSubtitles: burnSubtitles,
      showColumnBadges: !hideBadges,
      motionBlur: localMotionBlur,
      smoothScroll: localSmoothScroll,
    };

    if (engine !== 'ffmpeg') {
      const accelMode: WebCodecsAcceleration =
        engine === 'gpu' ? 'gpu' : engine === 'cpu' ? 'cpu' : 'auto';
      const supported = await isWebCodecsMp4Supported(width, height, fps, accelMode, exportProfile);
      const resolved = supported
        ? await resolveVideoEncoderConfig(width, height, fps, accelMode, exportProfile)
        : null;

      if (resolved) {
        const modeLabel =
          resolved.accelerationUsed === 'prefer-hardware'
            ? 'WebCodecs GPU Hardware'
            : resolved.accelerationUsed === 'prefer-software'
            ? 'WebCodecs CPU Multi-Thread'
            : 'WebCodecs MP4';
        try {
          setUsedEngineLabel(modeLabel);
          const mp4Blob = await renderWithWebCodecs({
            width,
            height,
            fps,
            durationSec: params.passDuration,
            pages: params.passPages,
            windows: params.passWindows,
            cues: params.passCues,
            settings: renderSettings,
            audioInfo: useAudioInfo,
            audioFileBlob: useAudioBlob,
            bgmInfo: useBgmInfo,
            bgmFileBlob: useBgmBlob,
            imageCache: useImageCache,
            acceleration: accelMode,
            exportProfile,
            shouldCancel: () => cancelRef.current,
            onProgress: (cur, tot) => setProgress({ current: cur, total: tot }),
          });
          const objUrl = URL.createObjectURL(mp4Blob);
          return {
            downloadUrl: objUrl,
            sizeBytes: mp4Blob.size,
            jobId: null,
            mp4Blob,
            engineLabel: modeLabel,
          };
        } catch (wcErr) {
          if (cancelRef.current) {
            throw new Error('__CANCELLED__');
          }
          if (engine !== 'auto') {
            throw wcErr;
          }
          console.warn('WebCodecs export fell back to Server FFmpeg:', wcErr);
        }
      } else if (engine !== 'auto') {
        throw new Error(
          `Selected ${engine.toUpperCase()} WebCodecs encoder is unavailable in this browser. Try Auto or Server FFmpeg.`
        );
      }
    }

    setUsedEngineLabel('Server FFmpeg H.264 (CPU)');

    let audioBase64: string | undefined;
    let audioAssetUrl: string | undefined;
    let audioExt = 'wav';
    if (useAudioBlob) {
      audioBase64 = await blobToBase64(useAudioBlob);
      const nameExt = useAudioInfo?.name.split('.').pop();
      if (nameExt) audioExt = nameExt;
    } else if (useAudioInfo && useAudioInfo.url.startsWith('/assets/')) {
      audioAssetUrl = useAudioInfo.url;
      const nameExt = useAudioInfo.name.split('.').pop();
      if (nameExt) audioExt = nameExt;
    } else if (useAudioInfo && !useAudioInfo.isDemo) {
      const resp = await fetch(useAudioInfo.url);
      const blob = await resp.blob();
      audioBase64 = await blobToBase64(blob);
    }

    let bgmBase64: string | undefined;
    let bgmExt = 'mp3';
    if (useBgmBlob && useBgmInfo) {
      bgmBase64 = await blobToBase64(useBgmBlob);
      const bExt = useBgmInfo.name.split('.').pop();
      if (bExt) bgmExt = bExt;
    }

    const sfxTriggerTimes = extractPageTurnTriggerTimes(params.passWindows, params.passDuration);

    const startResp = await fetch('/api/render/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: activeJobProjectIdRef.current || projectId,
        projectName: useProjectName,
        fps,
        width,
        height,
        clipRange,
        durationSec: params.passDuration,
        audioBase64,
        audioAssetUrl,
        audioExt,
        useDemoAudio: Boolean(useAudioInfo?.isDemo && !useAudioBlob),
        bgmBase64,
        bgmExt,
        bgmVolume: useBgmInfo?.volume ?? 0.35,
        autoDuck: useBgmInfo?.autoDuck ?? true,
        bgmFadeInSec: renderSettings.bgmFadeInSec ?? 1.5,
        bgmFadeOutSec: renderSettings.bgmFadeOutSec ?? 2.5,
        pageTurnSfx: renderSettings.pageTurnSfx ?? 'none',
        pageTurnSfxVolume: renderSettings.pageTurnSfxVolume ?? 0.35,
        sfxTriggerTimes,
        exportProfile,
      }),
    });
    const startData = await startResp.json();
    if (!startResp.ok) throw new Error(startData.error || 'Could not start render job.');

    const { jobId } = startData as { jobId: string };

    const offscreen = document.createElement('canvas');
    offscreen.width = width;
    offscreen.height = height;
    const ctx = offscreen.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Unable to initialize offscreen render canvas.');

    const maxTextureWidth = Math.max(1920, Math.round(width * 1.25));
    const bakedCache = buildBakedPageCache(params.passPages, useImageCache, maxTextureWidth);
    const batchSize = 20;
    let batch: { index: number; dataUrl: string }[] = [];
    let pendingUpload: Promise<void> = Promise.resolve();

    const uploadBatch = async (toSend: { index: number; dataUrl: string }[], completedCount: number) => {
      const uploadResp = await fetch('/api/render/frames', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, frames: toSend }),
      });
      if (!uploadResp.ok) {
        const errData = await uploadResp.json().catch(() => ({}));
        throw new Error(errData.error || 'Frame upload failed.');
      }
      setProgress({ current: completedCount, total: passFrames });
    };

    try {
      for (let i = 0; i < passFrames; i++) {
        if (cancelRef.current) {
          await pendingUpload.catch(() => {});
          fetch('/api/render/cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId }),
          }).catch(() => {});
          throw new Error('__CANCELLED__');
        }

        const t = i / fps;
        renderStageFrame(
          ctx,
          width,
          height,
          t,
          params.passPages,
          params.passWindows,
          params.passCues,
          renderSettings,
          useImageCache,
          bakedCache,
          fps
        );
        const dataUrl = offscreen.toDataURL('image/jpeg', 0.9);
        batch.push({ index: i, dataUrl });

        if (batch.length >= batchSize || i === passFrames - 1) {
          // Wait for previous batch upload before queueing next to bound heap usage
          await pendingUpload;
          const toSend = batch;
          batch = [];
          pendingUpload = uploadBatch(toSend, i + 1);
          await new Promise((r) => window.setTimeout(r, 0));
        }
      }

      await pendingUpload;
    } finally {
      offscreen.width = 0;
      offscreen.height = 0;
      releaseBakedPageCache(bakedCache);
    }

    setStatus('encoding');
    const finishResp = await fetch('/api/render/finish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId }),
    });
    const finishData = await finishResp.json();
    if (!finishResp.ok) throw new Error(finishData.error || 'MP4 encoding failed.');

    return {
      downloadUrl: finishData.downloadUrl,
      sizeBytes: finishData.sizeBytes || 0,
      jobId: finishData.jobId || jobId,
      mp4Blob: null,
      engineLabel: 'Server FFmpeg H.264 (CPU)',
    };
  };

  const requestWatchReport = async (params: {
    jobId: string | null;
    mp4Blob: Blob | null;
    passPages: MangaPageItem[];
    passCues: SubtitleCue[];
    passSettings: SpreadSettings;
  }): Promise<VideoWatchReport> => {
    let videoBase64: string | undefined;
    if (!params.jobId && params.mp4Blob) {
      videoBase64 = await blobToBase64(params.mp4Blob);
    }

    const resp = await fetch('/api/video/watch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: params.jobId || undefined,
        videoBase64,
        pages: params.passPages,
        cues: params.passCues,
        settings: params.passSettings,
        scriptRaw,
        targetScore: 85,
      }),
    });
    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(data.error || 'AI video watch check failed.');
    }
    return data.report as VideoWatchReport;
  };

  const persistCompletedRender = async (params: {
    renderId: string;
    targetProjectId: string;
    targetProjectName: string;
    out: {
      downloadUrl: string;
      sizeBytes: number;
      jobId: string | null;
      mp4Blob: Blob | null;
      engineLabel: string;
    };
    passDuration: number;
    report?: VideoWatchReport | null;
    fixLog?: string[];
    awaitServerUpload?: boolean;
  }): Promise<SavedRenderRecord> => {
    const {
      renderId,
      targetProjectId,
      targetProjectName,
      out,
      passDuration,
      report,
      fixLog,
      awaitServerUpload = false,
    } = params;
    let blobKey: string | undefined;
    const serverRenderId: string | undefined = out.jobId || undefined;
    const serverDownloadUrl: string | undefined = out.jobId ? out.downloadUrl : undefined;

    if (out.mp4Blob) {
      sessionRenderBlobsRef.current.set(renderId, out.mp4Blob);
      const candidateKey = `blob_render_${targetProjectId}_${renderId}`;
      const savedOk = await saveMediaBlob(candidateKey, out.mp4Blob);
      if (savedOk) {
        blobKey = candidateKey;
      }
    }

    const record: SavedRenderRecord = {
      id: renderId,
      projectId: targetProjectId,
      projectName: targetProjectName,
      createdAt: Date.now(),
      engineLabel: out.engineLabel,
      resolution,
      width,
      height,
      fps,
      durationSec: passDuration,
      clipRange,
      sizeBytes: out.sizeBytes,
      exportProfile,
      blobKey,
      serverRenderId,
      downloadUrl: serverDownloadUrl,
      watchReport: report ?? undefined,
      appliedFixLog: fixLog && fixLog.length > 0 ? fixLog : undefined,
    };
    await saveRenderRecord(record);

    // Archive WebCodecs MP4 onto server disk (chunked 8MB upload for large videos to bypass proxy limits)
    if (out.mp4Blob && out.mp4Blob.size <= 1000 * 1024 * 1024) {
      const mp4Blob = out.mp4Blob;
      const uploadTask = (async () => {
        try {
          let serverRec: { id?: string; downloadUrl?: string } | undefined;

          if (mp4Blob.size <= 16 * 1024 * 1024) {
            setServerArchiveNote('Saving MP4 to server...');
            const qs = new URLSearchParams({
              renderId,
              projectId: targetProjectId,
              projectName: targetProjectName,
              fps: String(fps),
              width: String(width),
              height: String(height),
              durationSec: String(passDuration),
              clipRange,
              engineLabel: out.engineLabel,
            });
            const resp = await fetch(`/api/renders/upload?${qs.toString()}`, {
              method: 'POST',
              headers: { 'Content-Type': 'video/mp4' },
              body: mp4Blob,
            });
            if (resp.ok) {
              const data = (await resp.json()) as {
                renderRecord?: { id?: string; downloadUrl?: string };
              };
              serverRec = data.renderRecord;
            }
          } else {
            const CHUNK_SIZE = 8 * 1024 * 1024;
            const totalChunks = Math.ceil(mp4Blob.size / CHUNK_SIZE);
            setServerArchiveNote(`Archiving to server (0/${totalChunks})...`);
            const startResp = await fetch('/api/renders/upload/start', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                renderId,
                projectId: targetProjectId,
                projectName: targetProjectName,
                fps,
                width,
                height,
                durationSec: passDuration,
                clipRange,
                engineLabel: out.engineLabel,
              }),
            });
            if (!startResp.ok) throw new Error('Server upload start failed');
            const { uploadId } = (await startResp.json()) as { uploadId: string };

            for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
              const start = chunkIdx * CHUNK_SIZE;
              const end = Math.min(mp4Blob.size, start + CHUNK_SIZE);
              const slice = mp4Blob.slice(start, end);
              const chunkResp = await fetch(
                `/api/renders/upload/chunk?uploadId=${encodeURIComponent(uploadId)}`,
                {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/octet-stream' },
                  body: slice,
                }
              );
              if (!chunkResp.ok) throw new Error('Chunk upload failed');
              setServerArchiveNote(`Archiving to server (${chunkIdx + 1}/${totalChunks})...`);
            }

            const finishResp = await fetch('/api/renders/upload/finish', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ uploadId }),
            });
            if (finishResp.ok) {
              const finishData = (await finishResp.json()) as {
                renderRecord?: { id?: string; downloadUrl?: string };
              };
              serverRec = finishData.renderRecord;
            }
          }

          if (serverRec?.id) {
            record.serverRenderId = serverRec.id;
            record.downloadUrl = serverRec.downloadUrl;
            await saveRenderRecord(record);
            setServerArchiveNote(null);
            if (currentProjectIdRef.current === targetProjectId) {
              void refreshSavedRenders(targetProjectId, false);
            }
            void refreshAllChapterRenders();
          } else {
            setServerArchiveNote('Server archive failed (download above from memory)');
          }
        } catch {
          setServerArchiveNote('Server archive failed (use Download MP4 above now)');
        }
      })();

      if (awaitServerUpload) {
        await uploadTask;
      }
    }

    await refreshAllChapterRenders();
    return record;
  };

  const runRenderPipeline = async (overrideState?: {
    pages: MangaPageItem[];
    cues: SubtitleCue[];
    settings: SpreadSettings;
  }) => {
    const targetProjectId = projectId;
    const targetProjectName = projectName;
    activeJobProjectIdRef.current = targetProjectId;
    setRenderingProjectName(targetProjectName);

    cancelRef.current = false;
    setStatus('rendering');
    setErrorMsg(null);
    setWatchError(null);
    if (!overrideState) {
      setWatchReport(null);
      setAppliedFixLog([]);
    }

    let curPages = overrideState?.pages ?? pages;
    let curCues = overrideState?.cues ?? cues;
    let curSettings = overrideState?.settings ?? settings;

    const maxLoops = autoWatchAndFix ? 2 : 1;
    const accumulatedLog: string[] = [];

    try {
      for (let pass = 1; pass <= maxLoops; pass++) {
        setStatus('rendering');
        const computed =
          pass === 1 && !overrideState
            ? { windows, totalDuration }
            : computePageWindows(curPages, curCues, curSettings, audioInfo?.durationSec ?? 0);
        const passDuration =
          clipRange === '10s' ? Math.min(computed.totalDuration, 10) : computed.totalDuration;

        const out = await renderSinglePass({
          passPages: curPages,
          passWindows: computed.windows,
          passCues: curCues,
          passSettings: curSettings,
          passDuration,
        });

        const renderId = out.jobId || `wc-${Date.now()}`;
        setDownloadUrl(out.downloadUrl);
        setFileSizeBytes(out.sizeBytes);
        setLastJobId(out.jobId);
        setLastMp4Blob(out.mp4Blob);
        setActiveRenderId(renderId);
        setUsedEngineLabel(out.engineLabel);

        let latestReport: VideoWatchReport | null = null;
        if (autoWatchAndFix) {
          setStatus('watching');
          const report = await requestWatchReport({
            jobId: out.jobId,
            mp4Blob: out.mp4Blob,
            passPages: curPages,
            passCues: curCues,
            passSettings: curSettings,
          });
          latestReport = report;
          setWatchReport(report);

          if (pass < maxLoops && shouldContinueRefining(report, 85)) {
            const patched = applyCritiquePatches(
              {
                pages: curPages,
                cues: curCues,
                settings: curSettings,
                totalDurationSec: computed.totalDuration,
              },
              report.patches
            );
            if (patched.appliedChanges.length > 0) {
              curPages = patched.pages;
              curCues = patched.cues;
              curSettings = patched.settings;
              accumulatedLog.push(...patched.appliedChanges);
              setAppliedFixLog([...accumulatedLog]);
              if (onApplyAgentFixes) {
                onApplyAgentFixes({
                  pages: curPages,
                  cues: curCues,
                  settings: curSettings,
                });
              }
              continue;
            }
          }
        }

        await persistCompletedRender({
          renderId,
          targetProjectId,
          targetProjectName,
          out,
          passDuration,
          report: latestReport,
          fixLog: accumulatedLog,
        });
        await refreshSavedRenders(targetProjectId, false);
        break;
      }

      setStatus('done');
    } catch (err) {
      if (err instanceof Error && err.message === '__CANCELLED__') {
        setStatus('idle');
        await refreshSavedRenders(currentProjectIdRef.current, true);
        return;
      }
      setErrorMsg(err instanceof Error ? err.message : 'Render failed.');
      setStatus('error');
    } finally {
      activeJobProjectIdRef.current = null;
      setRenderingProjectName(null);
    }
  };

  const handleWatchRenderedVideo = async () => {
    if (!lastJobId && !lastMp4Blob) return;
    setIsWatching(true);
    setWatchError(null);
    try {
      const report = await requestWatchReport({
        jobId: lastJobId,
        mp4Blob: lastMp4Blob,
        passPages: pages,
        passCues: cues,
        passSettings: settings,
      });
      setWatchReport(report);
      if (activeRenderId) {
        const currentRec = savedRenders.find((r) => r.id === activeRenderId);
        if (currentRec) {
          await saveRenderRecord({ ...currentRec, watchReport: report });
          if (currentRec.serverRenderId) {
            fetch(`/api/renders/${encodeURIComponent(currentRec.serverRenderId)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ watchReport: report }),
            }).catch(() => {});
          }
          await refreshSavedRenders(projectId, false);
        }
      }
    } catch (err) {
      setWatchError(err instanceof Error ? err.message : 'Unable to inspect rendered video.');
    } finally {
      setIsWatching(false);
    }
  };

  const handleDeleteSavedRender = async (rec: SavedRenderRecord) => {
    await deleteRenderRecord(rec.id, rec.blobKey);
    if (rec.serverRenderId) {
      await fetch(`/api/renders/${encodeURIComponent(rec.serverRenderId)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    const wasActive = activeRenderId === rec.id;
    await refreshSavedRenders(projectId, wasActive);
  };

  const handleApplyWatchedFixes = async (reRenderAfter: boolean) => {
    if (!watchReport || !hasActionablePatches(watchReport.patches)) return;
    const patched = applyCritiquePatches(
      { pages, cues, settings, totalDurationSec: totalDuration },
      watchReport.patches
    );
    setAppliedFixLog(patched.appliedChanges);
    if (onApplyAgentFixes) {
      onApplyAgentFixes({
        pages: patched.pages,
        cues: patched.cues,
        settings: patched.settings,
      });
    }
    if (reRenderAfter) {
      await runRenderPipeline({
        pages: patched.pages,
        cues: patched.cues,
        settings: patched.settings,
      });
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

  const handleDownloadThumbnail = () => {
    const page = pages[thumbPageIndex] || pages[0];
    if (!page) return;
    const canvas = document.createElement('canvas');
    canvas.width = 1280;
    canvas.height = 720;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    renderYouTubeThumbnail(ctx, 1280, 720, page, ytTitle, imageCache);
    canvas.toBlob(
      (blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'komacut-youtube-thumbnail.jpg';
        a.click();
        URL.revokeObjectURL(url);
      },
      'image/jpeg',
      0.92
    );
  };

  const handleCopyChapters = async () => {
    await navigator.clipboard.writeText(initialPack.chaptersText);
    setCopiedChapters(true);
    setTimeout(() => setCopiedChapters(false), 1800);
  };

  const handleAiOptimizeYouTube = async () => {
    setIsOptimizingYt(true);
    setYtError(null);
    try {
      const resp = await fetch('/api/youtube-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scriptText: scriptRaw,
          chaptersText: initialPack.chaptersText,
          pageCount: pages.length,
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || 'AI SEO optimization failed.');
      if (data.title) setYtTitle(data.title);
      if (data.description) setYtDesc(data.description);
      if (Array.isArray(data.tags)) setYtTags(data.tags);
    } catch (err) {
      setYtError(err instanceof Error ? err.message : 'AI SEO failed.');
    } finally {
      setIsOptimizingYt(false);
    }
  };

  const moveQueueItem = (idx: number, dir: -1 | 1) => {
    const swapIdx = idx + dir;
    if (swapIdx < 0 || swapIdx >= queueOrder.length) return;
    setQueueOrder((prev) => {
      const next = [...prev];
      const temp = next[idx];
      next[idx] = next[swapIdx];
      next[swapIdx] = temp;
      return next;
    });
  };

  const renderSpecificProjectToServer = async (targetId: string): Promise<SavedRenderRecord | null> => {
    const rec = await loadProjectRecord(targetId);
    if (!rec) throw new Error(`Project record not found: ${targetId}`);

    const rehydrated = await rehydrateProjectMedia(rec);
    const tempImageCache = new Map<string, HTMLImageElement>();
    try {
      await Promise.all(
        rehydrated.pages
          .filter((p) => !p.excluded)
          .map(
            (page) =>
              new Promise<void>((resolve) => {
                const img = new Image();
                img.crossOrigin = 'anonymous';
                img.onload = () => {
                  tempImageCache.set(page.url, img);
                  resolve();
                };
                img.onerror = () => resolve();
                img.src = page.url;
              })
          )
      );

      const audioDur = rehydrated.audioInfo?.durationSec ?? 0;
      const computed = computePageWindows(rehydrated.pages, rec.cues, rec.settings, audioDur);
      const passDur = clipRange === '10s' ? Math.min(computed.totalDuration, 10) : computed.totalDuration;

      activeJobProjectIdRef.current = rec.id;
      setRenderingProjectName(rec.name);
      setStatus('rendering');

      const out = await renderSinglePass({
        passPages: rehydrated.pages,
        passWindows: computed.windows,
        passCues: rec.cues,
        passSettings: rec.settings,
        passDuration: passDur,
        passAudioInfo: rehydrated.audioInfo,
        passAudioFileBlob: rehydrated.audioFileBlob,
        passBgmInfo: rehydrated.bgmInfo,
        passBgmFileBlob: rehydrated.bgmFileBlob,
        passImageCache: tempImageCache,
        passProjectName: rec.name,
      });

      if (out.downloadUrl.startsWith('blob:')) {
        URL.revokeObjectURL(out.downloadUrl);
      }

      const renderId = out.jobId || `wc-${Date.now()}`;
      return await persistCompletedRender({
        renderId,
        targetProjectId: rec.id,
        targetProjectName: rec.name,
        out,
        passDuration: passDur,
        awaitServerUpload: true,
      });
    } finally {
      activeJobProjectIdRef.current = null;
      setRenderingProjectName(null);
      tempImageCache.clear();
      for (const u of rehydrated.createdObjectUrls) {
        URL.revokeObjectURL(u);
      }
    }
  };

  const latestServerRenderByProject = useMemo(() => {
    const map = new Map<string, SavedRenderRecord>();
    for (const r of allRenders) {
      if (!r.serverRenderId || !r.downloadUrl) continue;
      if (!map.has(r.projectId)) {
        map.set(r.projectId, r);
      }
    }
    return map;
  }, [allRenders]);

  const mergedChapterHistory = useMemo(
    () => allRenders.filter((r) => r.projectId === 'merged-chapter'),
    [allRenders]
  );

  const handleBatchRenderMissingParts = async () => {
    const targets = queueOrder
      .map((id) => projects.find((p) => p.id === id))
      .filter(
        (meta): meta is StoredProjectMeta =>
          Boolean(meta && includedPartIds[meta.id] && meta.pageCount > 0 && !latestServerRenderByProject.has(meta.id))
      );

    if (targets.length === 0) return;

    cancelRef.current = false;
    setIsBatchRunning(true);
    setChapterError(null);

    try {
      for (let i = 0; i < targets.length; i++) {
        if (cancelRef.current) break;
        const meta = targets[i];
        setBatchProgressText(`Rendering ${i + 1} / ${targets.length}: ${meta.name}`);
        await renderSpecificProjectToServer(meta.id);
      }
      setStatus('done');
    } catch (err) {
      if (!(err instanceof Error && err.message === '__CANCELLED__')) {
        setChapterError(err instanceof Error ? err.message : 'Batch render failed.');
        setStatus('error');
      } else {
        setStatus('idle');
      }
    } finally {
      setIsBatchRunning(false);
      setBatchProgressText(null);
      await refreshAllChapterRenders();
    }
  };

  const handleMergeSelectedParts = async () => {
    const readyRenderIds: string[] = [];
    for (const id of queueOrder) {
      if (!includedPartIds[id]) continue;
      const rec = latestServerRenderByProject.get(id);
      if (rec?.serverRenderId) {
        readyRenderIds.push(rec.serverRenderId);
      }
    }

    if (readyRenderIds.length === 0) {
      setChapterError('Render or select at least 1 part with a saved server MP4 first.');
      return;
    }

    setIsMergingChapter(true);
    setChapterError(null);
    try {
      const resp = await fetch('/api/renders/merge-chapter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          renderIds: readyRenderIds,
          outputName: chapterOutputName.trim() || 'Berserk Full Chapter',
          width,
          height,
          fps,
          fadeAudio: mergeFadeAudio,
          introCard: {
            enabled: introEnabled,
            title: introTitle,
            subtitle: introSubtitle,
            durationSec: introDurationSec,
          },
          outroCard: {
            enabled: outroEnabled,
            title: outroTitle,
            subtitle: outroSubtitle,
            durationSec: outroDurationSec,
          },
        }),
      });
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data.error || 'Failed to stitch chapter parts.');
      }
      if (data.renderRecord) {
        const mergedRec: SavedRenderRecord = {
          ...data.renderRecord,
          serverRenderId: data.renderRecord.id,
          resolution:
            data.renderRecord.width >= 2560
              ? '1440p'
              : data.renderRecord.width >= 1920
              ? '1080p'
              : '720p',
        };
        setMergedChapterRecord(mergedRec);
        await saveRenderRecord(mergedRec);
      }
      await refreshAllChapterRenders();
    } catch (err) {
      setChapterError(err instanceof Error ? err.message : 'Chapter stitch error.');
    } finally {
      setIsMergingChapter(false);
    }
  };

  const pct = progress.total > 0 ? Math.round((progress.current / progress.total) * 100) : 0;
  const isBusy =
    status === 'rendering' ||
    status === 'encoding' ||
    status === 'watching' ||
    isBatchRunning ||
    isMergingChapter;

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="render-modal-title"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-zinc-800 bg-[#111114] p-6 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-zinc-800 pb-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <Film className="h-5 w-5 text-red-500 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 id="render-modal-title" className="font-display text-lg font-semibold text-zinc-100 truncate">
                Render YouTube Video & Package
              </h2>
              {renderingProjectName && isBusy && (
                <p className="text-[11px] text-amber-400 truncate">
                  Rendering in background: {renderingProjectName}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            {isBusy && (
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 whitespace-nowrap"
              >
                <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Minimize</span>
              </button>
            )}
            <button
              type="button"
              aria-label="Close render dialog"
              onClick={onClose}
              className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Mode Tabs: Current Part Export vs Full Chapter Queue & Merger */}
        <div className="mt-4 flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-950 p-1">
          <button
            type="button"
            onClick={() => setModalMode('single')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
              modalMode === 'single'
                ? 'bg-zinc-800 text-white'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Film className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
            <span>Export Current Part</span>
          </button>
          <button
            type="button"
            onClick={() => setModalMode('chapter')}
            className={`flex-1 inline-flex items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
              modalMode === 'chapter'
                ? 'bg-red-600 text-white'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            <Layers className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Chapter Queue &amp; Part Merger ({projects.length})</span>
          </button>
        </div>

        {modalMode === 'chapter' ? (
          <div className="mt-5 flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 p-3 text-xs">
              <div>
                <p className="font-semibold text-zinc-100">Full-Chapter Stitch Queue</p>
                <p className="text-[11px] text-zinc-400">
                  Order parts, batch-render any missing episodes, add Intro/Outro cards, and merge into one MP4.
                </p>
              </div>
              <button
                type="button"
                disabled={
                  isBusy ||
                  queueOrder.every((id) => {
                    const m = projects.find((p) => p.id === id);
                    return !m || !includedPartIds[id] || m.pageCount === 0 || latestServerRenderByProject.has(id);
                  })
                }
                onClick={handleBatchRenderMissingParts}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 whitespace-nowrap"
              >
                <RefreshCw className={`h-3.5 w-3.5 text-red-400 ${isBatchRunning ? 'animate-spin' : ''}`} aria-hidden="true" />
                <span>Batch Render Missing Parts</span>
              </button>
            </div>

            {batchProgressText && (
              <div className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-medium text-zinc-200">{batchProgressText}</span>
                  <span className="font-mono-num text-red-400">{pct}%</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                  <div className="h-full bg-red-600 transition-all" style={{ width: `${pct}%` }} />
                </div>
              </div>
            )}

            <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto pr-1">
              {queueOrder.map((id, idx) => {
                const meta = projects.find((p) => p.id === id);
                if (!meta) return null;
                const readyRec = latestServerRenderByProject.get(id);
                const checked = Boolean(includedPartIds[id]);
                return (
                  <div
                    key={id}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                      readyRec
                        ? 'border-emerald-800/50 bg-emerald-950/10'
                        : 'border-zinc-800 bg-zinc-950/70'
                    }`}
                  >
                    <label className="flex min-w-0 flex-1 items-center gap-2.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={isBusy}
                        onChange={(e) =>
                          setIncludedPartIds((prev) => ({ ...prev, [id]: e.target.checked }))
                        }
                        className="h-4 w-4 accent-red-600 shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold text-zinc-100">{meta.name}</p>
                        <p className="text-[11px] text-zinc-400 font-mono-num">
                          {meta.pageCount} pages · {meta.cueCount} cues
                          {readyRec
                            ? ` · MP4 Ready (${(readyRec.sizeBytes / (1024 * 1024)).toFixed(1)} MB)`
                            : meta.pageCount > 0
                              ? ' · Needs MP4 render'
                              : ' · Empty scans'}
                        </p>
                      </div>
                    </label>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        aria-label={`Move ${meta.name} up`}
                        disabled={idx === 0 || isBusy}
                        onClick={() => moveQueueItem(idx, -1)}
                        className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                      >
                        <ArrowUp className="h-3 w-3" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Move ${meta.name} down`}
                        disabled={idx === queueOrder.length - 1 || isBusy}
                        onClick={() => moveQueueItem(idx, 1)}
                        className="rounded border border-zinc-800 bg-zinc-900 p-1 text-zinc-400 hover:text-white disabled:opacity-30"
                      >
                        <ArrowDown className="h-3 w-3" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Intro / Outro Cards & Master Fade Settings */}
            <div className="grid grid-cols-1 gap-3 rounded-lg border border-zinc-800 bg-zinc-950/70 p-3.5 text-xs sm:grid-cols-2">
              <div className="flex flex-col gap-2">
                <label className="flex items-center gap-2 font-semibold text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={introEnabled}
                    disabled={isBusy}
                    onChange={(e) => setIntroEnabled(e.target.checked)}
                    className="h-4 w-4 accent-red-600"
                  />
                  <span>Intro Title Card ({introDurationSec.toFixed(1)}s)</span>
                </label>
                {introEnabled && (
                  <div className="flex flex-col gap-1.5 pl-6">
                    <input
                      type="text"
                      dir="auto"
                      placeholder="Intro Headline"
                      value={introTitle}
                      onChange={(e) => setIntroTitle(e.target.value)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                    />
                    <input
                      type="text"
                      dir="auto"
                      placeholder="Intro Subtitle"
                      value={introSubtitle}
                      onChange={(e) => setIntroSubtitle(e.target.value)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300"
                    />
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-2">
                <label className="flex items-center gap-2 font-semibold text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={outroEnabled}
                    disabled={isBusy}
                    onChange={(e) => setOutroEnabled(e.target.checked)}
                    className="h-4 w-4 accent-red-600"
                  />
                  <span>Outro End Card ({outroDurationSec.toFixed(1)}s)</span>
                </label>
                {outroEnabled && (
                  <div className="flex flex-col gap-1.5 pl-6">
                    <input
                      type="text"
                      dir="auto"
                      placeholder="Outro Headline"
                      value={outroTitle}
                      onChange={(e) => setOutroTitle(e.target.value)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                    />
                    <input
                      type="text"
                      dir="auto"
                      placeholder="Outro Call to Action"
                      value={outroSubtitle}
                      onChange={(e) => setOutroSubtitle(e.target.value)}
                      className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-300"
                    />
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-2.5 sm:col-span-2">
                <div className="flex items-center gap-2">
                  <label htmlFor="chapter-out-name" className="text-zinc-400">
                    Output Title:
                  </label>
                  <input
                    id="chapter-out-name"
                    type="text"
                    value={chapterOutputName}
                    onChange={(e) => setChapterOutputName(e.target.value)}
                    className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-100"
                  />
                </div>
                <label className="flex items-center gap-2 text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mergeFadeAudio}
                    disabled={isBusy}
                    onChange={(e) => setMergeFadeAudio(e.target.checked)}
                    className="h-4 w-4 accent-red-600"
                  />
                  <span>Fade Chapter Audio In / Out</span>
                </label>
              </div>
            </div>

            {chapterError && <p className="text-xs text-red-400">{chapterError}</p>}

            {mergedChapterRecord && mergedChapterRecord.downloadUrl && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-emerald-800/60 bg-emerald-950/20 p-3.5 text-xs">
                <div>
                  <p className="font-semibold text-emerald-300">
                    Full Chapter Ready: {mergedChapterRecord.projectName}
                  </p>
                  <p className="mt-0.5 text-[11px] text-emerald-400/80 font-mono-num">
                    {(mergedChapterRecord.sizeBytes / (1024 * 1024)).toFixed(2)} MB ·{' '}
                    {formatTimecode(mergedChapterRecord.durationSec)} · {mergedChapterRecord.width}×
                    {mergedChapterRecord.height}
                  </p>
                </div>
                <a
                  href={`${mergedChapterRecord.downloadUrl}?download=1`}
                  download="komacut-full-chapter.mp4"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-zinc-950 hover:bg-emerald-400 whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Download Full Chapter</span>
                </a>
              </div>
            )}

            {mergedChapterHistory.length > 0 && (
              <div className="flex flex-col gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-[11px]">
                <span className="font-semibold text-zinc-300">
                  Saved Full-Chapter Exports ({mergedChapterHistory.length})
                </span>
                {mergedChapterHistory.slice(0, 4).map((mRec) => (
                  <div
                    key={mRec.id}
                    className="flex items-center justify-between gap-2 rounded border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
                  >
                    <span className="truncate text-zinc-200">
                      {mRec.projectName} · {(mRec.sizeBytes / (1024 * 1024)).toFixed(1)} MB ·{' '}
                      {formatSavedAge(mRec.createdAt)}
                    </span>
                    {mRec.downloadUrl && (
                      <a
                        href={`${mRec.downloadUrl}?download=1`}
                        download={`komacut-${mRec.id}.mp4`}
                        className="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-semibold text-zinc-200 hover:bg-zinc-800"
                      >
                        Download MP4
                      </a>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 border-t border-zinc-800 pt-4">
              {isBatchRunning && (
                <button
                  type="button"
                  onClick={() => {
                    cancelRef.current = true;
                  }}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
                >
                  Stop Batch
                </button>
              )}
              <button
                type="button"
                disabled={isBusy}
                onClick={handleMergeSelectedParts}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-5 py-2 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-40"
              >
                <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                <span>{isMergingChapter ? 'Stitching Chapter MP4...' : 'Stitch Selected Parts'}</span>
              </button>
            </div>
          </div>
        ) : (
        <div className="mt-5 flex flex-col gap-4">
          {/* Quick YouTube Export Presets */}
          <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/80 p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-zinc-200">
                YouTube Export Presets
              </span>
              <span className="text-[11px] text-zinc-400 font-mono-num">
                Target {(activeEncodingSpec.videoBitrateBps / 1_000_000).toFixed(1).replace(/\.0$/, '')} Mbps · 192 kbps AAC · +faststart
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {YOUTUBE_EXPORT_PRESETS.map((preset) => {
                const isSelected = exportPreset === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={isBusy}
                    onClick={() => applyExportPreset(preset)}
                    className={`flex flex-col items-start rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-50 ${
                      isSelected
                        ? 'border-red-500/80 bg-red-950/30 text-zinc-100'
                        : 'border-zinc-800 bg-zinc-900/60 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-900'
                    }`}
                  >
                    <span className="text-[11px] font-semibold leading-tight">
                      {preset.label}
                    </span>
                    <span className="mt-0.5 text-[10px] text-zinc-400 leading-snug">
                      {preset.subtitle}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="export-res" className="text-xs font-medium text-zinc-300">
                Resolution
              </label>
              <select
                id="export-res"
                disabled={isBusy}
                value={resolution}
                onChange={(e) => {
                  setResolution(e.target.value as '1440p' | '1080p' | '720p');
                  setExportPreset('custom');
                }}
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
              >
                <option value="1080p">1920×1080 (YouTube HD)</option>
                <option value="1440p">2560×1440 (YouTube VP9)</option>
                <option value="720p">1280×720</option>
              </select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="export-fps" className="text-xs font-medium text-zinc-300">
                Frame Rate
              </label>
              <select
                id="export-fps"
                disabled={isBusy}
                value={fps}
                onChange={(e) => {
                  setFps(Number(e.target.value) as 24 | 30 | 60);
                  setExportPreset('custom');
                }}
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
              >
                <option value={30}>30 fps</option>
                <option value={24}>24 fps</option>
                <option value={60}>60 fps (Ultra Smooth)</option>
              </select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="export-range" className="text-xs font-medium text-zinc-300">
                Clip Range
              </label>
              <select
                id="export-range"
                disabled={isBusy}
                value={clipRange}
                onChange={(e) => setClipRange(e.target.value as 'full' | '10s')}
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
              >
                <option value="full">Full Video</option>
                <option value="10s">First 10s Test</option>
              </select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="export-engine" className="text-xs font-medium text-zinc-300">
                Export Engine
              </label>
              <select
                id="export-engine"
                disabled={isBusy}
                value={engine}
                onChange={(e) => setEngine(e.target.value as 'auto' | 'gpu' | 'cpu' | 'ffmpeg')}
                className="rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
              >
                <option value="auto">Auto (GPU First)</option>
                <option value="gpu">GPU Hardware (Fastest)</option>
                <option value="cpu">CPU Multi-Thread (WebCodecs)</option>
                <option value="ffmpeg">Server FFmpeg (Smallest File)</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-6 gap-y-2.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-3 text-xs">
            <label className="flex items-center gap-2 text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={burnSubtitles}
                disabled={isBusy}
                onChange={(e) => {
                  setBurnSubtitles(e.target.checked);
                  setExportPreset('custom');
                }}
                className="h-4 w-4 accent-red-600"
              />
              <span>Burn narration subtitles</span>
            </label>
            <label className="flex items-center gap-2 text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={hideBadges}
                disabled={isBusy}
                onChange={(e) => {
                  setHideBadges(e.target.checked);
                  setExportPreset('custom');
                }}
                className="h-4 w-4 accent-red-600"
              />
              <span>Hide helper badges in video</span>
            </label>
            <label className="flex items-center gap-2 text-zinc-200 cursor-pointer">
              <input
                type="checkbox"
                checked={autoWatchAndFix}
                disabled={isBusy}
                onChange={(e) => setAutoWatchAndFix(e.target.checked)}
                className="h-4 w-4 accent-red-600"
              />
              <span className="inline-flex items-center gap-1">
                <Bot className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
                Auto-Watch &amp; Self-Fix Loop
              </span>
            </label>

            <div className="flex w-full flex-wrap items-center justify-between gap-3 border-t border-zinc-800/80 pt-2.5">
              <div className="flex items-center gap-2">
                <label htmlFor="export-motion-blur" className="font-medium text-zinc-300">
                  Motion Smoothness:
                </label>
                <select
                  id="export-motion-blur"
                  disabled={isBusy}
                  value={String(localMotionBlur)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    setLocalMotionBlur(val);
                    setExportPreset('custom');
                    onChangeSettings?.({ motionBlur: val });
                  }}
                  className="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
                >
                  <option value="1">Cinema 180° Shutter Motion Blur</option>
                  <option value="0.5">Subtle 90° Shutter Motion Blur</option>
                  <option value="0">Off (Raw Crisp Frames)</option>
                </select>
              </div>
              <label className="flex items-center gap-2 text-zinc-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={localSmoothScroll}
                  disabled={isBusy}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setLocalSmoothScroll(checked);
                    setExportPreset('custom');
                    onChangeSettings?.({ smoothScroll: checked });
                  }}
                  className="h-4 w-4 accent-red-600"
                />
                <span>Smooth S-Curve Scroll</span>
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-400 font-mono-num">
            <span>
              Duration: {formatTimecode(exportDuration)}
              {bgmInfo ? ` · BGM (${bgmInfo.autoDuck ? 'Auto-Ducked' : 'Mixed'})` : ''}
            </span>
            <span>
              {totalFrames} frames · {exportProfile === 'master' ? 'Master' : 'YouTube'} H.264 MP4 + AAC
            </span>
          </div>

          {onApplyScript && hasUnappliedScriptChanges(scriptRaw, cues) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-700/60 bg-amber-950/30 p-3 text-xs">
              <span className="text-amber-200">
                Pasted narration script isn&apos;t applied to subtitle cues yet.
              </span>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => onApplyScript(scriptRaw)}
                className="rounded-md bg-amber-400 px-3 py-1.5 text-xs font-bold text-zinc-950 hover:bg-amber-300 disabled:opacity-50 whitespace-nowrap"
              >
                Apply Pasted Script Now
              </button>
            </div>
          )}

          {isBusy && (
            <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-200">
                  {status === 'watching'
                    ? 'AI Agent watching rendered MP4 & inspecting sync/blur/framing...'
                    : status === 'encoding'
                    ? 'Muxing H.264 MP4 + AAC audio...'
                    : `${usedEngineLabel}: frame ${progress.current} / ${progress.total}`}
                </span>
                <span className="font-mono-num text-red-400">
                  {status === 'watching' ? 'QA' : `${pct}%`}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full bg-red-600 transition-all duration-150"
                  style={{ width: `${status === 'watching' ? 100 : pct}%` }}
                />
              </div>
            </div>
          )}

          {errorMsg && <p className="text-xs text-red-400">{errorMsg}</p>}

          {status === 'done' && downloadUrl && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-800/60 bg-emerald-950/20 p-3.5">
              <div>
                <p className="text-xs font-semibold text-emerald-300">
                  Video ready ({usedEngineLabel})
                </p>
                <p className="mt-0.5 text-[11px] text-emerald-400/80 font-mono-num">
                  {(fileSizeBytes / (1024 * 1024)).toFixed(2)} MB · {width}×{height} MP4 ·{' '}
                  {serverArchiveNote || 'Saved to studio & uploads'}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isWatching}
                  onClick={handleWatchRenderedVideo}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-semibold text-zinc-100 hover:bg-zinc-800 disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Eye className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
                  <span>{isWatching ? 'Watching MP4...' : 'AI Watch & Check'}</span>
                </button>
                <a
                  href={downloadUrl}
                  download="komacut-manga-story.mp4"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-bold text-zinc-950 hover:bg-emerald-400 whitespace-nowrap shrink-0"
                >
                  <Download className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Download MP4</span>
                </a>
              </div>
            </div>
          )}

          {savedRenders.length > 0 && (
            <div className="flex flex-col gap-2 rounded-lg border border-zinc-800 bg-zinc-950/70 p-3.5">
              <div className="flex items-center justify-between">
                <h3 className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
                  <HardDrive className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                  <span>Saved Renders ({savedRenders.length})</span>
                </h3>
                <span className="text-[11px] text-zinc-500 font-mono-num">
                  {serverArchiveNote || 'uploads/renders & browser storage'}
                </span>
              </div>
              <div className="flex max-h-36 flex-col gap-1.5 overflow-y-auto pr-1">
                {savedRenders.map((rec) => {
                  const isSelected = activeRenderId === rec.id;
                  const directHref =
                    rec.downloadUrl
                      ? `${rec.downloadUrl}${rec.downloadUrl.includes('?') ? '&' : '?'}download=1`
                      : undefined;
                  const hasLocal = Boolean(verifiedLocalBlobs[rec.id]);
                  const isAvailable = Boolean(directHref || hasLocal);
                  return (
                    <div
                      key={rec.id}
                      className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-1.5 text-[11px] ${
                        isSelected
                          ? 'border-emerald-700/60 bg-emerald-950/20'
                          : 'border-zinc-800 bg-zinc-900/60'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => void hydrateRenderRecordIntoView(rec)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <p className="truncate font-medium text-zinc-200">
                          {rec.width}×{rec.height} · {rec.fps}fps · {(rec.sizeBytes / (1024 * 1024)).toFixed(2)} MB
                        </p>
                        <p className="truncate text-[10px] text-zinc-400 font-mono-num">
                          {rec.engineLabel} · {formatSavedAge(rec.createdAt)}
                        </p>
                      </button>
                      <div className="flex items-center gap-1 shrink-0">
                        {directHref ? (
                          <a
                            href={directHref}
                            download={`komacut-${rec.id}.mp4`}
                            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-200 hover:bg-zinc-800"
                          >
                            MP4
                          </a>
                        ) : hasLocal ? (
                          <button
                            type="button"
                            onClick={() => void handleDownloadLocalRecord(rec)}
                            className="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-200 hover:bg-zinc-800"
                          >
                            MP4
                          </button>
                        ) : !isAvailable ? (
                          <span className="rounded border border-amber-800/60 bg-amber-950/30 px-2 py-0.5 text-[10px] text-amber-300">
                            File missing
                          </span>
                        ) : null}
                        <button
                          type="button"
                          aria-label="Delete saved render"
                          onClick={() => void handleDeleteSavedRender(rec)}
                          className="rounded p-1 text-zinc-500 hover:bg-red-950/50 hover:text-red-400"
                        >
                          <Trash2 className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {watchError && <p className="text-xs text-red-400">{watchError}</p>}

          {/* Agent Video Watch Report & One-Click Self-Fix */}
          {watchReport && (
            <div
              data-testid="video-watch-report"
              className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/85 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {watchReport.passed ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                  ) : (
                    <Bot className="h-4 w-4 text-amber-400" aria-hidden="true" />
                  )}
                  <h3 className="text-xs font-semibold text-zinc-100">
                    AI Video Watch Report
                  </h3>
                  <span
                    className={`font-mono-num text-xs font-bold ${
                      watchReport.passed ? 'text-emerald-400' : 'text-amber-400'
                    }`}
                  >
                    {watchReport.overallScore}/100 · {watchReport.passed ? 'Passed' : 'Needs Fixes'}
                  </span>
                </div>

                {hasActionablePatches(watchReport.patches) && (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleApplyWatchedFixes(false)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800"
                    >
                      <Wrench className="h-3 w-3 text-amber-400" aria-hidden="true" />
                      <span>Apply Fixes to Studio</span>
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => handleApplyWatchedFixes(true)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-red-700 disabled:opacity-40"
                    >
                      <RefreshCw className="h-3 w-3" aria-hidden="true" />
                      <span>Apply Fixes &amp; Re-Render</span>
                    </button>
                  </div>
                )}
              </div>

              <p className="text-xs text-zinc-300 leading-relaxed">{watchReport.summary}</p>

              {watchReport.contactSheetDataUrl && (
                <div className="overflow-hidden rounded-lg border border-zinc-800 bg-black">
                  <img
                    src={watchReport.contactSheetDataUrl}
                    alt="Sampled video keyframes inspected by the AI agent"
                    className="w-full block"
                  />
                </div>
              )}

              {watchReport.issues.length > 0 && (
                <ul className="flex flex-col gap-1.5">
                  {watchReport.issues.map((issue, idx) => (
                    <li
                      key={`${issue.category}-${idx}`}
                      className="rounded border border-zinc-800/90 bg-zinc-900/70 px-3 py-2 text-[11px]"
                    >
                      <div className="flex flex-wrap items-center gap-2 font-mono-num">
                        <span className="text-zinc-400">{formatTimecode(issue.timestampSec)}</span>
                        <span
                          className={
                            issue.severity === 'high'
                              ? 'text-red-400 font-bold uppercase'
                              : issue.severity === 'medium'
                              ? 'text-amber-400 font-semibold uppercase'
                              : 'text-zinc-400 uppercase'
                          }
                        >
                          {issue.severity}
                        </span>
                        <span className="text-zinc-500">{issue.category}</span>
                      </div>
                      <p className="mt-1 text-zinc-200">{issue.description}</p>
                      <p className="mt-0.5 text-zinc-400">Fix: {issue.fixAction}</p>
                    </li>
                  ))}
                </ul>
              )}

              {appliedFixLog.length > 0 && (
                <div className="rounded border border-emerald-900/60 bg-emerald-950/20 px-3 py-2 text-[11px] text-emerald-300">
                  <p className="font-semibold">Auto-applied adjustments:</p>
                  <ul className="mt-1 list-disc pl-4 text-emerald-200/90">
                    {appliedFixLog.map((entry, idx) => (
                      <li key={idx}>{entry}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {/* YouTube Packaging Kit */}
          <div className="flex flex-col gap-3 rounded-lg border border-zinc-800 bg-zinc-950/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-zinc-100">
                  YouTube Chapters, SEO Metadata &amp; 1280×720 Thumbnail
                </h3>
                <p className="text-[11px] text-zinc-500 font-mono-num">
                  {initialPack.chapters.length} chapter timestamp(s) generated from synced cues
                </p>
              </div>
              <button
                type="button"
                disabled={isOptimizingYt}
                onClick={handleAiOptimizeYouTube}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5 text-red-400" aria-hidden="true" />
                <span>{isOptimizingYt ? 'Generating...' : 'AI Optimize SEO'}</span>
              </button>
            </div>

            {ytError && <p className="text-xs text-amber-400">{ytError}</p>}

            <div className="flex flex-col gap-2">
              <label htmlFor="yt-title-input" className="text-[11px] font-medium text-zinc-400">
                Video Title (also rendered on Thumbnail)
              </label>
              <input
                id="yt-title-input"
                type="text"
                dir="auto"
                value={ytTitle}
                onChange={(e) => setYtTitle(e.target.value)}
                className="w-full rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-zinc-600 focus:outline-none"
              />
            </div>

            <div className="flex flex-col gap-2">
              <label htmlFor="yt-desc-input" className="text-[11px] font-medium text-zinc-400">
                Description &amp; Timestamps
              </label>
              <textarea
                id="yt-desc-input"
                rows={5}
                dir="auto"
                value={ytDesc}
                onChange={(e) => setYtDesc(e.target.value)}
                className="w-full rounded border border-zinc-800 bg-zinc-900 p-2 font-mono text-[11px] leading-relaxed text-zinc-200 focus:border-zinc-600 focus:outline-none"
              />
            </div>

            {ytTags.length > 0 && (
              <p className="text-[11px] text-zinc-400">
                Tags: <span className="text-zinc-300">{ytTags.join(', ')}</span>
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex items-center gap-2">
                <label htmlFor="thumb-page-select" className="text-[11px] text-zinc-400">
                  Thumb Page:
                </label>
                <select
                  id="thumb-page-select"
                  value={thumbPageIndex}
                  onChange={(e) => setThumbPageIndex(Number(e.target.value))}
                  className="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200"
                >
                  {pages.map((p, idx) => (
                    <option key={p.id} value={idx}>
                      Page {String(idx + 1).padStart(2, '0')}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyChapters}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800"
                >
                  {copiedChapters ? (
                    <Check className="h-3.5 w-3.5 text-emerald-400" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedChapters ? 'Copied Chapters' : 'Copy Chapters'}</span>
                </button>

                <button
                  type="button"
                  disabled={pages.length === 0}
                  onClick={handleDownloadThumbnail}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
                >
                  <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Download 1280×720 Thumb</span>
                </button>
              </div>
            </div>
          </div>

          <div className="mt-1 flex items-center justify-between gap-3 border-t border-zinc-800 pt-4">
            <button
              type="button"
              disabled={cues.length === 0}
              onClick={handleDownloadSrt}
              className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-40"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Export .SRT</span>
            </button>

            <div className="flex items-center gap-2">
              {isBusy && (
                <button
                  type="button"
                  onClick={() => {
                    cancelRef.current = true;
                  }}
                  className="rounded-lg border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                disabled={isBusy || pages.length === 0}
                onClick={() => runRenderPipeline()}
                className="inline-flex items-center gap-2 rounded-lg bg-red-600 px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-40"
              >
                <Film className="h-3.5 w-3.5" aria-hidden="true" />
                <span>
                  {autoWatchAndFix
                    ? 'Render, Watch & Auto-Fix'
                    : status === 'done'
                    ? 'Render Again'
                    : 'Start Render'}
                </span>
              </button>
            </div>
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
