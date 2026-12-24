import assert from 'node:assert/strict';
import test from 'node:test';
import { hasUnappliedScriptChanges } from './parsers';
import {
  createDefaultProjectUiState,
  type StoredProjectRecord,
} from './projectHelpers';
import {
  mergeProjectRecords,
  suggestMergedProjectName,
} from './projectMerge';
import { buildYouTubePackage } from './youtubePackager';

function makeEpisode(overrides: Partial<StoredProjectRecord> & { id: string; name: string }): StoredProjectRecord {
  return {
    createdAt: 1000,
    updatedAt: 2000,
    isDemo: false,
    filenameListRaw: '',
    scriptRaw: '',
    pages: [],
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
    audio: null,
    bgm: null,
    uiState: createDefaultProjectUiState(),
    ...overrides,
  };
}

test('mergeProjectRecords merges 3 episodes with collision-free IDs, gaps, blurs, BGM, and synced script', () => {
  const ep1 = makeEpisode({
    id: 'ep-1',
    name: 'Berserk Ep 1',
    pages: [
      {
        id: 'pg1',
        name: 'ep1_p01.png',
        url: '',
        blobKey: 'blob_ep1_pg1',
        width: 900,
        height: 1300,
        spreadMode: 'auto',
        blurs: [{ id: 'b1', x: 0.1, y: 0.2, w: 0.3, h: 0.2, style: 'gaussian', intensity: 16 }],
      },
      {
        id: 'pg2',
        name: 'ep1_p02.png',
        url: '',
        blobKey: 'blob_ep1_pg2',
        width: 900,
        height: 1300,
        spreadMode: 'auto',
        blurs: [],
      },
    ],
    cues: [
      { id: 'c1', pageNumber: 1, text: 'First line of episode one', isRtl: false, startSec: 0, endSec: 5 },
      { id: 'c2', pageNumber: 2, text: 'Second line of episode one', isRtl: false, startSec: 5, endSec: 10 },
    ],
    audio: {
      name: 'ep1.wav',
      url: '',
      blobKey: 'blob_ep1_audio',
      mimeType: 'audio/wav',
      durationSec: 12,
      sampleRate: 44100,
      peaks: [0.5],
    },
  });

  const ep2 = makeEpisode({
    id: 'ep-2',
    name: 'Berserk Ep 2',
    pages: [
      {
        id: 'pg1',
        name: 'ep2_p01.png',
        url: '/assets/static_ep2.png',
        width: 1800,
        height: 1200,
        spreadMode: 'wide',
        blurs: [],
      },
    ],
    cues: [
      { id: 'c1', pageNumber: 1, text: 'Opening of episode two', isRtl: false, startSec: 0, endSec: 6 },
    ],
    bgm: {
      name: 'theme.mp3',
      url: '',
      blobKey: 'blob_ep2_bgm',
      mimeType: 'audio/mpeg',
      durationSec: 90,
      volume: 0.3,
      autoDuck: true,
    },
  });

  const ep3 = makeEpisode({
    id: 'ep-3',
    name: 'Berserk Ep 3',
    pages: [
      {
        id: 'pg99',
        name: 'ep3_p099.png',
        url: '',
        blobKey: 'blob_ep3_pg99',
        width: 900,
        height: 1300,
        spreadMode: 'auto',
        scriptBlockNumber: 99,
        blurs: [],
      },
    ],
    cues: [
      { id: 'c9', pageNumber: 99, text: 'Finale of episode three', isRtl: false, startSec: 0, endSec: 7 },
    ],
  });

  const ep1Blobs = new Map<string, Blob>([
    ['blob_ep1_pg1', new Blob(['img1'], { type: 'image/png' })],
    ['blob_ep1_pg2', new Blob(['img2'], { type: 'image/png' })],
    ['blob_ep1_audio', new Blob(['aud1'], { type: 'audio/wav' })],
  ]);
  const ep2Blobs = new Map<string, Blob>([
    ['blob_ep2_bgm', new Blob(['bgm2'], { type: 'audio/mpeg' })],
  ]);
  const ep3Blobs = new Map<string, Blob>([
    ['blob_ep3_pg99', new Blob(['img3'], { type: 'image/png' })],
  ]);

  const result = mergeProjectRecords(
    [
      { record: ep1, mediaBlobs: ep1Blobs },
      { record: ep2, mediaBlobs: ep2Blobs },
      { record: ep3, mediaBlobs: ep3Blobs },
    ],
    {
      newProjectId: 'merged-123',
      mergedName: 'Full Arc Compilation',
      gapSec: 1.5,
      now: 5000,
    }
  );

  // Pages are unique & explicitly bound to their remapped cue blocks (1, 2, 3, 4)
  assert.equal(result.record.pages.length, 4);
  assert.equal(new Set(result.record.pages.map((p) => p.id)).size, 4);
  assert.deepEqual(
    result.record.pages.map((p) => p.scriptBlockNumber),
    [1, 2, 3, 4]
  );

  // Blurs preserved with unique ID
  assert.equal(result.record.pages[0].blurs.length, 1);
  assert.equal(result.record.pages[0].blurs[0].intensity, 16);

  // Static URL on ep2 preserved, blob keys on ep1/ep3 cloned to merged-123
  assert.equal(result.record.pages[2].url, '/assets/static_ep2.png');
  assert.ok(result.record.pages[0].blobKey?.startsWith('blob_merged-123_'));
  assert.ok(result.record.pages[3].blobKey?.startsWith('blob_merged-123_'));
  assert.ok(result.record.bgm?.blobKey?.startsWith('blob_merged-123_'));
  assert.equal(result.mediaBlobs.size, 4); // 3 page images + 1 BGM

  // Timings shifted cleanly: ep1 dur=12, gap=1.5 -> ep2 starts at 13.5 (dur 6), gap=1.5 -> ep3 starts at 21 (dur 7)
  assert.deepEqual(
    result.record.cues.map((c) => [c.pageNumber, c.startSec, c.endSec]),
    [
      [1, 0, 5],
      [2, 5, 10],
      [3, 13.5, 19.5],
      [4, 21, 28],
    ]
  );
  assert.equal(result.totalDurationSec, 28);

  // Generated scriptRaw matches cues (no false unapplied script warning)
  assert.equal(hasUnappliedScriptChanges(result.record.scriptRaw, result.record.cues), false);

  // YouTube chapters use episode-level markers instead of per-page snippets
  const yt = buildYouTubePackage(
    result.record.pages,
    result.record.cues,
    undefined,
    result.episodeMarkers
  );
  assert.deepEqual(
    yt.chapters.map((c) => `${c.timecode} ${c.title}`),
    [
      '00:00 Berserk Ep 1',
      '00:13 Berserk Ep 2',
      '00:21 Berserk Ep 3',
    ]
  );
});

test('mergeProjectRecords prevents narrated episode cues from drifting onto earlier silent episode pages', () => {
  const silentEp = makeEpisode({
    id: 'silent-1',
    name: 'Intro Slides',
    pages: [
      { id: 's1', name: 'intro1.png', url: '/a.png', width: 900, height: 1200, spreadMode: 'auto', blurs: [] },
    ],
    cues: [],
  });
  const narratedEp = makeEpisode({
    id: 'narrated-2',
    name: 'Main Story',
    pages: [
      { id: 'n1', name: 'story1.png', url: '/b.png', width: 900, height: 1200, spreadMode: 'auto', blurs: [] },
    ],
    cues: [
      { id: 'c1', pageNumber: 1, text: 'Story starts here', isRtl: false, startSec: 0, endSec: 5 },
    ],
  });

  const merged = mergeProjectRecords(
    [{ record: silentEp }, { record: narratedEp }],
    { newProjectId: 'm-silent', gapSec: 1 }
  );

  assert.equal(merged.record.pages[0].scriptBlockNumber, null);
  assert.equal(merged.record.pages[1].scriptBlockNumber, 1);
  assert.equal(merged.record.cues[0].pageNumber, 1);
  assert.equal(merged.record.cues[0].startSec, 9); // 8s fallback + 1s gap
});

test('mergeProjectRecords rejects fewer than 2 projects and suggests clean compilation names', () => {
  const single = makeEpisode({ id: 'one', name: 'Ep 1' });
  assert.throws(() => mergeProjectRecords([{ record: single }], { newProjectId: 'x' }));
  assert.equal(suggestMergedProjectName(['Ep 1', 'Ep 2']), 'Ep 1 + Ep 2');
  assert.equal(
    suggestMergedProjectName(['Ep 1', 'Ep 2', 'Ep 3', 'Ep 4']),
    'Ep 1 + 3 More (Compilation)'
  );
});

test('mergeProjectRecords preserves nested episode markers when merging a compilation', () => {
  const comp1 = makeEpisode({
    id: 'comp-1',
    name: 'Vol 1',
    episodeMarkers: [
      { sourceProjectId: 'a', title: 'Ep 1', startSec: 0, durationSec: 10, pageCount: 2, cueCount: 2 },
      { sourceProjectId: 'b', title: 'Ep 2', startSec: 11, durationSec: 10, pageCount: 2, cueCount: 2 },
    ],
    cues: [{ id: 'c1', pageNumber: 1, text: 'a', isRtl: false, startSec: 0, endSec: 21 }],
  });
  const ep3 = makeEpisode({
    id: 'ep-3',
    name: 'Ep 3',
    cues: [{ id: 'c1', pageNumber: 1, text: 'b', isRtl: false, startSec: 0, endSec: 10 }],
  });

  const merged = mergeProjectRecords(
    [{ record: comp1 }, { record: ep3 }],
    { newProjectId: 'comp-2', gapSec: 2 }
  );
  assert.deepEqual(
    merged.episodeMarkers.map((m) => [m.title, m.startSec]),
    [
      ['Ep 1', 0],
      ['Ep 2', 11],
      ['Ep 3', 23],
    ]
  );
});
