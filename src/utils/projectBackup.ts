import { sanitizeMediaMimeType, type StoredProjectRecord } from './projectHelpers';

const BUNDLE_MAGIC = 'KMCT';
const BUNDLE_VERSION = 1;
const HEADER_SIZE = 12; // 4 bytes magic + 4 bytes version (u32 LE) + 4 bytes manifestLen (u32 LE)
const MAX_MANIFEST_BYTES = 50 * 1024 * 1024;

export interface BackupMediaEntry {
  key: string;
  mimeType: string;
  sizeBytes: number;
  offset: number;
}

export interface BackupManifest {
  format: 'komacut-backup';
  version: number;
  exportedAt: number;
  project: StoredProjectRecord;
  media: BackupMediaEntry[];
}

export interface DecodedProjectBackup {
  project: StoredProjectRecord;
  mediaEntries: Array<{ key: string; mimeType: string; blob: Blob }>;
}

/**
 * Encodes a complete project record plus all referenced binary media blobs into
 * a single portable `.komacut` archive without base64 expansion or extra dependencies.
 */
export async function encodeProjectBackupBundle(
  project: StoredProjectRecord,
  mediaBlobs: Map<string, Blob>
): Promise<Blob> {
  const mediaEntries: BackupMediaEntry[] = [];
  const blobParts: BlobPart[] = [];
  let runningOffset = 0;

  for (const [key, blob] of mediaBlobs.entries()) {
    if (!key || !blob || blob.size === 0) continue;
    const mimeType = sanitizeMediaMimeType(blob.type);
    mediaEntries.push({
      key,
      mimeType,
      sizeBytes: blob.size,
      offset: runningOffset,
    });
    blobParts.push(blob);
    runningOffset += blob.size;
  }

  const manifest: BackupManifest = {
    format: 'komacut-backup',
    version: BUNDLE_VERSION,
    exportedAt: Date.now(),
    project,
    media: mediaEntries,
  };

  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  const header = new Uint8Array(HEADER_SIZE);
  header[0] = BUNDLE_MAGIC.charCodeAt(0);
  header[1] = BUNDLE_MAGIC.charCodeAt(1);
  header[2] = BUNDLE_MAGIC.charCodeAt(2);
  header[3] = BUNDLE_MAGIC.charCodeAt(3);
  const view = new DataView(header.buffer);
  view.setUint32(4, BUNDLE_VERSION, true);
  view.setUint32(8, manifestBytes.byteLength, true);

  return new Blob([header, manifestBytes, ...blobParts], {
    type: 'application/octet-stream',
  });
}

/**
 * Returns true if the first 4 bytes of the file/blob match the `KMCT` portable backup header.
 */
export async function isProjectBackupBundle(file: Blob): Promise<boolean> {
  if (file.size < HEADER_SIZE) return false;
  const magicBytes = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const magic = String.fromCharCode(
    magicBytes[0],
    magicBytes[1],
    magicBytes[2],
    magicBytes[3]
  );
  return magic === BUNDLE_MAGIC;
}

/**
 * Decodes and validates a `.komacut` portable backup archive back into a project record
 * and its original binary media blobs (images, voice-over, BGM).
 */
export async function decodeProjectBackupBundle(file: Blob): Promise<DecodedProjectBackup> {
  if (file.size < HEADER_SIZE) {
    throw new Error('Backup file is incomplete or corrupted.');
  }

  const headerBuf = await file.slice(0, HEADER_SIZE).arrayBuffer();
  const headerBytes = new Uint8Array(headerBuf);
  const magic = String.fromCharCode(
    headerBytes[0],
    headerBytes[1],
    headerBytes[2],
    headerBytes[3]
  );
  if (magic !== BUNDLE_MAGIC) {
    throw new Error('File is not a valid KomaCut backup (.komacut).');
  }

  const view = new DataView(headerBuf);
  const version = view.getUint32(4, true);
  const manifestLen = view.getUint32(8, true);

  if (version !== BUNDLE_VERSION) {
    throw new Error(`Unsupported backup version (${version}).`);
  }
  if (manifestLen === 0 || manifestLen > MAX_MANIFEST_BYTES) {
    throw new Error('Backup manifest header is invalid.');
  }
  if (HEADER_SIZE + manifestLen > file.size) {
    throw new Error('Backup file is truncated.');
  }

  const manifestText = await file
    .slice(HEADER_SIZE, HEADER_SIZE + manifestLen)
    .text();

  let parsed: BackupManifest;
  try {
    parsed = JSON.parse(manifestText) as BackupManifest;
  } catch {
    throw new Error('Backup manifest JSON could not be read.');
  }

  if (
    !parsed ||
    parsed.format !== 'komacut-backup' ||
    !parsed.project ||
    typeof parsed.project.id !== 'string' ||
    !Array.isArray(parsed.project.pages) ||
    !Array.isArray(parsed.project.cues)
  ) {
    throw new Error('Backup manifest is missing required project fields.');
  }

  const payloadStart = HEADER_SIZE + manifestLen;
  const mediaEntries: Array<{ key: string; mimeType: string; blob: Blob }> = [];

  for (const entry of Array.isArray(parsed.media) ? parsed.media : []) {
    if (
      !entry ||
      typeof entry.key !== 'string' ||
      !Number.isFinite(entry.offset) ||
      !Number.isFinite(entry.sizeBytes) ||
      entry.offset < 0 ||
      entry.sizeBytes <= 0
    ) {
      continue;
    }
    const start = payloadStart + entry.offset;
    const end = start + entry.sizeBytes;
    if (end > file.size) {
      throw new Error(`Backup media asset "${entry.key}" is truncated.`);
    }
    const safeMime = sanitizeMediaMimeType(entry.mimeType);
    const slice = file.slice(start, end, safeMime);
    mediaEntries.push({
      key: entry.key,
      mimeType: safeMime,
      blob: slice,
    });
  }

  return {
    project: parsed.project,
    mediaEntries,
  };
}
