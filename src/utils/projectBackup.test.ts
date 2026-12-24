import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectProjectMediaKeys,
  createDefaultProjectUiState,
  mergeProjectMetaLists,
  sanitizeMediaMimeType,
  type StoredProjectRecord,
} from './projectHelpers';
import {
  decodeProjectBackupBundle,
  encodeProjectBackupBundle,
  isProjectBackupBundle,
} from './projectBackup';

test('mergeProjectMetaLists deduplicates by ID, prefers newer timestamp, and labels storage sources', () => {
  const local = [
    {
      id: 'p1',
      name: 'Local Older',
      createdAt: 100,
      updatedAt: 200,
      pageCount: 2,
      cueCount: 4,
      isDemo: false,
      mediaCount: 2,
    },
    {
      id: 'p2',
      name: 'Only Local',
      createdAt: 100,
      updatedAt: 350,
      pageCount: 5,
      cueCount: 10,
      isDemo: false,
    },
  ];
  const server = [
    {
      id: 'p1',
      name: 'Server Newer',
      createdAt: 100,
      updatedAt: 500,
      pageCount: 3,
      cueCount: 6,
      isDemo: false,
      mediaCount: 4,
    },
    {
      id: 'p3',
      name: 'Only Server',
      createdAt: 100,
      updatedAt: 400,
      pageCount: 8,
      cueCount: 12,
      isDemo: false,
    },
  ];

  const merged = mergeProjectMetaLists(local, server);
  assert.deepEqual(
    merged.map((m) => [m.id, m.name, m.storageSource]),
    [
      ['p1', 'Server Newer', 'both'],
      ['p3', 'Only Server', 'server'],
      ['p2', 'Only Local', 'local'],
    ]
  );
  assert.equal(merged[0].mediaCount, 4);
});

test('collectProjectMediaKeys and sanitizeMediaMimeType handle valid and unsafe values', () => {
  const rec: StoredProjectRecord = {
    id: 'proj-1',
    name: 'Test',
    createdAt: 1,
    updatedAt: 2,
    isDemo: false,
    filenameListRaw: '',
    scriptRaw: '',
    pages: [
      {
        id: 'pg1',
        name: '01.jpg',
        url: '',
        blobKey: 'blob_proj-1_pg1',
        width: 800,
        height: 1200,
        spreadMode: 'auto',
        blurs: [],
      },
      {
        id: 'pg2',
        name: '02.jpg',
        url: '/assets/demo.jpg',
        width: 800,
        height: 1200,
        spreadMode: 'auto',
        blurs: [],
      },
    ],
    cues: [],
    settings: {
      staggerDelay: 2,
      transDuration: 0.8,
      fallbackPageDuration: 8,
      autoWideSpreads: true,
      showSubtitles: true,
      subtitleFontSize: 34,
      showColumnBadges: false,
    },
    audio: {
      name: 'vo.wav',
      url: '',
      blobKey: 'blob_proj-1_audio_1',
      mimeType: 'audio/wav',
      durationSec: 12,
      sampleRate: 48000,
      peaks: [0.1, 0.2],
    },
    bgm: null,
    uiState: createDefaultProjectUiState('pg1'),
  };

  assert.deepEqual(collectProjectMediaKeys(rec), [
    'blob_proj-1_pg1',
    'blob_proj-1_audio_1',
  ]);
  assert.equal(sanitizeMediaMimeType('image/jpg; charset=utf-8'), 'image/jpeg');
  assert.equal(sanitizeMediaMimeType('audio/mp3'), 'audio/mpeg');
  assert.equal(sanitizeMediaMimeType('text/html'), 'application/octet-stream');
  assert.equal(sanitizeMediaMimeType('application/javascript'), 'application/octet-stream');
});

test('.komacut portable backup encodes and decodes project metadata and binary media intact', async () => {
  const project: StoredProjectRecord = {
    id: 'proj-backup',
    name: 'Berserk Backup Test',
    createdAt: 1000,
    updatedAt: 2000,
    isDemo: false,
    filenameListRaw: 'p01.png',
    scriptRaw: '[Page 01]\nTest line',
    pages: [
      {
        id: 'pg1',
        name: 'p01.png',
        url: '',
        blobKey: 'blob_proj-backup_pg1',
        width: 900,
        height: 1300,
        spreadMode: 'auto',
        blurs: [{ id: 'b1', shape: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.2, style: 'gaussian', intensity: 18 }],
      },
    ],
    cues: [
      { id: 'c1', pageNumber: 1, text: 'Test line', isRtl: false, startSec: 0, endSec: 3.5 },
    ],
    settings: {
      staggerDelay: 2,
      transDuration: 0.8,
      fallbackPageDuration: 8,
      autoWideSpreads: true,
      showSubtitles: true,
      subtitleFontSize: 34,
      showColumnBadges: false,
    },
    audio: {
      name: 'vo.wav',
      url: '',
      blobKey: 'blob_proj-backup_audio_1',
      mimeType: 'audio/wav',
      durationSec: 3.5,
      sampleRate: 48000,
      peaks: [0.2, 0.5],
    },
    bgm: null,
    uiState: createDefaultProjectUiState('pg1'),
  };

  const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
  const audioBytes = new Uint8Array([82, 73, 70, 70, 10, 20, 30, 40, 50]);
  const blobs = new Map<string, Blob>([
    ['blob_proj-backup_pg1', new Blob([imgBytes], { type: 'image/png' })],
    ['blob_proj-backup_audio_1', new Blob([audioBytes], { type: 'audio/wav' })],
  ]);

  const bundle = await encodeProjectBackupBundle(project, blobs);
  assert.equal(await isProjectBackupBundle(bundle), true);
  assert.equal(await isProjectBackupBundle(new Blob(['{"hello":"world"}'])), false);

  const decoded = await decodeProjectBackupBundle(bundle);
  assert.equal(decoded.project.name, 'Berserk Backup Test');
  assert.equal(decoded.project.pages[0].blurs.length, 1);
  assert.equal(decoded.mediaEntries.length, 2);

  const imgOut = new Uint8Array(await decoded.mediaEntries[0].blob.arrayBuffer());
  const audOut = new Uint8Array(await decoded.mediaEntries[1].blob.arrayBuffer());
  assert.deepEqual(imgOut, imgBytes);
  assert.deepEqual(audOut, audioBytes);
  assert.equal(decoded.mediaEntries[0].mimeType, 'image/png');
  assert.equal(decoded.mediaEntries[1].mimeType, 'audio/wav');

  // Truncated/corrupt file should throw clearly
  await assert.rejects(() => decodeProjectBackupBundle(bundle.slice(0, bundle.size - 3)));
});
