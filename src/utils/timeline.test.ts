import test from 'node:test';
import assert from 'node:assert/strict';
import type { MangaPageItem, SpreadSettings } from '../types/manga';
import {
  buildInitialCuesFromScript,
  canvasXToTime,
  computeMotionBlurShutterSamples,
  computePageTransformAtTime,
  computePageWindows,
  computeTimelineZoomWindow,
  getActiveCueAtTime,
  removeCueAndCompact,
  rippleShiftCuesFromIndex,
  sanitizeAlignedCues,
  snapCueBoundary,
  snapCueStartAndRipple,
  timeToCanvasX,
  zoomTimelineAtAnchor,
} from './timeline';

const defaultSettings: SpreadSettings = {
  staggerDelay: 2.0,
  transDuration: 0.8,
  fallbackPageDuration: 8.0,
  autoWideSpreads: true,
  showSubtitles: true,
  subtitleFontSize: 34,
  showColumnBadges: true,
};

function makePage(idx: number, w = 960, h = 1358): MangaPageItem {
  return {
    id: `p-${idx}`,
    name: `page-${idx}.jpg`,
    url: `mock://${idx}`,
    width: w,
    height: h,
    spreadMode: 'auto',
    blurs: [],
  };
}

test('buildInitialCuesFromScript allocates time proportionally to line length', () => {
  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['سطر قصير جدا', 'هذا سطر طويل يحتوي على كلمات كثيرة جداً لوصف المشهد الدرامي'] },
    ],
    20
  );

  assert.equal(cues.length, 2);
  assert.equal(cues[0].startSec, 0);
  assert.equal(cues[1].endSec, 20);
  assert.ok(cues[1].endSec - cues[1].startSec > cues[0].endSec - cues[0].startSec);
});

test('computePageWindows assigns right/left slots for portrait pages and wide slot for landscape spreads', () => {
  const pages = [
    makePage(1, 960, 1358),
    makePage(2, 960, 1358),
    makePage(3, 1920, 1358), // wide spread!
    makePage(4, 960, 1358),
  ];

  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['Page 1 narration'] },
      { pageNumber: 2, isRtl: true, lines: ['Page 2 narration'] },
      { pageNumber: 3, isRtl: true, lines: ['Page 3 wide spread narration'] },
      { pageNumber: 4, isRtl: true, lines: ['Page 4 narration'] },
    ],
    32
  );

  const { windows, totalDuration } = computePageWindows(pages, cues, defaultSettings, 32);
  assert.equal(windows.length, 4);
  assert.equal(windows[0].slot, 'right');
  assert.equal(windows[1].slot, 'left');
  assert.equal(windows[2].slot, 'wide');
  assert.equal(windows[3].slot, 'right');
  assert.ok(totalDuration >= 32);
});

test('computePageTransformAtTime places right page in right column and scrolls vertically', () => {
  const pages = [makePage(1, 960, 1358), makePage(2, 960, 1358)];
  const { windows } = computePageWindows(pages, [], defaultSettings, 0);

  const winRight = windows[0];
  const midScrollTime = (winRight.scrollStart + winRight.scrollEnd) / 2;
  const tfStart = computePageTransformAtTime(winRight, winRight.scrollStart, 1920, 1080, 960, 1358);
  const tfMid = computePageTransformAtTime(winRight, midScrollTime, 1920, 1080, 960, 1358);
  const tfEnd = computePageTransformAtTime(winRight, winRight.scrollEnd, 1920, 1080, 960, 1358);

  assert.equal(tfStart.visible, true);
  assert.equal(tfStart.x, 960); // Right half of 1920x1080
  assert.equal(Math.round(tfStart.y), 0);
  assert.ok(tfMid.y < tfStart.y);
  assert.ok(tfEnd.y < tfMid.y);
});

test('getActiveCueAtTime and snapCueBoundary behave cleanly without overlaps', () => {
  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['Line one', 'Line two'] },
    ],
    10
  );
  const snapped = snapCueBoundary(cues, 0, 3.25);
  assert.equal(snapped[0].endSec, 3.25);
  assert.equal(snapped[1].startSec, 3.25);
  assert.equal(getActiveCueAtTime(snapped, 2.0)?.id, 'cue-1');
  assert.equal(getActiveCueAtTime(snapped, 4.0)?.id, 'cue-2');
});

test('computePageTransformAtTime applies zoom-in and climax-shake camera presets', () => {
  const zoomPage: MangaPageItem = {
    ...makePage(1, 960, 1358),
    cameraPreset: 'zoom-in',
    zoomFocus: { x: 0.5, y: 0.5, scale: 1.3 },
  };
  const shakePage: MangaPageItem = {
    ...makePage(2, 960, 1358),
    cameraPreset: 'climax-shake',
  };

  const { windows } = computePageWindows([zoomPage, shakePage], [], defaultSettings, 0);
  const w0 = windows[0];
  const tfZoomStart = computePageTransformAtTime(w0, w0.scrollStart, 1920, 1080, 960, 1358, zoomPage);
  const tfZoomEnd = computePageTransformAtTime(w0, w0.scrollEnd, 1920, 1080, 960, 1358, zoomPage);

  assert.equal(Math.round(tfZoomStart.drawW), 960);
  assert.ok(tfZoomEnd.drawW > 1200);

  const w1 = windows[1];
  const tfShake = computePageTransformAtTime(w1, w1.scrollStart + 0.05, 1920, 1080, 960, 1358, shakePage);
  assert.ok(tfShake.drawW > 960);
});

test('waveform zoom window clamps bounds, keeps anchor point fixed, and maps click X accurately', () => {
  const full = computeTimelineZoomWindow(60, 1, 0);
  assert.equal(full.viewStartSec, 0);
  assert.equal(full.viewEndSec, 60);

  // Zoom 4x anchored at midpoint (30s) -> [22.5s .. 37.5s]
  const zoomed = zoomTimelineAtAnchor(60, full, 4, 0.5);
  assert.equal(zoomed.zoomLevel, 4);
  assert.equal(zoomed.viewDurationSec, 15);
  assert.equal(zoomed.viewStartSec, 22.5);
  assert.equal(zoomed.viewEndSec, 37.5);

  // Clicking 50% across the zoomed canvas seeks to 30s
  assert.equal(canvasXToTime(0.5, zoomed), 30);
  assert.equal(timeToCanvasX(30, zoomed, 1000), 500);

  // Zooming out back to 1x clamps start to 0
  const reset = zoomTimelineAtAnchor(60, zoomed, 1, 0.5);
  assert.equal(reset.viewStartSec, 0);
  assert.equal(reset.viewEndSec, 60);
});

test('computePageWindows maps offset chapter page cues (e.g. p099, p130-131, p132) onto sequential uploaded pages', () => {
  const pages = [makePage(1), makePage(2), makePage(3)];
  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 99, isRtl: true, lines: ['Page 099 narration'] },
      { pageNumber: 130, isRtl: true, lines: ['Page 130-131 spread narration'] },
      { pageNumber: 132, isRtl: true, lines: ['Page 132 narration'] },
    ],
    30
  );

  const { windows } = computePageWindows(pages, cues, defaultSettings, 30);
  assert.equal(windows.length, 3);
  assert.ok(windows[1].scrollStart > windows[0].scrollStart);
  assert.ok(windows[2].scrollStart > windows[1].scrollStart);
  assert.ok(windows[2].scrollEnd >= 29);
});

test('computePageWindows sequences unmatched trailing pages monotonically without overlapping earlier columns', () => {
  // Reproduces 45 uploaded pages (p005..p049) paired with 41 synced script blocks across 641.2s
  const pages = Array.from({ length: 45 }, (_, idx) => makePage(idx + 5));
  const scriptPages = Array.from({ length: 41 }, (_, idx) => ({
    pageNumber: idx + 1,
    isRtl: true,
    lines: [`Narration line for block ${idx + 1} with realistic spoken Arabic length`],
  }));
  const cues = buildInitialCuesFromScript(scriptPages, 641.2);

  const { windows, totalDuration } = computePageWindows(pages, cues, defaultSettings, 641.2);
  assert.equal(windows.length, 45);

  const p029Window = windows[24];
  const p049Window = windows[44];
  assert.equal(p029Window.slot, 'right');
  assert.equal(p049Window.slot, 'right');
  // Unmatched trailing p049 must appear after narration, never backward at 44 * 8 = 352s over p029
  assert.ok(p049Window.enterStart > p029Window.exitEnd);
  assert.ok(p049Window.enterStart >= 640);

  // Verify no two pages in the same column (or across a wide spread) from different pairs are active concurrently
  for (let t = 0; t <= totalDuration; t += 0.5) {
    const activeRight = windows.filter((w) => w.slot === 'right' && t > w.enterStart && t < w.exitEnd);
    const activeLeft = windows.filter((w) => w.slot === 'left' && t > w.enterStart && t < w.exitEnd);
    assert.ok(activeRight.length <= 1, `Multiple right-column pages active at t=${t}s`);
    assert.ok(activeLeft.length <= 1, `Multiple left-column pages active at t=${t}s`);
  }
});

test('computePageWindows skips excluded cover/divider scans while preserving original pageIndex', () => {
  const pages: MangaPageItem[] = [
    { ...makePage(1), excluded: true }, // Cover skipped
    makePage(2),
    { ...makePage(3), excluded: true }, // Divider skipped
    makePage(4),
  ];

  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['Opening narration line'] },
      { pageNumber: 2, isRtl: true, lines: ['Second narration line'] },
    ],
    20
  );

  const { windows } = computePageWindows(pages, cues, defaultSettings, 20);
  assert.equal(windows.length, 2);
  assert.equal(windows[0].pageId, 'p-2');
  assert.equal(windows[0].pageIndex, 1);
  assert.equal(windows[0].slot, 'right');

  assert.equal(windows[1].pageId, 'p-4');
  assert.equal(windows[1].pageIndex, 3);
  assert.equal(windows[1].slot, 'left');
});

test('computePageWindows subdivides multi-scan explicit scriptBlockNumber assignments cleanly without overlap', () => {
  const pages: MangaPageItem[] = [
    { ...makePage(1), scriptBlockNumber: 1 },
    { ...makePage(2), scriptBlockNumber: 1 }, // Shares Block 1 with page 1
    { ...makePage(3, 1920, 1358), scriptBlockNumber: 2 }, // Wide stitched spread mapped to Block 2
  ];

  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['First block spanning two scans sequentially'] },
      { pageNumber: 2, isRtl: true, lines: ['Second block on wide double spread'] },
    ],
    30
  );

  const { windows } = computePageWindows(pages, cues, defaultSettings, 30);
  assert.equal(windows.length, 3);

  // Page 1 and Page 2 split Block 1's window monotonically and sit cleanly inside [0..block1End]
  assert.equal(windows[0].pageId, 'p-1');
  assert.equal(windows[1].pageId, 'p-2');
  assert.ok(windows[1].scrollStart > windows[0].scrollStart);
  assert.ok(windows[1].scrollEnd <= windows[2].scrollStart + 0.01);

  // Wide spread mapped to Block 2 gets 'wide' slot and starts cleanly after Block 1
  assert.equal(windows[2].pageId, 'p-3');
  assert.equal(windows[2].slot, 'wide');
  assert.ok(windows[2].enterStart >= windows[1].scrollEnd - 0.85);
});

test('rippleShiftCuesFromIndex and snapCueStartAndRipple shift following cues without overlapping earlier cues', () => {
  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['First line', 'Second line', 'Third line'] },
    ],
    30
  );
  // Make cue 2 anchored at 7.5s instead of 10s
  const anchored = snapCueStartAndRipple(cues, 1, 7.5);
  assert.equal(anchored[0].startSec, 0);
  assert.ok(anchored[0].endSec <= 7.5);
  assert.equal(anchored[1].startSec, 7.5);
  assert.ok(anchored[2].startSec < cues[2].startSec);

  const pushed = rippleShiftCuesFromIndex(anchored, 1, 1.5);
  assert.equal(pushed[1].startSec, 9.0);
  assert.equal(pushed[2].startSec, Number((anchored[2].startSec + 1.5).toFixed(2)));
});

test('removeCueAndCompact deletes skipped cue and compacts subsequent cues cleanly', () => {
  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['Line A', 'Skipped TTS line', 'Line C'] },
    ],
    30
  );
  const removed = removeCueAndCompact(cues, 1, true);
  assert.equal(removed.length, 2);
  assert.equal(removed[0].text, 'Line A');
  assert.equal(removed[1].text, 'Line C');
  assert.equal(removed[1].startSec, cues[1].startSec);
});

test('sanitizeAlignedCues flags spoken=false cues without pulling subsequent spoken cues off-beat', () => {
  const cues = buildInitialCuesFromScript(
    [
      { pageNumber: 1, isRtl: true, lines: ['Spoken intro', 'TTS dropped line 1', 'TTS dropped line 2', 'Next spoken line'] },
    ],
    40
  );

  const { cues: clean, skippedIds, updatedCount } = sanitizeAlignedCues(
    cues,
    [
      { id: 'cue-1', startSec: 0, endSec: 8.5, spoken: true },
      { id: 'cue-2', startSec: 8.5, endSec: 8.5, spoken: false },
      { id: 'cue-3', startSec: 8.5, endSec: 8.5, spoken: false },
      { id: 'cue-4', startSec: 9.2, endSec: 16.0, spoken: true },
    ],
    40
  );

  assert.equal(updatedCount, 2);
  assert.deepEqual(skippedIds, ['cue-2', 'cue-3']);
  assert.equal(clean[0].endSec, 8.5);
  assert.ok(clean[3].startSec >= 9.0 && clean[3].startSec <= 9.25);
  assert.equal(clean[3].endSec, 16.0);
});

test('computePageTransformAtTime uses gentle S-curve acceleration when smoothScroll is enabled', () => {
  const pages = [makePage(1, 960, 1600), makePage(2, 960, 1600)];
  const { windows } = computePageWindows(pages, [], defaultSettings, 0);
  const w0 = windows[0];
  const scrollDur = w0.scrollEnd - w0.scrollStart;

  const tf10Smooth = computePageTransformAtTime(w0, w0.scrollStart + scrollDur * 0.1, 1920, 1080, 960, 1600, pages[0], { smoothScroll: true });
  const tf10Linear = computePageTransformAtTime(w0, w0.scrollStart + scrollDur * 0.1, 1920, 1080, 960, 1600, pages[0], { smoothScroll: false });
  const tf50Smooth = computePageTransformAtTime(w0, w0.scrollStart + scrollDur * 0.5, 1920, 1080, 960, 1600, pages[0], { smoothScroll: true });
  const tf50Linear = computePageTransformAtTime(w0, w0.scrollStart + scrollDur * 0.5, 1920, 1080, 960, 1600, pages[0], { smoothScroll: false });

  // S-curve starts slower near 10% (less negative y than linear) and converges cleanly at 50% midpoint
  assert.ok(Math.abs(tf10Smooth.y) < Math.abs(tf10Linear.y));
  assert.ok(Math.abs(tf50Smooth.y - tf50Linear.y) < 0.01);
});

test('computeMotionBlurShutterSamples adapts sample count by velocity and preserves crisp static frames', () => {
  const holdPage: MangaPageItem = {
    ...makePage(1, 960, 1358),
    cameraPreset: 'hold-panel',
  };
  const scrollPage: MangaPageItem = {
    ...makePage(2, 960, 2200),
    cameraPreset: 'scroll',
  };

  const { windows } = computePageWindows([holdPage, scrollPage], [], defaultSettings, 0);

  // 1. Nearly static hold-panel mid-beat short-circuits to 1 crisp sample or tiny count
  const holdMid = (windows[0].scrollStart + windows[0].scrollEnd) / 2;
  const staticRes = computeMotionBlurShutterSamples(
    windows[0],
    holdMid,
    1920,
    1080,
    960,
    1358,
    holdPage,
    { fps: 30, strength: 1.0 }
  );
  assert.equal(staticRes.center.visible, true);
  assert.equal(staticRes.samples.length, 1);
  assert.equal(staticRes.samples[0].alpha, 1);

  // 2. Fast vertical slide-in transition produces odd tent-weighted sub-frames summing to 1.0
  const enterMid = (windows[1].enterStart + windows[1].scrollStart) / 2;
  const blurRes = computeMotionBlurShutterSamples(
    windows[1],
    enterMid,
    1920,
    1080,
    960,
    2200,
    scrollPage,
    { fps: 24, strength: 1.0 }
  );
  assert.ok(blurRes.samples.length >= 3 && blurRes.samples.length % 2 === 1);
  assert.equal(blurRes.samples[0].alpha, 1);
  const weightSum = blurRes.samples.reduce((acc, s) => acc + s.weight, 0);
  assert.ok(Math.abs(weightSum - 1) < 1e-6);

  // 3. strength = 0 disables motion blur completely
  const offRes = computeMotionBlurShutterSamples(
    windows[1],
    enterMid,
    1920,
    1080,
    960,
    2200,
    scrollPage,
    { fps: 24, strength: 0 }
  );
  assert.equal(offRes.samples.length, 1);

  // 4. Slow vertical scroll (0.2..0.7px across shutter) triggers 3-tap sub-pixel AA
  const slowScrollPage: MangaPageItem = {
    ...makePage(3, 960, 1450),
    cameraPreset: 'scroll',
  };
  const slowCues = buildInitialCuesFromScript(
    [{ pageNumber: 1, isRtl: true, lines: ['Slow narration over twenty seconds of reading'] }],
    22
  );
  const { windows: slowWins } = computePageWindows([slowScrollPage], slowCues, defaultSettings, 22);
  const slowMid = (slowWins[0].scrollStart + slowWins[0].scrollEnd) / 2;
  const slowRes = computeMotionBlurShutterSamples(
    slowWins[0],
    slowMid,
    1920,
    1080,
    960,
    1450,
    slowScrollPage,
    { fps: 30, strength: 1.0 }
  );
  assert.equal(slowRes.samples.length, 3);
  const slowWeightSum = slowRes.samples.reduce((acc, s) => acc + s.weight, 0);
  assert.ok(Math.abs(slowWeightSum - 1) < 1e-6);
});




