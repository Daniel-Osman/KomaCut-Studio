import type {
  MangaPageItem,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';

export type WorkspaceTab = 'import' | 'blur' | 'sync' | 'preview';

export interface ProjectUiState {
  activeTab: WorkspaceTab;
  scrollYByTab: Record<WorkspaceTab, number>;
  previewTimeSec: number;
  previewSpeed: number;
  syncTimeSec: number;
  syncZoomLevel: number;
  syncViewStartSec: number;
  blurSelectedPageId: string;
  blurViewMode: 'single' | 'grid';
  importPagesExpanded?: boolean;
  importInspectedPageIndex?: number | null;
  importListScrollTop?: number;
}

export interface SavedRenderRecord {
  id: string;
  projectId: string;
  projectName: string;
  createdAt: number;
  engineLabel: string;
  resolution: '1440p' | '1080p' | '720p';
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  clipRange: 'full' | '10s';
  sizeBytes: number;
  exportProfile?: 'youtube' | 'master';
  blobKey?: string;
  serverRenderId?: string;
  downloadUrl?: string;
  appliedFixLog?: string[];
  watchReport?: unknown;
}

export type ProjectSaveStatus = 'saved' | 'saving' | 'local-only' | 'error';
export type ProjectStorageSource = 'both' | 'server' | 'local';

export interface StoredProjectMeta {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  pageCount: number;
  cueCount: number;
  isDemo: boolean;
  storageSource?: ProjectStorageSource;
  mediaCount?: number;
}

export interface SerializedPageRecord {
  id: string;
  name: string;
  url: string;
  blobKey?: string;
  width: number;
  height: number;
  spreadMode: MangaPageItem['spreadMode'];
  cameraPreset?: MangaPageItem['cameraPreset'];
  zoomFocus?: MangaPageItem['zoomFocus'];
  blurs: MangaPageItem['blurs'];
  scriptBlockNumber?: number | null;
  excluded?: boolean;
  stitchedSourceNames?: string[];
}

export interface SerializedAudioRecord {
  name: string;
  url: string;
  blobKey?: string;
  mimeType: string;
  durationSec: number;
  sampleRate: number;
  peaks: number[];
  isDemo?: boolean;
}

export interface SerializedBgmRecord {
  name: string;
  url: string;
  blobKey?: string;
  mimeType: string;
  durationSec: number;
  volume: number;
  autoDuck: boolean;
}

export interface MergedEpisodeMarker {
  sourceProjectId: string;
  title: string;
  startSec: number;
  durationSec: number;
  pageCount: number;
  cueCount: number;
}

export interface StoredProjectRecord {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  isDemo: boolean;
  filenameListRaw: string;
  scriptRaw: string;
  pages: SerializedPageRecord[];
  cues: SubtitleCue[];
  settings: SpreadSettings;
  audio: SerializedAudioRecord | null;
  bgm: SerializedBgmRecord | null;
  uiState: ProjectUiState;
  /** Optional chapter markers preserved when multiple episodes are merged into one compilation */
  episodeMarkers?: MergedEpisodeMarker[];
}

export function createDefaultProjectUiState(firstPageId = ''): ProjectUiState {
  return {
    activeTab: 'preview',
    scrollYByTab: {
      import: 0,
      blur: 0,
      sync: 0,
      preview: 0,
    },
    previewTimeSec: 0,
    previewSpeed: 1,
    syncTimeSec: 0,
    syncZoomLevel: 1,
    syncViewStartSec: 0,
    blurSelectedPageId: firstPageId,
    blurViewMode: 'single',
    importPagesExpanded: false,
    importInspectedPageIndex: null,
    importListScrollTop: 0,
  };
}

export function sanitizeProjectName(raw: string, fallback = 'Untitled Project'): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return fallback;
  return cleaned.slice(0, 64);
}

export function generateNextProjectName(
  existingNames: string[],
  base = 'Manga Project'
): string {
  const lowerSet = new Set(existingNames.map((n) => n.trim().toLowerCase()));
  if (!lowerSet.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} ${i}`;
    if (!lowerSet.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return `${base} ${Date.now()}`;
}

export function mergeUiStatePatch(
  prev: ProjectUiState,
  patch: Partial<ProjectUiState>
): ProjectUiState {
  return {
    ...prev,
    ...patch,
    scrollYByTab: {
      ...prev.scrollYByTab,
      ...(patch.scrollYByTab || {}),
    },
  };
}

export function toProjectMeta(
  record: StoredProjectRecord,
  storageSource?: ProjectStorageSource
): StoredProjectMeta {
  return {
    id: record.id,
    name: record.name,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    pageCount: record.pages.length,
    cueCount: record.cues.length,
    isDemo: record.isDemo,
    storageSource,
    mediaCount: collectProjectMediaKeys(record).length,
  };
}

export function sortProjectsByUpdated<T extends { updatedAt: number }>(items: T[]): T[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Merges browser-local and server-persisted project lists by project ID.
 * Keeps the newest metadata per project while tagging where each project lives.
 */
export function mergeProjectMetaLists(
  localList: StoredProjectMeta[],
  serverList: StoredProjectMeta[]
): StoredProjectMeta[] {
  const localMap = new Map<string, StoredProjectMeta>();
  for (const item of localList) localMap.set(item.id, item);

  const serverMap = new Map<string, StoredProjectMeta>();
  for (const item of serverList) serverMap.set(item.id, item);

  const allIds = new Set<string>([...localMap.keys(), ...serverMap.keys()]);
  const merged: StoredProjectMeta[] = [];

  for (const id of allIds) {
    const localItem = localMap.get(id);
    const serverItem = serverMap.get(id);
    if (localItem && serverItem) {
      const winner = localItem.updatedAt > serverItem.updatedAt ? localItem : serverItem;
      merged.push({
        ...winner,
        storageSource: 'both',
        mediaCount: Math.max(localItem.mediaCount ?? 0, serverItem.mediaCount ?? 0),
      });
    } else if (serverItem) {
      merged.push({ ...serverItem, storageSource: 'server' });
    } else if (localItem) {
      merged.push({ ...localItem, storageSource: 'local' });
    }
  }

  return sortProjectsByUpdated(merged);
}

/**
 * Collects all unique media blob keys referenced by a serialized project record.
 */
export function collectProjectMediaKeys(record: StoredProjectRecord): string[] {
  const keys = new Set<string>();
  for (const page of record.pages) {
    if (page.blobKey && page.blobKey.trim()) keys.add(page.blobKey.trim());
  }
  if (record.audio?.blobKey && record.audio.blobKey.trim()) {
    keys.add(record.audio.blobKey.trim());
  }
  if (record.bgm?.blobKey && record.bgm.blobKey.trim()) {
    keys.add(record.bgm.blobKey.trim());
  }
  return Array.from(keys);
}

/**
 * Restricts stored/served media MIME types to safe image/audio formats.
 */
export function sanitizeMediaMimeType(raw?: string | null): string {
  const cleaned = (raw || '').split(';')[0].trim().toLowerCase();
  if (/^image\/(jpeg|jpg|png|webp|gif|avif|bmp)$/.test(cleaned)) {
    return cleaned === 'image/jpg' ? 'image/jpeg' : cleaned;
  }
  if (/^audio\/(wav|x-wav|wave|mpeg|mp3|mp4|m4a|x-m4a|ogg|webm|flac|aac)$/.test(cleaned)) {
    return cleaned === 'audio/mp3' ? 'audio/mpeg' : cleaned;
  }
  return 'application/octet-stream';
}

