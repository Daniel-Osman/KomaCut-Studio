import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BlurEditorPanel } from './components/BlurEditorPanel';
import { ImportPanel } from './components/ImportPanel';
import { PreviewStagePanel } from './components/PreviewStagePanel';
import { ProjectManagerModal } from './components/ProjectManagerModal';
import { RenderModal } from './components/RenderModal';
import { TopBar, type TopBarRenderIndicator, type WorkspaceTab } from './components/TopBar';
import { VoiceSyncPanel } from './components/VoiceSyncPanel';
import type {
  AudioTrackInfo,
  BgmTrackInfo,
  BlurRegion,
  MangaPageItem,
  SpreadSettings,
  SubtitleCue,
} from './types/manga';
import {
  decodeAudioPeaksFromBuffer,
  decodeAudioPeaksFromUrl,
  getImageDimensions,
} from './utils/audioUtils';
import { concatEpisodeVoiceOvers } from './utils/audioConcat';
import {
  createDemoAlignedCues,
  createDemoPages,
  DEFAULT_SPREAD_SETTINGS,
  DEMO_AUDIO_URL,
  DEMO_FILENAME_LIST,
  DEMO_SCRIPT_TEXT,
} from './utils/demoData';
import {
  createPart2AlignedCues,
  createPart2AudioInfo,
  PART2_PROJECT_ID,
  PART2_PROJECT_NAME,
  PART2_SCRIPT_TEXT,
} from './utils/berserkPart2Data';
import {
  createPart3AlignedCues,
  createPart3AudioInfo,
  PART3_PROJECT_ID,
  PART3_PROJECT_NAME,
  PART3_SCRIPT_TEXT,
} from './utils/berserkPart3Data';
import {
  createPart4AlignedCues,
  createPart4AudioInfo,
  PART4_PROJECT_ID,
  PART4_PROJECT_NAME,
  PART4_SCRIPT_TEXT,
} from './utils/berserkPart4Data';
import {
  createPart5AlignedCues,
  createPart5AudioInfo,
  PART5_PROJECT_ID,
  PART5_PROJECT_NAME,
  PART5_SCRIPT_TEXT,
} from './utils/berserkPart5Data';
import {
  createPart6AlignedCues,
  createPart6AudioInfo,
  PART6_PROJECT_ID,
  PART6_PROJECT_NAME,
  PART6_SCRIPT_TEXT,
} from './utils/berserkPart6Data';
import { parseSubtitleScript } from './utils/parsers';
import {
  decodeProjectBackupBundle,
  encodeProjectBackupBundle,
  isProjectBackupBundle,
} from './utils/projectBackup';
import {
  createDefaultProjectUiState,
  generateNextProjectName,
  mergeUiStatePatch,
  sanitizeProjectName,
  sortProjectsByUpdated,
  toProjectMeta,
  type MergedEpisodeMarker,
  type ProjectSaveStatus,
  type ProjectUiState,
  type StoredProjectMeta,
  type StoredProjectRecord,
} from './utils/projectHelpers';
import { mergeProjectRecords, type MergeSourceInput } from './utils/projectMerge';
import {
  collectProjectMediaBlobs,
  deleteProjectRecord,
  getStoredActiveProjectId,
  listAllProjectsMerged,
  loadLocalProjectRecord,
  loadMediaBlob,
  loadProjectRecord,
  rehydrateProjectMedia,
  saveMediaBlob,
  saveProjectRecord,
  saveQuickUiState,
  serializeProjectState,
  setStoredActiveProjectId,
  syncProjectToServer,
} from './utils/projectStore';
import { buildInitialCuesFromScript, computePageWindows } from './utils/timeline';
import { stitchTwoPagesIntoWideSpread } from './utils/pageStitcher';

const DEMO_PROJECT_ID = 'demo-berserk-ch001';
const DEMO_PROJECT_NAME = 'Berserk Demo (Ch. 001)';
const PART2_SEED_FLAG = 'komacut_seeded_part_p005_p049_v2';
const PART3_SEED_FLAG = 'komacut_seeded_part_p050_p094_v1';
const PART4_SEED_FLAG = 'komacut_seeded_part_p099_p141_v1';
const PART5_SEED_FLAG = 'komacut_seeded_part_p142_p185_v1';
const PART6_SEED_FLAG = 'komacut_seeded_part_p186_p223_v1';

function parseTabQueryParam(): WorkspaceTab | null {
  const params = new URLSearchParams(window.location.search);
  const t = params.get('tab') as WorkspaceTab | null;
  if (t === 'import' || t === 'blur' || t === 'sync' || t === 'preview') return t;
  return null;
}

export default function App() {
  const [isHydrated, setIsHydrated] = useState(false);
  const [projectsList, setProjectsList] = useState<StoredProjectMeta[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string>(DEMO_PROJECT_ID);
  const [activeProjectName, setActiveProjectName] = useState<string>(DEMO_PROJECT_NAME);
  const [activeProjectCreatedAt, setActiveProjectCreatedAt] = useState<number>(() => Date.now());
  const [activeProjectIsDemo, setActiveProjectIsDemo] = useState<boolean>(true);
  const [saveStatus, setSaveStatus] = useState<ProjectSaveStatus>('saved');
  const [saveErrorMsg, setSaveErrorMsg] = useState<string | null>(null);
  const [serverReachable, setServerReachable] = useState<boolean>(true);
  const [isProjectsOpen, setIsProjectsOpen] = useState(false);

  const [uiState, setUiState] = useState<ProjectUiState>(() => {
    const initial = createDefaultProjectUiState('demo-page-0');
    const urlTab = parseTabQueryParam();
    return urlTab ? { ...initial, activeTab: urlTab } : initial;
  });
  const activeTab = uiState.activeTab;

  const [pages, setPages] = useState<MangaPageItem[]>(() => createDemoPages());
  const [filenameListRaw, setFilenameListRaw] = useState<string>(DEMO_FILENAME_LIST);
  const [scriptRaw, setScriptRaw] = useState<string>(DEMO_SCRIPT_TEXT);
  const [cues, setCues] = useState<SubtitleCue[]>(() => createDemoAlignedCues());
  const [settings, setSettings] = useState<SpreadSettings>(DEFAULT_SPREAD_SETTINGS);

  const [audioInfo, setAudioInfo] = useState<AudioTrackInfo | null>(null);
  const [audioFileBlob, setAudioFileBlob] = useState<Blob | null>(null);

  const [bgmInfo, setBgmInfo] = useState<BgmTrackInfo | null>(null);
  const [bgmFileBlob, setBgmFileBlob] = useState<Blob | null>(null);
  const [activeEpisodeMarkers, setActiveEpisodeMarkers] = useState<MergedEpisodeMarker[] | undefined>(
    undefined
  );

  const [isRenderOpen, setIsRenderOpen] = useState(false);
  const [renderIndicator, setRenderIndicator] = useState<TopBarRenderIndicator>({
    status: 'idle',
    progressPct: 0,
  });
  const [previewSeekRequest, setPreviewSeekRequest] = useState<{
    time: number;
    nonce: number;
  } | null>(null);
  const [panelSessionKey, setPanelSessionKey] = useState(0);

  const imageCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());
  const inMemoryMediaRef = useRef<Map<string, Blob>>(new Map());
  const [imagesVersion, setImagesVersion] = useState(0);
  const objectUrlsRef = useRef<string[]>([]);
  const saveTimerRef = useRef<number | null>(null);
  const quickUiTimerRef = useRef<number | null>(null);
  const skipNextAutoSaveRef = useRef<boolean>(true);
  const restoringScrollRef = useRef<boolean>(false);
  const lastRestoredScrollKeyRef = useRef<string>('');

  const uiStateRef = useRef<ProjectUiState>(uiState);

  const snapshotRef = useRef({
    id: activeProjectId,
    name: activeProjectName,
    createdAt: activeProjectCreatedAt,
    isDemo: activeProjectIsDemo,
    filenameListRaw,
    scriptRaw,
    pages,
    cues,
    settings,
    audioInfo,
    bgmInfo,
    episodeMarkers: activeEpisodeMarkers,
  });
  snapshotRef.current = {
    id: activeProjectId,
    name: activeProjectName,
    createdAt: activeProjectCreatedAt,
    isDemo: activeProjectIsDemo,
    filenameListRaw,
    scriptRaw,
    pages,
    cues,
    settings,
    audioInfo,
    bgmInfo,
    episodeMarkers: activeEpisodeMarkers,
  };

  const revokeActiveObjectUrls = useCallback(() => {
    for (const url of objectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    objectUrlsRef.current = [];
  }, []);

  useEffect(() => {
    return () => {
      revokeActiveObjectUrls();
    };
  }, [revokeActiveObjectUrls]);

  const decodeDemoAudioMetadata = useCallback(async (): Promise<AudioTrackInfo> => {
    try {
      const decoded = await decodeAudioPeaksFromUrl(DEMO_AUDIO_URL);
      return {
        name: 'voice_over_for_the_four_pages.mp3',
        url: DEMO_AUDIO_URL,
        mimeType: 'audio/mpeg',
        durationSec: decoded.durationSec,
        sampleRate: decoded.sampleRate,
        peaks: decoded.peaks,
        isDemo: true,
      };
    } catch {
      return {
        name: 'voice_over_for_the_four_pages.mp3',
        url: DEMO_AUDIO_URL,
        mimeType: 'audio/mpeg',
        durationSec: 60.52,
        sampleRate: 24000,
        peaks: [],
        isDemo: true,
      };
    }
  }, []);

  const applyProjectRecordToState = useCallback(
    async (record: StoredProjectRecord, overrideTab?: WorkspaceTab | null) => {
      revokeActiveObjectUrls();
      imageCacheRef.current.clear();

      const rehydrated = await rehydrateProjectMedia(record);
      objectUrlsRef.current = rehydrated.createdObjectUrls;

      let resolvedAudio = rehydrated.audioInfo;
      if (record.isDemo && (!resolvedAudio || resolvedAudio.peaks.length === 0)) {
        resolvedAudio = await decodeDemoAudioMetadata();
      }

      const baseUi = mergeUiStatePatch(
        createDefaultProjectUiState(rehydrated.pages[0]?.id ?? ''),
        record.uiState || {}
      );
      const nextUi = overrideTab ? { ...baseUi, activeTab: overrideTab } : baseUi;
      uiStateRef.current = nextUi;
      skipNextAutoSaveRef.current = true;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }

      setActiveProjectId(record.id);
      setActiveProjectName(record.name);
      setActiveProjectCreatedAt(record.createdAt);
      setActiveProjectIsDemo(record.isDemo);
      setFilenameListRaw(record.filenameListRaw);
      setScriptRaw(record.scriptRaw);
      setPages(rehydrated.pages);
      setCues(record.cues);
      setSettings(record.settings);
      setAudioInfo(resolvedAudio);
      setAudioFileBlob(rehydrated.audioFileBlob);
      setBgmInfo(rehydrated.bgmInfo);
      setBgmFileBlob(rehydrated.bgmFileBlob);
      setActiveEpisodeMarkers(record.episodeMarkers);
      setUiState(nextUi);
      setSaveStatus('saved');
      setSaveErrorMsg(null);
      setStoredActiveProjectId(record.id);
      setImagesVersion((v) => v + 1);
      setPanelSessionKey((k) => k + 1);
    },
    [decodeDemoAudioMetadata, revokeActiveObjectUrls]
  );

  // Startup hydration from Server + IndexedDB (clearing browser data or switching browsers preserves projects!)
  useEffect(() => {
    let mounted = true;
    const init = async () => {
      const urlTab = parseTabQueryParam();
      const storedId = getStoredActiveProjectId();
      const initialMerged = await listAllProjectsMerged();
      let list = initialMerged.projects;
      const serverHadProjects = initialMerged.serverList.length > 0;

      if (!mounted) return;
      setServerReachable(initialMerged.serverReachable);
      if (!initialMerged.serverReachable && initialMerged.serverError) {
        setSaveErrorMsg(initialMerged.serverError);
      }

      // Ensure the Berserk Demo project exists only when BOTH server and browser are empty
      if (list.length === 0) {
        const demoPages = createDemoPages();
        const demoCues = createDemoAlignedCues();
        const demoAudio = await decodeDemoAudioMetadata();
        if (!mounted) return;

        const seedRecord = serializeProjectState({
          id: DEMO_PROJECT_ID,
          name: DEMO_PROJECT_NAME,
          createdAt: Date.now() - 1000,
          isDemo: true,
          filenameListRaw: DEMO_FILENAME_LIST,
          scriptRaw: DEMO_SCRIPT_TEXT,
          pages: demoPages,
          cues: demoCues,
          settings: DEFAULT_SPREAD_SETTINGS,
          audioInfo: demoAudio,
          bgmInfo: null,
          uiState: createDefaultProjectUiState(demoPages[0]?.id ?? ''),
        });
        await saveProjectRecord(seedRecord);
        const refreshed = await listAllProjectsMerged();
        list = refreshed.projects;
        if (!mounted) return;
      }

      // Seed prepared Berserk parts only on fresh installs (never resurrect over existing server workspace)
      let newlySeededRecord: StoredProjectRecord | null = null;

      const trySeedPart = async (
        seedFlag: string,
        projectId: string,
        projectName: string,
        createdAtOffsetMs: number,
        scriptText: string,
        audioInfoValue: AudioTrackInfo,
        alignedCues: SubtitleCue[],
        replaceExistingMediaAndScript = false
      ) => {
        let alreadySeeded = false;
        try {
          alreadySeeded = window.localStorage.getItem(seedFlag) === '1';
        } catch {
          alreadySeeded = false;
        }

        if (alreadySeeded) {
          return;
        }

        const existsInList = list.some((item) => item.id === projectId);
        if (existsInList) {
          if (replaceExistingMediaAndScript) {
            const existing = await loadProjectRecord(projectId);
            if (existing && existing.pages.length === 0) {
              const upgraded: StoredProjectRecord = {
                ...existing,
                updatedAt: Date.now(),
                scriptRaw: scriptText,
                cues: alignedCues,
                audio: {
                  name: audioInfoValue.name,
                  url: audioInfoValue.url,
                  mimeType: audioInfoValue.mimeType,
                  durationSec: audioInfoValue.durationSec,
                  sampleRate: audioInfoValue.sampleRate,
                  peaks: audioInfoValue.peaks,
                  isDemo: audioInfoValue.isDemo,
                },
              };
              await saveProjectRecord(upgraded);
              list = (await listAllProjectsMerged()).projects;
            }
          }
          try {
            window.localStorage.setItem(seedFlag, '1');
          } catch {
            // ignore
          }
          return;
        }

        if (serverHadProjects) {
          try {
            window.localStorage.setItem(seedFlag, '1');
          } catch {
            // ignore
          }
          return;
        }

        const ui: ProjectUiState = {
          ...createDefaultProjectUiState(''),
          activeTab: urlTab || 'import',
        };

        const record = serializeProjectState({
          id: projectId,
          name: projectName,
          createdAt: Date.now() + createdAtOffsetMs,
          isDemo: false,
          filenameListRaw: '',
          scriptRaw: scriptText,
          pages: [],
          cues: alignedCues,
          settings: DEFAULT_SPREAD_SETTINGS,
          audioInfo: audioInfoValue,
          bgmInfo: null,
          uiState: ui,
        });

        await saveProjectRecord(record);
        try {
          window.localStorage.setItem(seedFlag, '1');
        } catch {
          // ignore
        }
        newlySeededRecord = record;
      };

      await trySeedPart(
        PART2_SEED_FLAG,
        PART2_PROJECT_ID,
        PART2_PROJECT_NAME,
        -900,
        PART2_SCRIPT_TEXT,
        createPart2AudioInfo(),
        createPart2AlignedCues(),
        true
      );
      if (!mounted) return;

      await trySeedPart(
        PART3_SEED_FLAG,
        PART3_PROJECT_ID,
        PART3_PROJECT_NAME,
        -700,
        PART3_SCRIPT_TEXT,
        createPart3AudioInfo(),
        createPart3AlignedCues()
      );
      if (!mounted) return;

      await trySeedPart(
        PART4_SEED_FLAG,
        PART4_PROJECT_ID,
        PART4_PROJECT_NAME,
        -500,
        PART4_SCRIPT_TEXT,
        createPart4AudioInfo(),
        createPart4AlignedCues()
      );
      if (!mounted) return;

      await trySeedPart(
        PART5_SEED_FLAG,
        PART5_PROJECT_ID,
        PART5_PROJECT_NAME,
        -300,
        PART5_SCRIPT_TEXT,
        createPart5AudioInfo(),
        createPart5AlignedCues()
      );
      if (!mounted) return;

      await trySeedPart(
        PART6_SEED_FLAG,
        PART6_PROJECT_ID,
        PART6_PROJECT_NAME,
        0,
        PART6_SCRIPT_TEXT,
        createPart6AudioInfo(),
        createPart6AlignedCues()
      );
      if (!mounted) return;

      if (newlySeededRecord) {
        const seeded = newlySeededRecord as StoredProjectRecord;
        setStoredActiveProjectId(seeded.id);
        await applyProjectRecordToState(seeded, urlTab);
        const updated = await listAllProjectsMerged();
        if (!mounted) return;
        setProjectsList(updated.projects);
        setServerReachable(updated.serverReachable);
        setIsHydrated(true);
        return;
      }

      const targetId =
        storedId && list.some((item) => item.id === storedId) ? storedId : list[0].id;
      const record = await loadProjectRecord(targetId);
      if (!mounted) return;

      if (record) {
        await applyProjectRecordToState(record, urlTab);
        if (!mounted) return;
        setProjectsList(list);
        setIsHydrated(true);

        // Background-sync any older browser-only projects to server so switching browsers never loses them
        if (initialMerged.serverReachable) {
          const localOnly = list.filter((item) => item.storageSource === 'local');
          if (localOnly.length > 0) {
            void (async () => {
              let anySynced = false;
              for (const meta of localOnly) {
                const localRec = await loadLocalProjectRecord(meta.id);
                if (!localRec) continue;
                const res = await syncProjectToServer(localRec, inMemoryMediaRef.current);
                if (res.ok) anySynced = true;
              }
              if (anySynced && mounted) {
                const after = await listAllProjectsMerged();
                if (mounted) {
                  setProjectsList(after.projects);
                  setServerReachable(after.serverReachable);
                }
              }
            })();
          }
        }
      }
    };

    init();
    return () => {
      mounted = false;
    };
  }, [applyProjectRecordToState, decodeDemoAudioMetadata]);

  const upsertProjectMeta = useCallback(
    (record: StoredProjectRecord, storageSource: StoredProjectMeta['storageSource'] = 'both') => {
      const meta = toProjectMeta(record, storageSource);
      setProjectsList((prev) => {
        const next = prev.some((item) => item.id === meta.id)
          ? prev.map((item) => (item.id === meta.id ? meta : item))
          : [meta, ...prev];
        return sortProjectsByUpdated(next);
      });
    },
    []
  );

  const scheduleQuickUiSave = useCallback((projectId: string, nextUi: ProjectUiState, immediate = false) => {
    if (immediate) {
      if (quickUiTimerRef.current !== null) {
        window.clearTimeout(quickUiTimerRef.current);
        quickUiTimerRef.current = null;
      }
      saveQuickUiState(projectId, nextUi);
      return;
    }
    if (quickUiTimerRef.current !== null) return;
    quickUiTimerRef.current = window.setTimeout(() => {
      quickUiTimerRef.current = null;
      saveQuickUiState(snapshotRef.current.id, uiStateRef.current);
    }, 500);
  }, []);

  const persistSnapshotWithStatus = useCallback(
    async (record: StoredProjectRecord) => {
      setSaveStatus('saving');
      const res = await saveProjectRecord(record, {
        explicitBlobs: inMemoryMediaRef.current,
      });
      setServerReachable(res.serverOk);
      if (res.serverOk && res.localOk) {
        upsertProjectMeta(record, 'both');
        setSaveStatus('saved');
        setSaveErrorMsg(null);
      } else if (res.serverOk && !res.localOk) {
        // Server saved everything even if browser quota was full
        upsertProjectMeta(record, 'server');
        setSaveStatus('saved');
        setSaveErrorMsg(null);
      } else if (!res.serverOk && res.localOk) {
        upsertProjectMeta(record, 'local');
        setSaveStatus('local-only');
        setSaveErrorMsg(
          res.error || 'Server storage unreachable. Changes are saved in this browser only.'
        );
      } else {
        setSaveStatus('error');
        setSaveErrorMsg(res.error || 'Could not save project to browser or server.');
      }
      return res;
    },
    [upsertProjectMeta]
  );

  const flushCurrentProject = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (quickUiTimerRef.current !== null) {
      window.clearTimeout(quickUiTimerRef.current);
      quickUiTimerRef.current = null;
    }
    const snap = snapshotRef.current;
    const record = serializeProjectState({
      ...snap,
      uiState: uiStateRef.current,
    });
    await persistSnapshotWithStatus(record);
  }, [persistSnapshotWithStatus]);

  // Calm debounced auto-save ONLY for actual project data edits (not playback/scroll ticks)
  useEffect(() => {
    if (!isHydrated) return;
    if (skipNextAutoSaveRef.current) {
      skipNextAutoSaveRef.current = false;
      return;
    }

    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }

    saveTimerRef.current = window.setTimeout(async () => {
      saveTimerRef.current = null;
      const snap = snapshotRef.current;
      const record = serializeProjectState({
        ...snap,
        uiState: uiStateRef.current,
      });
      await persistSnapshotWithStatus(record);
    }, 1500);

    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
    };
  }, [
    isHydrated,
    activeProjectId,
    activeProjectName,
    activeProjectCreatedAt,
    activeProjectIsDemo,
    filenameListRaw,
    scriptRaw,
    pages,
    cues,
    settings,
    audioInfo,
    bgmInfo,
    persistSnapshotWithStatus,
  ]);

  const patchUiState = useCallback(
    (patch: Partial<ProjectUiState>) => {
      const prev = uiStateRef.current;
      const next = mergeUiStatePatch(prev, patch);
      uiStateRef.current = next;

      const structuralChange =
        patch.activeTab !== undefined ||
        patch.blurSelectedPageId !== undefined ||
        patch.blurViewMode !== undefined ||
        patch.previewSpeed !== undefined ||
        patch.syncZoomLevel !== undefined;

      const immediateQuickSave =
        structuralChange ||
        patch.importPagesExpanded !== undefined ||
        patch.importInspectedPageIndex !== undefined;

      scheduleQuickUiSave(snapshotRef.current.id, next, immediateQuickSave);

      if (structuralChange) {
        setUiState(next);
      }
    },
    [scheduleQuickUiSave]
  );

  // Throttled scroll & pagehide/beforeunload state persistence without triggering re-renders
  useEffect(() => {
    if (!isHydrated) return;

    let scrollThrottleTimer: number | null = null;

    const writeCurrentScrollSync = () => {
      if (restoringScrollRef.current) return;
      const currentTab = uiStateRef.current.activeTab;
      const currentY = Math.round(window.scrollY);
      if (uiStateRef.current.scrollYByTab[currentTab] === currentY) return;

      const nextUi = mergeUiStatePatch(uiStateRef.current, {
        scrollYByTab: {
          ...uiStateRef.current.scrollYByTab,
          [currentTab]: currentY,
        },
      });
      uiStateRef.current = nextUi;
      scheduleQuickUiSave(snapshotRef.current.id, nextUi);
    };

    const onScroll = () => {
      if (restoringScrollRef.current) return;
      if (scrollThrottleTimer === null) {
        scrollThrottleTimer = window.setTimeout(() => {
          scrollThrottleTimer = null;
          writeCurrentScrollSync();
        }, 300);
      }
    };

    const onFlushBeforeLeave = () => {
      writeCurrentScrollSync();
      scheduleQuickUiSave(snapshotRef.current.id, uiStateRef.current, true);
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      const record = serializeProjectState({
        ...snapshotRef.current,
        uiState: uiStateRef.current,
      });
      void saveProjectRecord(record);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        onFlushBeforeLeave();
      }
    };

    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('pagehide', onFlushBeforeLeave);
    window.addEventListener('beforeunload', onFlushBeforeLeave);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('pagehide', onFlushBeforeLeave);
      window.removeEventListener('beforeunload', onFlushBeforeLeave);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (scrollThrottleTimer !== null) window.clearTimeout(scrollThrottleTimer);
      if (quickUiTimerRef.current !== null) {
        window.clearTimeout(quickUiTimerRef.current);
        quickUiTimerRef.current = null;
      }
    };
  }, [isHydrated, activeProjectId, scheduleQuickUiSave]);

  // Restore saved scroll position when hydrating, switching tabs, or switching projects
  useEffect(() => {
    if (!isHydrated) return;
    const key = `${activeProjectId}:${activeTab}`;
    if (lastRestoredScrollKeyRef.current === key) return;
    lastRestoredScrollKeyRef.current = key;

    const targetY = uiStateRef.current.scrollYByTab?.[activeTab] ?? 0;
    let cancelled = false;

    const applyScroll = () => {
      if (cancelled) return;
      restoringScrollRef.current = true;
      window.scrollTo({ top: targetY, behavior: 'instant' as ScrollBehavior });
      window.requestAnimationFrame(() => {
        restoringScrollRef.current = false;
      });
    };

    const rafId = window.requestAnimationFrame(applyScroll);
    const retryTimer = targetY > 0 ? window.setTimeout(applyScroll, 95) : null;

    const cancelOnUserScrollIntent = () => {
      cancelled = true;
    };
    window.addEventListener('wheel', cancelOnUserScrollIntent, { once: true, passive: true });
    window.addEventListener('touchstart', cancelOnUserScrollIntent, { once: true, passive: true });

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      window.removeEventListener('wheel', cancelOnUserScrollIntent);
      window.removeEventListener('touchstart', cancelOnUserScrollIntent);
    };
  }, [isHydrated, activeProjectId, activeTab]);

  // Preload page HTMLImageElements into cache
  useEffect(() => {
    let alive = true;
    for (const page of pages) {
      if (!imageCacheRef.current.has(page.url)) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          if (alive) setImagesVersion((v) => v + 1);
        };
        img.src = page.url;
        imageCacheRef.current.set(page.url, img);
      }
    }
    return () => {
      alive = false;
    };
  }, [pages]);

  const { windows, totalDuration } = useMemo(() => {
    const audioDur = audioInfo?.durationSec ?? 0;
    return computePageWindows(pages, cues, settings, audioDur);
  }, [pages, cues, settings, audioInfo]);

  const handleTabChange = (nextTab: WorkspaceTab) => {
    const currentY = Math.round(window.scrollY);
    patchUiState({
      activeTab: nextTab,
      scrollYByTab: {
        ...uiStateRef.current.scrollYByTab,
        [uiStateRef.current.activeTab]: currentY,
      },
    });
  };

  const handleLoadDemoIntoCurrent = useCallback(async () => {
    const demoAudio = await decodeDemoAudioMetadata();
    setPages(createDemoPages());
    setFilenameListRaw(DEMO_FILENAME_LIST);
    setScriptRaw(DEMO_SCRIPT_TEXT);
    setCues(createDemoAlignedCues());
    setSettings(DEFAULT_SPREAD_SETTINGS);
    setAudioFileBlob(null);
    setAudioInfo(demoAudio);
    setBgmInfo(null);
    setBgmFileBlob(null);
    setActiveProjectIsDemo(true);
  }, [decodeDemoAudioMetadata]);

  const handleUploadImages = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList)
      .filter((f) => f.type.startsWith('image/') || /\.(jpg|jpeg|png|webp|avif)$/i.test(f.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

    if (files.length === 0) return;

    const projId = snapshotRef.current.id;
    const loaded: MangaPageItem[] = await Promise.all(
      files.map(async (file, idx) => {
        const id = `page-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`;
        const blobKey = `blob_${projId}_${id}`;
        inMemoryMediaRef.current.set(blobKey, file);
        await saveMediaBlob(blobKey, file);
        const url = URL.createObjectURL(file);
        objectUrlsRef.current.push(url);
        const dims = await getImageDimensions(url);
        return {
          id,
          name: file.name,
          url,
          blobKey,
          width: dims.width,
          height: dims.height,
          spreadMode: 'auto',
          cameraPreset: 'scroll',
          blurs: [],
        };
      })
    );

    setActiveProjectIsDemo(false);
    setPages((prev) => {
      const isOnlyDemo = prev.every((p) => p.id.startsWith('demo-page-'));
      return isOnlyDemo ? loaded : [...prev, ...loaded];
    });
  };

  const handleStitchPages = useCallback(
    async (firstIndex: number, secondIndex: number) => {
      const currentPages = snapshotRef.current.pages;
      const firstPage = currentPages[firstIndex];
      const secondPage = currentPages[secondIndex];
      if (!firstPage || !secondPage) return;

      const stitched = await stitchTwoPagesIntoWideSpread(firstPage, secondPage, true);
      const projId = snapshotRef.current.id;
      const newId = `spread-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const blobKey = `blob_${projId}_${newId}`;
      inMemoryMediaRef.current.set(blobKey, stitched.blob);
      await saveMediaBlob(blobKey, stitched.blob);

      const url = URL.createObjectURL(stitched.blob);
      objectUrlsRef.current.push(url);

      const mergedPage: MangaPageItem = {
        id: newId,
        name: stitched.name,
        url,
        blobKey,
        width: stitched.width,
        height: stitched.height,
        spreadMode: 'wide',
        cameraPreset: firstPage.cameraPreset,
        zoomFocus: firstPage.zoomFocus,
        blurs: stitched.blurs,
        scriptBlockNumber: firstPage.scriptBlockNumber ?? secondPage.scriptBlockNumber ?? null,
        excluded: false,
        stitchedSourceNames: stitched.stitchedSourceNames,
      };

      setActiveProjectIsDemo(false);
      setPages((prev) => {
        const minIdx = Math.min(firstIndex, secondIndex);
        const maxIdx = Math.max(firstIndex, secondIndex);
        const next: MangaPageItem[] = [];
        for (let i = 0; i < prev.length; i++) {
          if (i === minIdx) {
            next.push(mergedPage);
          } else if (i === maxIdx) {
            continue;
          } else {
            next.push(prev[i]);
          }
        }
        return next;
      });
    },
    []
  );

  const handleApplyScript = (raw: string) => {
    setScriptRaw(raw);
    const parsed = parseSubtitleScript(raw);
    const targetDur = audioInfo?.durationSec || Math.max(8, parsed.length * 8);
    setCues(buildInitialCuesFromScript(parsed, targetDur));
  };

  const handleResetProportional = () => {
    const parsed = parseSubtitleScript(scriptRaw);
    const targetDur = audioInfo?.durationSec || Math.max(8, parsed.length * 8);
    setCues(buildInitialCuesFromScript(parsed, targetDur));
  };

  const handleUploadAudio = async (file: File) => {
    const projId = snapshotRef.current.id;
    const blobKey = `blob_${projId}_audio_${Date.now()}`;
    inMemoryMediaRef.current.set(blobKey, file);
    await saveMediaBlob(blobKey, file);

    const url = URL.createObjectURL(file);
    objectUrlsRef.current.push(url);
    const buf = await file.arrayBuffer();
    const decoded = await decodeAudioPeaksFromBuffer(buf);

    setActiveProjectIsDemo(false);
    setAudioFileBlob(file);
    setAudioInfo({
      name: file.name,
      url,
      blobKey,
      mimeType: file.type || 'audio/wav',
      durationSec: decoded.durationSec,
      sampleRate: decoded.sampleRate,
      peaks: decoded.peaks,
      isDemo: false,
    });

    const parsed = parseSubtitleScript(scriptRaw);
    if (parsed.length > 0) {
      setCues(buildInitialCuesFromScript(parsed, decoded.durationSec));
    }
  };

  const handleUploadBgm = async (file: File) => {
    const projId = snapshotRef.current.id;
    const blobKey = `blob_${projId}_bgm_${Date.now()}`;
    inMemoryMediaRef.current.set(blobKey, file);
    await saveMediaBlob(blobKey, file);

    const url = URL.createObjectURL(file);
    objectUrlsRef.current.push(url);
    const buf = await file.arrayBuffer();
    const decoded = await decodeAudioPeaksFromBuffer(buf);

    setBgmFileBlob(file);
    setBgmInfo({
      name: file.name,
      url,
      blobKey,
      mimeType: file.type || 'audio/mpeg',
      durationSec: decoded.durationSec,
      volume: 0.35,
      autoDuck: true,
    });
  };

  const handleUpdateBgm = (patch: Partial<BgmTrackInfo>) => {
    setBgmInfo((prev) => (prev ? { ...prev, ...patch } : prev));
  };

  const handleRemoveBgm = () => {
    setBgmInfo(null);
    setBgmFileBlob(null);
  };

  const handleUpdatePageBlurs = (pageId: string, blurs: BlurRegion[]) => {
    setPages((prev) => prev.map((p) => (p.id === pageId ? { ...p, blurs } : p)));
  };

  const handleChangeSettings = (patch: Partial<SpreadSettings>) => {
    setSettings((prev) => ({ ...prev, ...patch }));
  };

  const handleExportProjectBackup = async () => {
    const snap = snapshotRef.current;
    const record = serializeProjectState({
      ...snap,
      uiState: uiStateRef.current,
    });
    const { blobs } = await collectProjectMediaBlobs(record, inMemoryMediaRef.current);
    const bundleBlob = await encodeProjectBackupBundle(record, blobs);
    const url = URL.createObjectURL(bundleBlob);
    const a = document.createElement('a');
    a.href = url;
    const slug = activeProjectName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'komacut-project';
    a.download = `${slug}.komacut`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const handleImportProjectBackupOrJson = async (file: File) => {
    if (await isProjectBackupBundle(file)) {
      await flushCurrentProject();
      const decoded = await decodeProjectBackupBundle(file);
      const restoredId = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const keyMap = new Map<string, string>();
      const restoredBlobs = new Map<string, Blob>();

      for (const entry of decoded.mediaEntries) {
        const suffix = entry.key
          .replace(/^blob_[^_]+_/, '')
          .replace(/[^a-zA-Z0-9_-]/g, '_')
          .slice(0, 64);
        const nextKey = `blob_${restoredId}_${suffix || 'asset'}`.slice(0, 120);
        keyMap.set(entry.key, nextKey);
        inMemoryMediaRef.current.set(nextKey, entry.blob);
        restoredBlobs.set(nextKey, entry.blob);
        await saveMediaBlob(nextKey, entry.blob);
      }

      const nextName = generateNextProjectName(
        projectsList.map((p) => p.name),
        decoded.project.name || 'Restored Project'
      );
      const restoredRecord: StoredProjectRecord = {
        ...decoded.project,
        id: restoredId,
        name: nextName,
        updatedAt: Date.now(),
        pages: decoded.project.pages.map((p) => ({
          ...p,
          blobKey: p.blobKey ? keyMap.get(p.blobKey) ?? p.blobKey : undefined,
        })),
        audio: decoded.project.audio
          ? {
              ...decoded.project.audio,
              blobKey: decoded.project.audio.blobKey
                ? keyMap.get(decoded.project.audio.blobKey) ?? decoded.project.audio.blobKey
                : undefined,
            }
          : null,
        bgm: decoded.project.bgm
          ? {
              ...decoded.project.bgm,
              blobKey: decoded.project.bgm.blobKey
                ? keyMap.get(decoded.project.bgm.blobKey) ?? decoded.project.bgm.blobKey
                : undefined,
            }
          : null,
      };

      const res = await saveProjectRecord(restoredRecord, { explicitBlobs: restoredBlobs });
      setServerReachable(res.serverOk);
      setStoredActiveProjectId(restoredRecord.id);
      lastRestoredScrollKeyRef.current = '';
      await applyProjectRecordToState(restoredRecord, null);
      const updated = await listAllProjectsMerged();
      setProjectsList(updated.projects);
      return;
    }

    // Legacy metadata-only .json import
    const text = await file.text();
    const data = JSON.parse(text);
    if (typeof data.filenameListRaw === 'string') setFilenameListRaw(data.filenameListRaw);
    if (typeof data.scriptRaw === 'string') setScriptRaw(data.scriptRaw);
    if (Array.isArray(data.cues)) setCues(data.cues);
    if (data.settings) setSettings((prev) => ({ ...prev, ...data.settings }));
    if (data.bgmSettings && bgmInfo) {
      setBgmInfo((prev) => (prev ? { ...prev, ...data.bgmSettings } : prev));
    }
    if (Array.isArray(data.pageMeta)) {
      setPages((prev) =>
        prev.map((page) => {
          const match = data.pageMeta.find(
            (m: { name?: string }) => m.name && m.name.toLowerCase() === page.name.toLowerCase()
          );
          if (!match) return page;
          return {
            ...page,
            spreadMode: match.spreadMode || page.spreadMode,
            cameraPreset: match.cameraPreset || page.cameraPreset,
            zoomFocus: match.zoomFocus || page.zoomFocus,
            blurs: Array.isArray(match.blurs) ? match.blurs : page.blurs,
          };
        })
      );
    }
  };

  const handleSyncAllToServer = async (): Promise<{ synced: number; failed: number }> => {
    await flushCurrentProject();
    const current = await listAllProjectsMerged();
    let synced = 0;
    let failed = 0;

    for (const meta of current.projects) {
      if (meta.storageSource !== 'local') continue;
      const localRec = await loadLocalProjectRecord(meta.id);
      if (!localRec) continue;
      const res = await syncProjectToServer(localRec, inMemoryMediaRef.current);
      if (res.ok) synced++;
      else failed++;
    }

    const after = await listAllProjectsMerged();
    setProjectsList(after.projects);
    setServerReachable(after.serverReachable);
    return { synced, failed };
  };

  // Project Management Handlers
  const handleSelectProject = async (id: string) => {
    if (id === activeProjectId) return;
    await flushCurrentProject();
    const record = await loadProjectRecord(id);
    if (!record) return;
    lastRestoredScrollKeyRef.current = '';
    await applyProjectRecordToState(record, null);
  };

  const handleCreateProject = async (
    rawName: string,
    template: 'blank' | 'duplicate' | 'demo'
  ) => {
    await flushCurrentProject();

    const existingNames = projectsList.map((p) => p.name);
    const baseFallback =
      template === 'duplicate'
        ? `${activeProjectName} Copy`
        : template === 'demo'
          ? 'Berserk Demo'
          : 'Manga Project';
    const nextName = rawName.trim()
      ? sanitizeProjectName(rawName, baseFallback)
      : generateNextProjectName(existingNames, baseFallback);

    const newId = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const now = Date.now();
    let newRecord: StoredProjectRecord;

    if (template === 'blank') {
      const blankUi: ProjectUiState = {
        ...createDefaultProjectUiState(''),
        activeTab: 'import',
      };
      newRecord = serializeProjectState({
        id: newId,
        name: nextName,
        createdAt: now,
        isDemo: false,
        filenameListRaw: '',
        scriptRaw: '',
        pages: [],
        cues: [],
        settings: DEFAULT_SPREAD_SETTINGS,
        audioInfo: null,
        bgmInfo: null,
        uiState: blankUi,
      });
    } else if (template === 'demo') {
      const demoPages = createDemoPages();
      const demoCues = createDemoAlignedCues();
      const demoAudio = await decodeDemoAudioMetadata();
      newRecord = serializeProjectState({
        id: newId,
        name: nextName,
        createdAt: now,
        isDemo: true,
        filenameListRaw: DEMO_FILENAME_LIST,
        scriptRaw: DEMO_SCRIPT_TEXT,
        pages: demoPages,
        cues: demoCues,
        settings: DEFAULT_SPREAD_SETTINGS,
        audioInfo: demoAudio,
        bgmInfo: null,
        uiState: createDefaultProjectUiState(demoPages[0]?.id ?? ''),
      });
    } else {
      // Duplicate current project with independent cloned media blobs
      const snap = snapshotRef.current;
      const clonedPages: MangaPageItem[] = [];
      for (const page of snap.pages) {
        let nextBlobKey = page.blobKey;
        if (page.blobKey) {
          const blob =
            inMemoryMediaRef.current.get(page.blobKey) ??
            (await loadMediaBlob(page.blobKey));
          if (blob) {
            nextBlobKey = `blob_${newId}_${page.id}`;
            inMemoryMediaRef.current.set(nextBlobKey, blob);
            await saveMediaBlob(nextBlobKey, blob);
          }
        }
        clonedPages.push({
          ...page,
          blobKey: nextBlobKey,
          blurs: page.blurs.map((b) => ({ ...b })),
        });
      }

      let clonedAudio = snap.audioInfo ? { ...snap.audioInfo } : null;
      if (clonedAudio?.blobKey) {
        const audioBlob =
          inMemoryMediaRef.current.get(clonedAudio.blobKey) ??
          (await loadMediaBlob(clonedAudio.blobKey));
        if (audioBlob) {
          const nextAudioKey = `blob_${newId}_audio_${now}`;
          inMemoryMediaRef.current.set(nextAudioKey, audioBlob);
          await saveMediaBlob(nextAudioKey, audioBlob);
          clonedAudio = { ...clonedAudio, blobKey: nextAudioKey };
        }
      }

      let clonedBgm = snap.bgmInfo ? { ...snap.bgmInfo } : null;
      if (clonedBgm?.blobKey) {
        const bgmBlob =
          inMemoryMediaRef.current.get(clonedBgm.blobKey) ??
          (await loadMediaBlob(clonedBgm.blobKey));
        if (bgmBlob) {
          const nextBgmKey = `blob_${newId}_bgm_${now}`;
          inMemoryMediaRef.current.set(nextBgmKey, bgmBlob);
          await saveMediaBlob(nextBgmKey, bgmBlob);
          clonedBgm = { ...clonedBgm, blobKey: nextBgmKey };
        }
      }

      newRecord = serializeProjectState({
        id: newId,
        name: nextName,
        createdAt: now,
        isDemo: snap.isDemo,
        filenameListRaw: snap.filenameListRaw,
        scriptRaw: snap.scriptRaw,
        pages: clonedPages,
        cues: snap.cues.map((c) => ({ ...c })),
        settings: { ...snap.settings },
        audioInfo: clonedAudio,
        bgmInfo: clonedBgm,
        uiState: mergeUiStatePatch(uiStateRef.current, {}),
      });
    }

      const res = await persistSnapshotWithStatus(newRecord);
      setServerReachable(res.serverOk);
      setStoredActiveProjectId(newId);
      lastRestoredScrollKeyRef.current = '';
      await applyProjectRecordToState(newRecord, null);
      const updated = await listAllProjectsMerged();
      setProjectsList(updated.projects);
    };

  const handleRenameActive = async (newName: string) => {
    const cleaned = sanitizeProjectName(newName, activeProjectName);
    setActiveProjectName(cleaned);
    snapshotRef.current = { ...snapshotRef.current, name: cleaned };
    const record = serializeProjectState({
      ...snapshotRef.current,
      name: cleaned,
      uiState: uiStateRef.current,
    });
    await persistSnapshotWithStatus(record);
    const updated = await listAllProjectsMerged();
    setProjectsList(updated.projects);
  };

  const handleDeleteProject = async (id: string) => {
    if (projectsList.length <= 1) return;
    await deleteProjectRecord(id);
    const updated = await listAllProjectsMerged();
    const updatedList = updated.projects;
    setProjectsList(updatedList);
    setServerReachable(updated.serverReachable);

    if (id === activeProjectId && updatedList.length > 0) {
      const nextProj = await loadProjectRecord(updatedList[0].id);
      if (nextProj) {
        lastRestoredScrollKeyRef.current = '';
        await applyProjectRecordToState(nextProj, null);
      }
    }
  };

  const handleMergeProjects = async (
    orderedProjectIds: string[],
    mergedName: string,
    gapSec: number,
    onProgress: (label: string) => void
  ) => {
    if (orderedProjectIds.length < 2) {
      throw new Error('Select at least 2 episodes to combine.');
    }

    onProgress('Saving current project...');
    await flushCurrentProject();

    const sources: MergeSourceInput[] = [];
    for (let i = 0; i < orderedProjectIds.length; i++) {
      const pid = orderedProjectIds[i];
      onProgress(`Loading episode ${i + 1} of ${orderedProjectIds.length}...`);
      const rec = await loadProjectRecord(pid);
      if (!rec) {
        throw new Error(`Could not load episode "${pid}".`);
      }
      const { blobs } = await collectProjectMediaBlobs(rec, inMemoryMediaRef.current);
      sources.push({ record: rec, mediaBlobs: blobs });
    }

    const newId = `proj-merged-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    onProgress('Combining pages, cues, and blurs...');
    const prelim = mergeProjectRecords(sources, {
      newProjectId: newId,
      mergedName,
      gapSec,
    });

    const mergedVoice = await concatEpisodeVoiceOvers(
      prelim.episodePlacements,
      prelim.totalDurationSec,
      mergedName,
      onProgress
    );

    const finalResult = mergedVoice
      ? mergeProjectRecords(sources, {
          newProjectId: newId,
          mergedName,
          gapSec,
          mergedAudio: mergedVoice.audioRecord,
          mergedAudioBlob: mergedVoice.audioBlob,
          now: prelim.record.createdAt,
        })
      : prelim;

    onProgress(`Saving ${finalResult.mediaBlobs.size} media assets...`);
    for (const [key, blob] of finalResult.mediaBlobs.entries()) {
      inMemoryMediaRef.current.set(key, blob);
      await saveMediaBlob(key, blob);
    }

    onProgress('Syncing merged compilation to server...');
    const res = await persistSnapshotWithStatus(finalResult.record);
    setServerReachable(res.serverOk);
    setStoredActiveProjectId(newId);
    lastRestoredScrollKeyRef.current = '';
    await applyProjectRecordToState(finalResult.record, 'preview');
    const updated = await listAllProjectsMerged();
    setProjectsList(updated.projects);
  };

  return (
    <div className="min-h-screen bg-[#09090b] text-zinc-100 flex flex-col">
      <TopBar
        activeTab={activeTab}
        onTabChange={handleTabChange}
        onOpenRender={() => setIsRenderOpen(true)}
        canRender={pages.length > 0}
        projectName={activeProjectName}
        saveStatus={saveStatus}
        renderIndicator={renderIndicator}
        onOpenProjects={() => setIsProjectsOpen(true)}
      />

      <main key={`${activeProjectId}:${panelSessionKey}`} className="flex-1">
        <div className={activeTab === 'import' ? '' : 'hidden'}>
          <ImportPanel
            isActive={activeTab === 'import'}
            pages={pages}
            cues={cues}
            filenameListRaw={filenameListRaw}
            scriptRaw={scriptRaw}
            audioInfo={audioInfo}
            bgmInfo={bgmInfo}
            initialPagesExpanded={Boolean(uiState.importPagesExpanded)}
            initialInspectedPageIndex={uiState.importInspectedPageIndex ?? null}
            initialListScrollTop={uiState.importListScrollTop ?? 0}
            onUiStateChange={patchUiState}
            onChangeFilenameListRaw={setFilenameListRaw}
            onChangeScriptRaw={setScriptRaw}
            onUploadImages={handleUploadImages}
            onStitchPages={handleStitchPages}
            onReorderPages={setPages}
            onApplyScript={handleApplyScript}
            onUploadAudio={handleUploadAudio}
            onUploadBgm={handleUploadBgm}
            onUpdateBgm={handleUpdateBgm}
            onRemoveBgm={handleRemoveBgm}
            onLoadDemo={handleLoadDemoIntoCurrent}
            onExportProjectJson={() => void handleExportProjectBackup()}
            onImportProjectJson={handleImportProjectBackupOrJson}
          />
        </div>

        <div className={activeTab === 'blur' ? '' : 'hidden'}>
          <BlurEditorPanel
            isActive={activeTab === 'blur'}
            pages={pages}
            onUpdatePageBlurs={handleUpdatePageBlurs}
            initialSelectedPageId={uiState.blurSelectedPageId}
            initialViewMode={uiState.blurViewMode}
            onUiStateChange={patchUiState}
          />
        </div>

        <div className={activeTab === 'sync' ? '' : 'hidden'}>
          <VoiceSyncPanel
            isActive={activeTab === 'sync'}
            pages={pages}
            settings={settings}
            imageCache={imageCacheRef.current}
            imagesVersion={imagesVersion}
            audioInfo={audioInfo}
            audioFileBlob={audioFileBlob}
            cues={cues}
            windows={windows}
            totalDuration={totalDuration}
            onChangeCues={setCues}
            onResetProportional={handleResetProportional}
            onJumpToPreview={(t) => {
              setPreviewSeekRequest((prev) => ({
                time: t,
                nonce: (prev?.nonce ?? 0) + 1,
              }));
              handleTabChange('preview');
            }}
            initialTimeSec={uiState.syncTimeSec}
            initialZoomLevel={uiState.syncZoomLevel}
            initialViewStartSec={uiState.syncViewStartSec}
            onUiStateChange={patchUiState}
          />
        </div>

        <div className={activeTab === 'preview' ? '' : 'hidden'}>
          <PreviewStagePanel
            isActive={activeTab === 'preview'}
            pages={pages}
            windows={windows}
            cues={cues}
            totalDuration={totalDuration}
            settings={settings}
            audioInfo={audioInfo}
            bgmInfo={bgmInfo}
            imageCache={imageCacheRef.current}
            imagesVersion={imagesVersion}
            onChangeSettings={handleChangeSettings}
            initialTimeSec={uiState.previewTimeSec}
            initialSpeed={uiState.previewSpeed}
            seekRequest={previewSeekRequest}
            onUiStateChange={patchUiState}
          />
        </div>
      </main>

      <RenderModal
        isOpen={isRenderOpen}
        onClose={() => setIsRenderOpen(false)}
        projectId={activeProjectId}
        projectName={activeProjectName}
        projects={projectsList}
        pages={pages}
        windows={windows}
        cues={cues}
        scriptRaw={scriptRaw}
        episodeMarkers={activeEpisodeMarkers}
        totalDuration={totalDuration}
        settings={settings}
        audioInfo={audioInfo}
        audioFileBlob={audioFileBlob}
        bgmInfo={bgmInfo}
        bgmFileBlob={bgmFileBlob}
        imageCache={imageCacheRef.current}
        onChangeSettings={handleChangeSettings}
        onApplyScript={handleApplyScript}
        onRenderStatusChange={setRenderIndicator}
        onApplyAgentFixes={({ pages: nextPages, cues: nextCues, settings: nextSettings }) => {
          setPages(nextPages);
          setCues(nextCues);
          setSettings(nextSettings);
        }}
      />

      <ProjectManagerModal
        isOpen={isProjectsOpen}
        onClose={() => setIsProjectsOpen(false)}
        projects={projectsList}
        activeProjectId={activeProjectId}
        activeProjectName={activeProjectName}
        saveStateLabel={saveStatus}
        saveErrorMsg={saveErrorMsg}
        serverReachable={serverReachable}
        onSaveNow={flushCurrentProject}
        onSyncAllToServer={handleSyncAllToServer}
        onExportBackup={handleExportProjectBackup}
        onImportBackup={handleImportProjectBackupOrJson}
        onRenameActive={handleRenameActive}
        onSelectProject={handleSelectProject}
        onCreateProject={handleCreateProject}
        onDeleteProject={handleDeleteProject}
        onMergeProjects={handleMergeProjects}
      />
    </div>
  );
}
