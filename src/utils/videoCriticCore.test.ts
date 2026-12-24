import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyCritiquePatches,
  hasActionablePatches,
  shouldContinueRefining,
  type VideoWatchReport,
} from './videoCriticCore';
import { DEFAULT_SPREAD_SETTINGS } from './demoData';
import type { MangaPageItem, SubtitleCue } from '../types/manga';

function makeFixture() {
  const pages: MangaPageItem[] = [
    {
      id: 'p1',
      name: 'page-01.jpg',
      url: '/tmp/p1.jpg',
      width: 960,
      height: 1358,
      spreadMode: 'auto',
      cameraPreset: 'scroll',
      blurs: [],
    },
    {
      id: 'p2',
      name: 'page-02.jpg',
      url: '/tmp/p2.jpg',
      width: 1920,
      height: 1358,
      spreadMode: 'auto',
      cameraPreset: 'scroll',
      blurs: [
        {
          id: 'existing-1',
          x: 0.5,
          y: 0.3,
          w: 0.2,
          h: 0.2,
          style: 'gaussian',
          shape: 'ellipse',
          intensity: 18,
          feather: 10,
        },
      ],
    },
  ];

  const cues: SubtitleCue[] = [
    { id: 'cue-1', pageNumber: 1, text: 'Line one', isRtl: false, startSec: 0, endSec: 4 },
    { id: 'cue-2', pageNumber: 1, text: 'Line two', isRtl: false, startSec: 4, endSec: 9 },
    { id: 'cue-3', pageNumber: 2, text: 'Line three', isRtl: false, startSec: 9, endSec: 15 },
  ];

  return { pages, cues, settings: { ...DEFAULT_SPREAD_SETTINGS }, totalDurationSec: 16 };
}

test('applyCritiquePatches updates cues monotonically without overlap and clamps settings', () => {
  const fixture = makeFixture();
  const res = applyCritiquePatches(fixture, {
    settingsUpdates: {
      subtitleFontSize: 999, // clamped to 56
      staggerDelay: 1.5,
      transDuration: 0.65,
    },
    cueUpdates: [
      { id: 'cue-1', startSec: 0.2, endSec: 5.5 }, // pushes into cue-2
      { id: 'cue-2', startSec: 4.8, endSec: 10.2 },
    ],
  });

  assert.equal(res.settings.subtitleFontSize, 56);
  assert.equal(res.settings.staggerDelay, 1.5);
  assert.equal(res.settings.transDuration, 0.65);

  // Cue 2 start must be clamped >= cue-1.endSec (5.5)
  assert.equal(res.cues[0].endSec, 5.5);
  assert.ok(res.cues[1].startSec >= res.cues[0].endSec);
  assert.ok(res.cues[2].startSec >= res.cues[1].endSec);
  assert.ok(res.appliedChanges.length >= 4);
});

test('applyCritiquePatches adds page blurs, deduplicates overlaps, and applies camera presets', () => {
  const fixture = makeFixture();
  const res = applyCritiquePatches(fixture, {
    pageUpdates: [
      {
        pageNumber: 1,
        cameraPreset: 'climax-shake',
        zoomFocus: { x: 0.6, y: 0.4, scale: 1.35 },
        addBlurs: [{ x: 0.2, y: 0.2, w: 0.15, h: 0.15, style: 'mosaic', label: 'Gore fix' }],
      },
      {
        pageNumber: 2,
        spreadMode: 'wide',
        // Almost identical to existing-1 -> should be deduplicated
        addBlurs: [{ x: 0.51, y: 0.31, w: 0.19, h: 0.19, label: 'Dup' }],
      },
    ],
  });

  assert.equal(res.pages[0].cameraPreset, 'climax-shake');
  assert.equal(res.pages[0].zoomFocus?.scale, 1.35);
  assert.equal(res.pages[0].blurs.length, 1);
  assert.equal(res.pages[0].blurs[0].style, 'mosaic');

  assert.equal(res.pages[1].spreadMode, 'wide');
  assert.equal(res.pages[1].blurs.length, 1); // deduplicated
});

test('shouldContinueRefining stops when score meets target and no high severity issues remain', () => {
  const cleanReport: VideoWatchReport = {
    overallScore: 91,
    passed: true,
    summary: 'Clean audio sync and legible subtitles.',
    videoDurationSec: 16,
    issues: [{ timestampSec: 4, severity: 'low', category: 'pacing-scroll', description: 'Minor', fixAction: 'Optional' }],
    patches: { settingsUpdates: { transDuration: 0.8 } },
  };
  assert.equal(shouldContinueRefining(cleanReport, 85), false);

  const needsFixReport: VideoWatchReport = {
    ...cleanReport,
    overallScore: 72,
    passed: false,
    issues: [
      {
        timestampSec: 5.2,
        severity: 'high',
        category: 'subtitle-sync',
        description: 'Subtitle lags narration by 1.4s',
        fixAction: 'Shift cue-2 earlier',
      },
    ],
    patches: { cueUpdates: [{ id: 'cue-2', startSec: 3.8, endSec: 8.6 }] },
  };
  assert.equal(hasActionablePatches(needsFixReport.patches), true);
  assert.equal(shouldContinueRefining(needsFixReport, 85), true);
});
