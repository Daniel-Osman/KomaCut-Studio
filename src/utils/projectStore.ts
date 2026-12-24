import type {
  AudioTrackInfo,
  BgmTrackInfo,
  MangaPageItem,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';
import {
  collectProjectMediaKeys,
  createDefaultProjectUiState,
  mergeProjectMetaLists,
  mergeUiStatePatch,
  sanitizeMediaMimeType,
  sortProjectsByUpdated,
  toProjectMeta,
  type MergedEpisodeMarker,
  type ProjectUiState,
  type SavedRenderRecord,
  type StoredProjectMeta,
  type StoredProjectRecord,
} from './projectHelpers';

const DB_NAME = 'komacut-studio-v1';
const DB_VERSION = 2;
const STORE_PROJECTS = 'projects';
const STORE_BLOBS = 'blobs';
const STORE_RENDERS = 'renders';

const ACTIVE_PROJECT_KEY = 'komacut_active_project_id';
const QUICK_UI_PREFIX = 'komacut_quick_ui_';
const CHUNKED_MEDIA_THRESHOLD_BYTES = 16 * 1024 * 1024;
const MEDIA_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openProjectDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_RENDERS)) {
          db.createObjectStore(STORE_RENDERS, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function getStoredActiveProjectId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_PROJECT_KEY);
  } catch {
    return null;
  }
}

export function setStoredActiveProjectId(id: string): void {
  try {
    window.localStorage.setItem(ACTIVE_PROJECT_KEY, id);
  } catch {
    // ignore quota/private mode errors
  }
}

export function saveQuickUiState(projectId: string, uiState: ProjectUiState): void {
  try {
    window.localStorage.setItem(
      `${QUICK_UI_PREFIX}${projectId}`,
      JSON.stringify({ updatedAt: Date.now(), uiState })
    );
  } catch {
    // ignore storage limits
  }
}

export function loadQuickUiState(projectId: string): {
  updatedAt: number;
  uiState: ProjectUiState;
} | null {
  try {
    const raw = window.localStorage.getItem(`${QUICK_UI_PREFIX}${projectId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { updatedAt?: number; uiState?: ProjectUiState };
    if (!parsed || !parsed.uiState) return null;
    return {
      updatedAt: parsed.updatedAt || 0,
      uiState: parsed.uiState,
    };
  } catch {
    return null;
  }
}

export async function saveMediaBlob(key: string, blob: Blob): Promise<boolean> {
  const db = await openProjectDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE_BLOBS, 'readwrite');
    await idbReq(tx.objectStore(STORE_BLOBS).put({ key, blob }));
    return true;
  } catch {
    return false;
  }
}

export async function loadMediaBlob(key: string): Promise<Blob | null> {
  const db = await openProjectDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_BLOBS, 'readonly');
    const row = (await idbReq(tx.objectStore(STORE_BLOBS).get(key))) as
      | { key: string; blob: Blob }
      | undefined;
    return row?.blob ?? null;
  } catch {
    return null;
  }
}

export async function hasMediaBlob(key: string): Promise<boolean> {
  const db = await openProjectDb();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE_BLOBS, 'readonly');
    const found = await idbReq(tx.objectStore(STORE_BLOBS).getKey(key));
    return found !== undefined;
  } catch {
    return false;
  }
}

export async function deleteMediaBlob(key: string): Promise<void> {
  const db = await openProjectDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_BLOBS, 'readwrite');
    await idbReq(tx.objectStore(STORE_BLOBS).delete(key));
  } catch {
    // ignore
  }
}

export async function listAllProjects(): Promise<StoredProjectMeta[]> {
  const db = await openProjectDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const all = (await idbReq(tx.objectStore(STORE_PROJECTS).getAll())) as StoredProjectRecord[];
    return sortProjectsByUpdated(all.map((rec) => toProjectMeta(rec, 'local')));
  } catch {
    return [];
  }
}

export async function listServerProjects(): Promise<{
  ok: boolean;
  projects: StoredProjectMeta[];
  error?: string;
}> {
  if (typeof fetch === 'undefined') {
    return { ok: false, projects: [], error: 'Fetch unavailable.' };
  }
  try {
    const resp = await fetch('/api/projects');
    if (!resp.ok) {
      const errBody = await resp.json().catch(() => ({}));
      return {
        ok: false,
        projects: [],
        error: typeof errBody.error === 'string' ? errBody.error : `Server returned ${resp.status}`,
      };
    }
    const data = (await resp.json()) as { projects?: StoredProjectMeta[] };
    const list = Array.isArray(data.projects) ? data.projects : [];
    return { ok: true, projects: sortProjectsByUpdated(list) };
  } catch (err) {
    return {
      ok: false,
      projects: [],
      error: err instanceof Error ? err.message : 'Unable to reach server storage.',
    };
  }
}

export async function listAllProjectsMerged(): Promise<{
  projects: StoredProjectMeta[];
  localList: StoredProjectMeta[];
  serverList: StoredProjectMeta[];
  serverReachable: boolean;
  serverError?: string;
}> {
  const [localList, serverRes] = await Promise.all([listAllProjects(), listServerProjects()]);
  const projects = mergeProjectMetaLists(localList, serverRes.projects);
  return {
    projects,
    localList,
    serverList: serverRes.projects,
    serverReachable: serverRes.ok,
    serverError: serverRes.error,
  };
}

export async function loadLocalProjectRecord(id: string): Promise<StoredProjectRecord | null> {
  const db = await openProjectDb();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const record = (await idbReq(tx.objectStore(STORE_PROJECTS).get(id))) as
      | StoredProjectRecord
      | undefined;
    if (!record) return null;

    const quick = loadQuickUiState(id);
    if (quick && quick.updatedAt >= record.updatedAt) {
      return {
        ...record,
        uiState: mergeUiStatePatch(
          record.uiState || createDefaultProjectUiState(record.pages[0]?.id ?? ''),
          quick.uiState
        ),
      };
    }
    return record;
  } catch {
    return null;
  }
}

export async function loadServerProjectRecord(
  id: string
): Promise<{ record: StoredProjectRecord | null; existingMediaKeys: string[] }> {
  if (typeof fetch === 'undefined') {
    return { record: null, existingMediaKeys: [] };
  }
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(id)}`);
    if (!resp.ok) return { record: null, existingMediaKeys: [] };
    const data = (await resp.json()) as {
      project?: StoredProjectRecord;
      existingMediaKeys?: string[];
    };
    if (!data.project) return { record: null, existingMediaKeys: [] };
    return {
      record: data.project,
      existingMediaKeys: Array.isArray(data.existingMediaKeys) ? data.existingMediaKeys : [],
    };
  } catch {
    return { record: null, existingMediaKeys: [] };
  }
}

export async function loadProjectRecord(id: string): Promise<StoredProjectRecord | null> {
  const [localRec, serverRes] = await Promise.all([
    loadLocalProjectRecord(id),
    loadServerProjectRecord(id),
  ]);
  const serverRec = serverRes.record;

  if (localRec && serverRec) {
    const winner = localRec.updatedAt >= serverRec.updatedAt ? localRec : serverRec;
    if (serverRec.updatedAt > localRec.updatedAt) {
      // Refresh local cache with newer server version
      void saveProjectRecordLocalOnly(serverRec);
    }
    return winner;
  }
  if (serverRec) {
    void saveProjectRecordLocalOnly(serverRec);
    return serverRec;
  }
  return localRec;
}

export async function saveProjectRecordLocalOnly(
  record: StoredProjectRecord
): Promise<{ ok: boolean; error?: string }> {
  saveQuickUiState(record.id, record.uiState);
  const db = await openProjectDb();
  if (!db) {
    return { ok: false, error: 'Browser IndexedDB storage is unavailable.' };
  }
  try {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    await idbReq(tx.objectStore(STORE_PROJECTS).put(record));
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Browser storage rejected project save.',
    };
  }
}

export async function uploadProjectMediaBlobToServer(
  projectId: string,
  mediaKey: string,
  blob: Blob
): Promise<{ ok: boolean; error?: string }> {
  const safeMime = sanitizeMediaMimeType(blob.type);
  try {
    if (blob.size <= CHUNKED_MEDIA_THRESHOLD_BYTES) {
      const resp = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaKey)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': safeMime },
          body: blob,
        }
      );
      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        return {
          ok: false,
          error:
            typeof errBody.error === 'string'
              ? errBody.error
              : `Media upload failed (${resp.status}).`,
        };
      }
      return { ok: true };
    }

    // Large audio/image (>16 MB) -> chunked 8 MB upload
    const startResp = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/media/upload/start`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaKey, mimeType: safeMime }),
      }
    );
    const startData = await startResp.json().catch(() => ({}));
    if (!startResp.ok || !startData.uploadId) {
      return {
        ok: false,
        error:
          typeof startData.error === 'string'
            ? startData.error
            : 'Could not start chunked media upload.',
      };
    }

    const uploadId = String(startData.uploadId);
    for (let offset = 0; offset < blob.size; offset += MEDIA_UPLOAD_CHUNK_BYTES) {
      const chunk = blob.slice(offset, Math.min(blob.size, offset + MEDIA_UPLOAD_CHUNK_BYTES));
      const chunkResp = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/media/upload/chunk?uploadId=${encodeURIComponent(uploadId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk,
        }
      );
      if (!chunkResp.ok) {
        const errData = await chunkResp.json().catch(() => ({}));
        return {
          ok: false,
          error:
            typeof errData.error === 'string' ? errData.error : 'Chunked media upload failed.',
        };
      }
    }

    const finishResp = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/media/upload/finish`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uploadId }),
      }
    );
    if (!finishResp.ok) {
      const errData = await finishResp.json().catch(() => ({}));
      return {
        ok: false,
        error:
          typeof errData.error === 'string'
            ? errData.error
            : 'Could not finalize chunked media upload.',
      };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error uploading project media.',
    };
  }
}

export async function fetchProjectMediaBlobFromServer(
  projectId: string,
  mediaKey: string
): Promise<Blob | null> {
  if (typeof fetch === 'undefined') return null;
  try {
    const resp = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaKey)}`
    );
    if (!resp.ok) return null;
    const blob = await resp.blob();
    return blob.size > 0 ? blob : null;
  } catch {
    return null;
  }
}

export interface ProjectSyncResult {
  localOk: boolean;
  serverOk: boolean;
  uploadedMediaCount: number;
  failedMediaKeys: string[];
  error?: string;
}

export async function syncProjectToServer(
  record: StoredProjectRecord,
  explicitBlobs?: Map<string, Blob>
): Promise<{
  ok: boolean;
  uploadedMediaCount: number;
  failedMediaKeys: string[];
  error?: string;
}> {
  if (typeof fetch === 'undefined') {
    return {
      ok: false,
      uploadedMediaCount: 0,
      failedMediaKeys: [],
      error: 'Fetch API unavailable.',
    };
  }

  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(record.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      return {
        ok: false,
        uploadedMediaCount: 0,
        failedMediaKeys: [],
        error:
          typeof data.error === 'string'
            ? data.error
            : `Server refused project save (${resp.status}).`,
      };
    }

    const missingKeys: string[] = Array.isArray(data.missingMediaKeys)
      ? data.missingMediaKeys
      : [];
    let uploadedMediaCount = 0;
    const failedMediaKeys: string[] = [];
    let lastErr: string | undefined;

    for (const key of missingKeys) {
      const blob = explicitBlobs?.get(key) ?? (await loadMediaBlob(key));
      if (!blob) {
        failedMediaKeys.push(key);
        continue;
      }
      const uploadRes = await uploadProjectMediaBlobToServer(record.id, key, blob);
      if (uploadRes.ok) {
        uploadedMediaCount++;
      } else {
        failedMediaKeys.push(key);
        lastErr = uploadRes.error;
      }
    }

    if (failedMediaKeys.length > 0) {
      return {
        ok: false,
        uploadedMediaCount,
        failedMediaKeys,
        error:
          lastErr ||
          `${failedMediaKeys.length} media file(s) could not be backed up to the server.`,
      };
    }

    return { ok: true, uploadedMediaCount, failedMediaKeys: [] };
  } catch (err) {
    return {
      ok: false,
      uploadedMediaCount: 0,
      failedMediaKeys: [],
      error: err instanceof Error ? err.message : 'Unable to reach server storage.',
    };
  }
}

export async function saveProjectRecord(
  record: StoredProjectRecord,
  options?: { syncServer?: boolean; explicitBlobs?: Map<string, Blob> }
): Promise<ProjectSyncResult> {
  const localRes = await saveProjectRecordLocalOnly(record);
  if (options?.syncServer === false) {
    return {
      localOk: localRes.ok,
      serverOk: false,
      uploadedMediaCount: 0,
      failedMediaKeys: [],
      error: localRes.error,
    };
  }

  const serverRes = await syncProjectToServer(record, options?.explicitBlobs);
  return {
    localOk: localRes.ok,
    serverOk: serverRes.ok,
    uploadedMediaCount: serverRes.uploadedMediaCount,
    failedMediaKeys: serverRes.failedMediaKeys,
    error: serverRes.error || localRes.error,
  };
}

export async function deleteProjectFromServer(projectId: string): Promise<boolean> {
  if (typeof fetch === 'undefined') return false;
  try {
    const resp = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: 'DELETE',
    });
    return resp.ok;
  } catch {
    return false;
  }
}

export async function saveRenderRecord(record: SavedRenderRecord): Promise<void> {
  const db = await openProjectDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_RENDERS, 'readwrite');
    await idbReq(tx.objectStore(STORE_RENDERS).put(record));
  } catch {
    // ignore
  }
}

export async function listRenderRecordsForProject(projectId: string): Promise<SavedRenderRecord[]> {
  const db = await openProjectDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORE_RENDERS, 'readonly');
    const all = (await idbReq(tx.objectStore(STORE_RENDERS).getAll())) as SavedRenderRecord[];
    return all
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function listAllRenderRecords(): Promise<SavedRenderRecord[]> {
  const db = await openProjectDb();
  if (!db) return [];
  try {
    const tx = db.transaction(STORE_RENDERS, 'readonly');
    const all = (await idbReq(tx.objectStore(STORE_RENDERS).getAll())) as SavedRenderRecord[];
    return all.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function deleteRenderRecord(id: string, blobKey?: string): Promise<void> {
  if (blobKey) {
    await deleteMediaBlob(blobKey);
  }
  const db = await openProjectDb();
  if (!db) return;
  try {
    const tx = db.transaction(STORE_RENDERS, 'readwrite');
    await idbReq(tx.objectStore(STORE_RENDERS).delete(id));
  } catch {
    // ignore
  }
}

export async function deleteProjectRecord(id: string): Promise<void> {
  try {
    window.localStorage.removeItem(`${QUICK_UI_PREFIX}${id}`);
  } catch {
    // ignore
  }
  const existing = await loadLocalProjectRecord(id);
  if (existing) {
    for (const p of existing.pages) {
      if (p.blobKey) await deleteMediaBlob(p.blobKey);
    }
    if (existing.audio?.blobKey) await deleteMediaBlob(existing.audio.blobKey);
    if (existing.bgm?.blobKey) await deleteMediaBlob(existing.bgm.blobKey);
  }
  const renders = await listRenderRecordsForProject(id);
  for (const r of renders) {
    await deleteRenderRecord(r.id, r.blobKey);
  }
  const db = await openProjectDb();
  if (db) {
    try {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      await idbReq(tx.objectStore(STORE_PROJECTS).delete(id));
    } catch {
      // ignore
    }
  }
  await deleteProjectFromServer(id);
}

/**
 * Loads every media blob referenced by a project record (trying local IndexedDB first,
 * then fetching from server storage) for exporting a complete `.komacut` backup bundle.
 */
export async function collectProjectMediaBlobs(
  record: StoredProjectRecord,
  inMemoryBlobs?: Map<string, Blob>
): Promise<{ blobs: Map<string, Blob>; missingKeys: string[] }> {
  const keys = collectProjectMediaKeys(record);
  const blobs = new Map<string, Blob>();
  const missingKeys: string[] = [];

  for (const key of keys) {
    let blob: Blob | null = inMemoryBlobs?.get(key) ?? (await loadMediaBlob(key));
    if (!blob) {
      blob = await fetchProjectMediaBlobFromServer(record.id, key);
    }
    if (blob && blob.size > 0) {
      blobs.set(key, blob);
    } else {
      missingKeys.push(key);
    }
  }

  return { blobs, missingKeys };
}

export function serializeProjectState(params: {
  id: string;
  name: string;
  createdAt: number;
  isDemo: boolean;
  filenameListRaw: string;
  scriptRaw: string;
  pages: MangaPageItem[];
  cues: SubtitleCue[];
  settings: SpreadSettings;
  audioInfo: AudioTrackInfo | null;
  bgmInfo: BgmTrackInfo | null;
  uiState: ProjectUiState;
  episodeMarkers?: MergedEpisodeMarker[];
}): StoredProjectRecord {
  return {
    id: params.id,
    name: params.name,
    createdAt: params.createdAt,
    updatedAt: Date.now(),
    isDemo: params.isDemo,
    filenameListRaw: params.filenameListRaw,
    scriptRaw: params.scriptRaw,
    pages: params.pages.map((p) => ({
      id: p.id,
      name: p.name,
      // Never persist temporary blob: URLs without a backing blobKey; demo data URLs or /assets/ URLs persist directly
      url: p.url.startsWith('blob:') ? '' : p.url,
      blobKey: p.blobKey,
      width: p.width,
      height: p.height,
      spreadMode: p.spreadMode,
      cameraPreset: p.cameraPreset,
      zoomFocus: p.zoomFocus,
      blurs: p.blurs,
      scriptBlockNumber: p.scriptBlockNumber ?? null,
      excluded: Boolean(p.excluded),
      stitchedSourceNames: p.stitchedSourceNames,
    })),
    cues: params.cues,
    settings: params.settings,
    audio: params.audioInfo
      ? {
          name: params.audioInfo.name,
          url: params.audioInfo.url.startsWith('blob:') ? '' : params.audioInfo.url,
          blobKey: params.audioInfo.blobKey,
          mimeType: params.audioInfo.mimeType,
          durationSec: params.audioInfo.durationSec,
          sampleRate: params.audioInfo.sampleRate,
          peaks: params.audioInfo.peaks,
          isDemo: params.audioInfo.isDemo,
        }
      : null,
    bgm: params.bgmInfo
      ? {
          name: params.bgmInfo.name,
          url: params.bgmInfo.url.startsWith('blob:') ? '' : params.bgmInfo.url,
          blobKey: params.bgmInfo.blobKey,
          mimeType: params.bgmInfo.mimeType,
          durationSec: params.bgmInfo.durationSec,
          volume: params.bgmInfo.volume,
          autoDuck: params.bgmInfo.autoDuck,
        }
      : null,
    uiState: params.uiState,
    ...(params.episodeMarkers && params.episodeMarkers.length > 0
      ? { episodeMarkers: params.episodeMarkers }
      : {}),
  };
}

async function resolveMediaBlobWithServerFallback(
  projectId: string,
  blobKey: string
): Promise<Blob | null> {
  const local = await loadMediaBlob(blobKey);
  if (local) return local;

  const remote = await fetchProjectMediaBlobFromServer(projectId, blobKey);
  if (remote) {
    // Cache locally for instant subsequent opens (best-effort)
    void saveMediaBlob(blobKey, remote);
    return remote;
  }
  return null;
}

function sanitizeRehydratedMediaUrl(raw: string, allowedDataPrefix: 'data:image/' | 'data:audio/'): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/')) return trimmed;
  if (trimmed.startsWith(allowedDataPrefix)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'blob:') {
      return trimmed;
    }
  } catch {
    return '';
  }
  return '';
}

export async function rehydrateProjectMedia(record: StoredProjectRecord): Promise<{
  pages: MangaPageItem[];
  audioInfo: AudioTrackInfo | null;
  audioFileBlob: Blob | null;
  bgmInfo: BgmTrackInfo | null;
  bgmFileBlob: Blob | null;
  createdObjectUrls: string[];
}> {
  const createdObjectUrls: string[] = [];

  const pages: MangaPageItem[] = [];
  for (const p of record.pages) {
    let url = sanitizeRehydratedMediaUrl(p.url, 'data:image/');
    if (p.blobKey) {
      const blob = await resolveMediaBlobWithServerFallback(record.id, p.blobKey);
      if (blob) {
        url = URL.createObjectURL(blob);
        createdObjectUrls.push(url);
      }
    }
    if (!url) continue;
    pages.push({
      id: p.id,
      name: p.name,
      url,
      blobKey: p.blobKey,
      width: p.width,
      height: p.height,
      spreadMode: p.spreadMode,
      cameraPreset: p.cameraPreset,
      zoomFocus: p.zoomFocus,
      blurs: p.blurs,
      scriptBlockNumber: p.scriptBlockNumber ?? null,
      excluded: Boolean(p.excluded),
      stitchedSourceNames: p.stitchedSourceNames,
    });
  }

  let audioInfo: AudioTrackInfo | null = null;
  let audioFileBlob: Blob | null = null;
  if (record.audio) {
    let audioUrl = sanitizeRehydratedMediaUrl(record.audio.url, 'data:audio/');
    if (record.audio.blobKey) {
      const blob = await resolveMediaBlobWithServerFallback(record.id, record.audio.blobKey);
      if (blob) {
        audioFileBlob = blob;
        audioUrl = URL.createObjectURL(blob);
        createdObjectUrls.push(audioUrl);
      }
    }
    if (audioUrl) {
      audioInfo = {
        ...record.audio,
        url: audioUrl,
      };
    }
  }

  let bgmInfo: BgmTrackInfo | null = null;
  let bgmFileBlob: Blob | null = null;
  if (record.bgm) {
    let bgmUrl = sanitizeRehydratedMediaUrl(record.bgm.url, 'data:audio/');
    if (record.bgm.blobKey) {
      const blob = await resolveMediaBlobWithServerFallback(record.id, record.bgm.blobKey);
      if (blob) {
        bgmFileBlob = blob;
        bgmUrl = URL.createObjectURL(blob);
        createdObjectUrls.push(bgmUrl);
      }
    }
    if (bgmUrl) {
      bgmInfo = {
        ...record.bgm,
        url: bgmUrl,
      };
    }
  }

  return {
    pages,
    audioInfo,
    audioFileBlob,
    bgmInfo,
    bgmFileBlob,
    createdObjectUrls,
  };
}
