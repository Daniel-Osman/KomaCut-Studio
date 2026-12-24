import type {
  MangaPageItem,
  PageSlot,
  PageTransform,
  PageWindow,
  ParsedPageScript,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';
import { isRtlText } from './parsers';

export function easeOutCubic(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return 1 - Math.pow(1 - t, 3);
}

export function easeInCubic(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t * t * t;
}

export function easeInOutQuad(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
}

export function easeInOutSine(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return -(Math.cos(Math.PI * t) - 1) / 2;
}

export function easeInOutCubic(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/**
 * Distributes initial subtitle cue timestamps proportionally by text length
 * across the available audio duration (or 8s per page fallback).
 */
export function buildInitialCuesFromScript(
  parsedPages: ParsedPageScript[],
  totalDurationSec: number
): SubtitleCue[] {
  const flat: { pageNumber: number; text: string; isRtl: boolean; weight: number }[] = [];

  for (const page of parsedPages) {
    for (const line of page.lines) {
      const weight = Math.max(8, line.replace(/\s+/g, '').length);
      flat.push({
        pageNumber: page.pageNumber,
        text: line,
        isRtl: page.isRtl,
        weight,
      });
    }
  }

  if (flat.length === 0) return [];

  const duration = totalDurationSec > 0 ? totalDurationSec : parsedPages.length * 8;
  const totalWeight = flat.reduce((acc, item) => acc + item.weight, 0);
  let cursor = 0;

  return flat.map((item, idx) => {
    const span = (item.weight / totalWeight) * duration;
    const startSec = Number(cursor.toFixed(2));
    cursor += span;
    const endSec = idx === flat.length - 1 ? Number(duration.toFixed(2)) : Number(cursor.toFixed(2));
    return {
      id: `cue-${idx + 1}`,
      pageNumber: item.pageNumber,
      text: item.text,
      isRtl: item.isRtl,
      startSec,
      endSec,
    };
  });
}

export function isWideSpreadPage(page: MangaPageItem, settings: SpreadSettings): boolean {
  if (page.spreadMode === 'wide') return true;
  if (page.spreadMode === 'two-column') return false;
  if (!settings.autoWideSpreads) return false;
  if (page.height <= 0) return false;
  return page.width / page.height > 1.05;
}

/**
 * Computes enter, scroll, and exit windows for every manga page.
 * Driven by synced voice-over subtitle cues whenever available so audio and visuals stay locked,
 * while grouping narrow pages into Right-then-Left spreads and isolating wide pages into 16:9 full spreads.
 */
export function computePageWindows(
  pages: MangaPageItem[],
  cues: SubtitleCue[],
  settings: SpreadSettings,
  audioDurationSec: number
): { windows: PageWindow[]; totalDuration: number } {
  const activeEntries = pages
    .map((page, pageIndex) => ({ page, pageIndex }))
    .filter((entry) => !entry.page.excluded);

  if (activeEntries.length === 0) {
    return { windows: [], totalDuration: Math.max(0, audioDurationSec) };
  }

  const trans = Math.max(0.2, settings.transDuration);

  interface AssignedSlot {
    page: MangaPageItem;
    pageIndex: number;
    slot: PageSlot;
    pairIndex: number;
  }

  const assigned: AssignedSlot[] = [];
  let currentPair = 0;
  let pendingLeft = false;

  for (let i = 0; i < activeEntries.length; i++) {
    const { page, pageIndex } = activeEntries[i];
    if (isWideSpreadPage(page, settings)) {
      if (pendingLeft) {
        currentPair++;
        pendingLeft = false;
      }
      assigned.push({ page, pageIndex, slot: 'wide', pairIndex: currentPair });
      currentPair++;
    } else if (!pendingLeft) {
      assigned.push({ page, pageIndex, slot: 'right', pairIndex: currentPair });
      pendingLeft = true;
    } else {
      assigned.push({ page, pageIndex, slot: 'left', pairIndex: currentPair });
      currentPair++;
      pendingLeft = false;
    }
  }

  const pageCueSpan = new Map<number, { start: number; end: number }>();
  const orderedSpans: { pageNumber: number; start: number; end: number }[] = [];
  for (const cue of cues) {
    const existing = pageCueSpan.get(cue.pageNumber);
    if (!existing) {
      const span = { start: cue.startSec, end: cue.endSec };
      pageCueSpan.set(cue.pageNumber, span);
      orderedSpans.push({ pageNumber: cue.pageNumber, start: cue.startSec, end: cue.endSec });
    } else {
      existing.start = Math.min(existing.start, cue.startSec);
      existing.end = Math.max(existing.end, cue.endSec);
      const entry = orderedSpans.find((s) => s.pageNumber === cue.pageNumber);
      if (entry) {
        entry.start = existing.start;
        entry.end = existing.end;
      }
    }
  }

  const hasSyncedCues = pageCueSpan.size > 0;
  const windows: PageWindow[] = [];

  if (hasSyncedCues) {
    // Resolve each active page to a bound script block number (explicit or sequential 1:1 cursor)
    const boundBlocks: (number | null)[] = new Array(assigned.length).fill(null);
    let orderedCursor = 0;

    for (let i = 0; i < assigned.length; i++) {
      const explicitNum = assigned[i].page.scriptBlockNumber;
      if (typeof explicitNum === 'number' && pageCueSpan.has(explicitNum)) {
        boundBlocks[i] = explicitNum;
        if (orderedSpans[orderedCursor]?.pageNumber === explicitNum) {
          orderedCursor++;
        }
      } else {
        const nextSpan = orderedSpans[orderedCursor];
        if (nextSpan) {
          boundBlocks[i] = nextSpan.pageNumber;
          orderedCursor++;
        }
      }
    }

    // Compute per-page raw [start, end], subdividing smoothly when consecutive scans share one block
    const resolvedSpans: ({ start: number; end: number } | undefined)[] = new Array(assigned.length).fill(undefined);
    let idx = 0;
    while (idx < assigned.length) {
      const bNum = boundBlocks[idx];
      if (bNum === null) {
        idx++;
        continue;
      }
      const baseSpan = pageCueSpan.get(bNum);
      if (!baseSpan) {
        idx++;
        continue;
      }
      let endIdx = idx;
      while (endIdx + 1 < assigned.length && boundBlocks[endIdx + 1] === bNum) {
        endIdx++;
      }
      const groupLen = endIdx - idx + 1;
      const baseStart = Math.max(0, baseSpan.start);
      const baseEnd = Math.max(baseStart + 1.5, baseSpan.end);
      const baseDur = baseEnd - baseStart;

      if (groupLen === 1) {
        resolvedSpans[idx] = { start: baseStart, end: baseEnd };
      } else if (
        groupLen === 2 &&
        assigned[idx].slot === 'right' &&
        assigned[idx + 1].slot === 'left' &&
        assigned[idx].pairIndex === assigned[idx + 1].pairIndex
      ) {
        const stagger = Math.min(settings.staggerDelay, Math.max(0.5, baseDur * 0.42));
        resolvedSpans[idx] = { start: baseStart, end: Math.max(baseStart + 1.5, baseEnd) };
        resolvedSpans[idx + 1] = {
          start: baseStart + stagger,
          end: Math.max(baseStart + stagger + 1.5, baseEnd),
        };
      } else {
        const slice = Math.max(1.2, baseDur / groupLen);
        for (let k = 0; k < groupLen; k++) {
          const s = baseStart + k * slice;
          const e = k === groupLen - 1 ? Math.max(s + 1.2, baseEnd) : s + slice;
          resolvedSpans[idx + k] = { start: s, end: e };
        }
      }

      idx = endIdx + 1;
    }

    const fallbackPageDur = Math.max(2.5, settings.fallbackPageDuration);
    let fallbackCursor = 0;
    let prevRawStart = 0;
    let prevHasSpan = false;

    for (let i = 0; i < assigned.length; i++) {
      const item = assigned[i];
      const span = resolvedSpans[i];
      const prevItem = assigned[i - 1];

      let rawStart: number;
      let rawEnd: number;

      if (span) {
        rawStart = Math.max(0, span.start);
        rawEnd = Math.max(rawStart + 1.5, span.end);
      } else {
        const isSecondInUnmatchedPair =
          item.slot === 'left' && prevItem?.pairIndex === item.pairIndex && !prevHasSpan;
        rawStart = isSecondInUnmatchedPair
          ? prevRawStart + settings.staggerDelay
          : fallbackCursor;
        rawEnd = rawStart + fallbackPageDur;
      }

      const enterStart = Math.max(0, rawStart - trans * 0.55);
      const scrollStart = enterStart + trans;

      const partner =
        item.slot === 'right' && assigned[i + 1]?.pairIndex === item.pairIndex
          ? assigned[i + 1]
          : null;
      const partnerSpan = partner ? resolvedSpans[i + 1] : undefined;

      const scrollEnd = Math.max(scrollStart + 0.5, rawEnd);
      const holdUntil = partnerSpan
        ? Math.max(rawEnd, Math.min(partnerSpan.end, rawEnd + settings.staggerDelay + 2.0))
        : rawEnd;
      const exitEnd = holdUntil + trans;

      windows.push({
        pageId: item.page.id,
        pageIndex: item.pageIndex,
        slot: item.slot,
        pairIndex: item.pairIndex,
        enterStart,
        scrollStart,
        scrollEnd,
        exitEnd,
      });

      prevRawStart = rawStart;
      prevHasSpan = Boolean(span);
      fallbackCursor = Math.max(fallbackCursor, exitEnd);
    }

    // Prevent any two pages sharing the same column (or wide full-stage) across different pairs
    // from occupying the viewport simultaneously.
    for (let i = 0; i < windows.length; i++) {
      const cur = windows[i];
      for (let j = i - 1; j >= 0; j--) {
        const prev = windows[j];
        const competesForViewport =
          prev.slot === cur.slot || prev.slot === 'wide' || cur.slot === 'wide';
        if (!competesForViewport) continue;

        if (cur.enterStart < prev.scrollStart + 0.1) {
          const shift = Math.max(0, prev.scrollEnd - cur.enterStart);
          cur.enterStart += shift;
          cur.scrollStart += shift;
          cur.scrollEnd += shift;
          cur.exitEnd += shift;
        }
        if (prev.scrollEnd > cur.enterStart) {
          prev.scrollEnd = Math.max(prev.scrollStart, cur.enterStart);
        }
        if (prev.exitEnd > cur.scrollStart) {
          prev.exitEnd = Math.max(prev.scrollEnd, cur.scrollStart);
        }
        break;
      }
    }
  } else {
    const pageDur = Math.max(2.5, settings.fallbackPageDuration);
    const pairStep = Math.max(1.5, pageDur - trans);
    let cursor = 0;

    for (let i = 0; i < assigned.length; i++) {
      const item = assigned[i];
      const isSecondInPair = item.slot === 'left';
      const enterStart = isSecondInPair
        ? windows[windows.length - 1].enterStart + settings.staggerDelay
        : cursor;

      const scrollStart = enterStart + trans;
      const scrollEnd = enterStart + pageDur - trans;
      const exitEnd = enterStart + pageDur;

      windows.push({
        pageId: item.page.id,
        pageIndex: item.pageIndex,
        slot: item.slot,
        pairIndex: item.pairIndex,
        enterStart,
        scrollStart,
        scrollEnd,
        exitEnd,
      });

      const nextItem = assigned[i + 1];
      if (!nextItem || nextItem.pairIndex !== item.pairIndex) {
        cursor = enterStart + pairStep;
      }
    }
  }

  const maxExit = windows.reduce((max, w) => Math.max(max, w.exitEnd), 0);
  const maxCueEnd = cues.reduce((max, c) => Math.max(max, c.endSec), 0);
  const totalDuration = Math.max(audioDurationSec, maxExit, maxCueEnd, 1);

  return { windows, totalDuration };
}

function applyCameraPreset(
  baseX: number,
  baseY: number,
  baseW: number,
  baseH: number,
  clipX: number,
  clipW: number,
  stageH: number,
  win: PageWindow,
  time: number,
  page?: MangaPageItem
): { x: number; y: number; drawW: number; drawH: number } {
  const preset = page?.cameraPreset || 'scroll';
  if (preset === 'scroll' || time < win.scrollStart || time > win.exitEnd) {
    return { x: baseX, y: baseY, drawW: baseW, drawH: baseH };
  }

  const activeDur = Math.max(0.1, win.scrollEnd - win.scrollStart);
  const p = Math.max(0, Math.min(1, (time - win.scrollStart) / activeDur));
  const focus = page?.zoomFocus || { x: 0.5, y: 0.5, scale: 1.2 };

  if (preset === 'zoom-in') {
    const targetScale = Math.max(1.05, Math.min(1.6, focus.scale));
    const currentScale = 1 + (targetScale - 1) * easeInOutQuad(p);
    const zoomedW = baseW * currentScale;
    const zoomedH = baseH * currentScale;
    const fx = clipX + clipW * focus.x;
    const fy = stageH * focus.y;
    const x = fx - (fx - baseX) * currentScale;
    const y = fy - (fy - baseY) * currentScale;
    return { x, y, drawW: zoomedW, drawH: zoomedH };
  }

  if (preset === 'hold-panel') {
    // Gentle micro-push 1.0 -> 1.08 around focus point without fast vertical drift
    const currentScale = 1 + 0.08 * easeInOutQuad(p);
    const zoomedW = baseW * currentScale;
    const zoomedH = baseH * currentScale;
    const scrollRange = Math.max(0, baseH - stageH);
    const holdY = -scrollRange * focus.y;
    const x = clipX + (clipW - zoomedW) * focus.x;
    const y = holdY - (zoomedH - baseH) * focus.y;
    return { x, y, drawW: zoomedW, drawH: zoomedH };
  }

  // 'climax-shake': subtle 1.14x punch-in + damped impact shake at start of beat
  const localT = time - win.scrollStart;
  const punch = 1 + 0.14 * easeOutCubic(Math.min(1, p * 2));
  const zoomedW = baseW * punch;
  const zoomedH = baseH * punch;
  const amp = (clipW / 960) * 14 * Math.exp(-localT * 2.8);
  const shakeX = Math.sin(localT * 52) * amp;
  const shakeY = Math.cos(localT * 43) * amp * 0.7;

  const fx = clipX + clipW * focus.x;
  const fy = stageH * focus.y;
  const x = fx - (fx - baseX) * punch + shakeX;
  const y = fy - (fy - baseY) * punch + shakeY;
  return { x, y, drawW: zoomedW, drawH: zoomedH };
}

/**
 * Computes exact draw coordinates & clipping viewport for a page at time `t`.
 * Shared identically by live preview canvas, WebCodecs export, and headless CLI renderer.
 */
export function computePageTransformAtTime(
  win: PageWindow,
  time: number,
  stageW: number,
  stageH: number,
  imgW: number,
  imgH: number,
  page?: MangaPageItem,
  options?: { smoothScroll?: boolean }
): PageTransform {
  const smoothScroll = options?.smoothScroll !== false;
  if (time < win.enterStart || time > win.exitEnd || imgW <= 0 || imgH <= 0) {
    return {
      visible: false,
      x: 0,
      y: stageH,
      drawW: 0,
      drawH: 0,
      clipX: 0,
      clipY: 0,
      clipW: 0,
      clipH: 0,
      opacity: 0,
    };
  }

  if (win.slot === 'wide') {
    const scaleToHeight = stageH / imgH;
    let drawW = imgW * scaleToHeight;
    let drawH = stageH;

    if (drawW < stageW) {
      const scaleToWidth = stageW / imgW;
      drawW = stageW;
      drawH = imgH * scaleToWidth;
    }

    const panRangeX = Math.max(0, drawW - stageW);
    const panRangeY = Math.max(0, drawH - stageH);

    let yOffset = -panRangeY * 0.5;
    let xOffset = -panRangeX;
    let opacity = 1;

    if (time < win.scrollStart) {
      const rawP = (time - win.enterStart) / Math.max(0.01, win.scrollStart - win.enterStart);
      const p = smoothScroll ? easeInOutCubic(rawP) : easeOutCubic(rawP);
      yOffset = stageH * (1 - p) - panRangeY * 0.5 * p;
      opacity = p;
    } else if (time <= win.scrollEnd) {
      const rawP = (time - win.scrollStart) / Math.max(0.01, win.scrollEnd - win.scrollStart);
      const p = smoothScroll ? easeInOutSine(rawP) : easeInOutQuad(rawP);
      xOffset = -panRangeX * (1 - p);
    } else {
      const rawP = (time - win.scrollEnd) / Math.max(0.01, win.exitEnd - win.scrollEnd);
      const p = smoothScroll ? easeInOutCubic(rawP) : easeInCubic(rawP);
      xOffset = 0;
      yOffset = -panRangeY * 0.5 - stageH * p;
      opacity = 1 - p;
    }

    const cam = applyCameraPreset(xOffset, yOffset, drawW, drawH, 0, stageW, stageH, win, time, page);

    return {
      visible: true,
      x: Object.is(cam.x, -0) ? 0 : cam.x,
      y: Object.is(cam.y, -0) ? 0 : cam.y,
      drawW: cam.drawW,
      drawH: cam.drawH,
      clipX: 0,
      clipY: 0,
      clipW: stageW,
      clipH: stageH,
      opacity,
    };
  }

  const colW = stageW / 2;
  const clipX = win.slot === 'right' ? colW : 0;
  const drawW = colW;
  const drawH = (imgH / imgW) * drawW;
  const scrollRange = Math.max(0, drawH - stageH);

  let y = stageH;
  if (time < win.scrollStart) {
    const rawP = (time - win.enterStart) / Math.max(0.01, win.scrollStart - win.enterStart);
    const p = smoothScroll ? easeInOutCubic(rawP) : easeOutCubic(rawP);
    y = stageH * (1 - p);
  } else if (time <= win.scrollEnd) {
    const rawP = (time - win.scrollStart) / Math.max(0.01, win.scrollEnd - win.scrollStart);
    const p = smoothScroll ? easeInOutSine(rawP) : rawP;
    y = -scrollRange * p;
  } else {
    const exitDur = Math.max(0.01, win.exitEnd - win.scrollEnd);
    const rawP = (time - win.scrollEnd) / exitDur;
    const p = smoothScroll ? easeInOutCubic(rawP) : easeInCubic(rawP);
    y = -scrollRange - (drawH - scrollRange) * p;
  }

  const cam = applyCameraPreset(clipX, y, drawW, drawH, clipX, colW, stageH, win, time, page);

  return {
    visible: true,
    x: Object.is(cam.x, -0) ? 0 : cam.x,
    y: Object.is(cam.y, -0) ? 0 : cam.y,
    drawW: cam.drawW,
    drawH: cam.drawH,
    clipX,
    clipY: 0,
    clipW: colW,
    clipH: stageH,
    opacity: 1,
  };
}

export interface ShutterSubFrame {
  transform: PageTransform;
  alpha: number;
  weight: number;
}

/**
 * Generates velocity-adaptive tent-weighted shutter sub-frames for cinematic 180-degree motion blur.
 * Stationary frames (< 0.75px displacement) short-circuit to 1 crisp sample with zero overhead.
 */
export function computeMotionBlurShutterSamples(
  win: PageWindow,
  time: number,
  stageW: number,
  stageH: number,
  imgW: number,
  imgH: number,
  page?: MangaPageItem,
  options?: {
    fps?: number;
    strength?: number;
    smoothScroll?: boolean;
  }
): { center: PageTransform; samples: ShutterSubFrame[]; motionPx: number } {
  const smoothScroll = options?.smoothScroll !== false;
  const center = computePageTransformAtTime(win, time, stageW, stageH, imgW, imgH, page, {
    smoothScroll,
  });

  if (!center.visible) {
    return { center, samples: [], motionPx: 0 };
  }

  const strength = Math.max(0, Math.min(1.5, options?.strength ?? 1.0));
  if (strength <= 0.01 || center.opacity < 0.99) {
    return {
      center,
      samples: [{ transform: center, alpha: 1, weight: 1 }],
      motionPx: 0,
    };
  }

  const fps = Math.max(12, Math.min(120, options?.fps ?? 30));
  // 0.65 / fps shutter window gives classic 180-230deg cinema softness at 24/30fps
  const halfShutter = (0.325 / fps) * strength;
  const minT = win.enterStart + 0.0005;
  const maxT = win.exitEnd - 0.0005;
  const tStart = Math.max(minT, Math.min(maxT, time - halfShutter));
  const tEnd = Math.max(tStart, Math.min(maxT, time + halfShutter));

  if (tEnd - tStart <= 1e-5) {
    return {
      center,
      samples: [{ transform: center, alpha: 1, weight: 1 }],
      motionPx: 0,
    };
  }

  const tfStart = computePageTransformAtTime(win, tStart, stageW, stageH, imgW, imgH, page, {
    smoothScroll,
  });
  const tfEnd = computePageTransformAtTime(win, tEnd, stageW, stageH, imgW, imgH, page, {
    smoothScroll,
  });

  const motionPx = Math.max(
    Math.abs(tfEnd.x - tfStart.x),
    Math.abs(tfEnd.y - tfStart.y),
    Math.abs(tfEnd.drawW - tfStart.drawW),
    Math.abs(tfEnd.drawH - tfStart.drawH)
  );

  const panDeltaX = tfEnd.x - tfStart.x;
  const panDeltaY = tfEnd.y - tfStart.y;
  const panDist = Math.hypot(panDeltaX, panDeltaY);
  const isPurePanScroll =
    (page?.cameraPreset || 'scroll') === 'scroll' &&
    Math.abs(tfEnd.drawW - tfStart.drawW) < 0.1 &&
    Math.abs(tfEnd.drawH - tfStart.drawH) < 0.1;

  // Sub-pixel vertical anti-aliasing during slow 0.2..0.75px scrolls stops ink lines
  // from alternating sharp -> blurry -> sharp as they cross pixel rows.
  if (isPurePanScroll && panDist >= 0.18 && motionPx < 0.75) {
    const ux = panDeltaX / panDist;
    const uy = panDeltaY / panDist;
    const offset = 0.4 * Math.min(1, strength);
    return {
      center,
      motionPx,
      samples: [
        {
          transform: { ...center, x: center.x - ux * offset, y: center.y - uy * offset },
          alpha: 1,
          weight: 0.25,
        },
        {
          transform: center,
          alpha: 2 / 3,
          weight: 0.5,
        },
        {
          transform: { ...center, x: center.x + ux * offset, y: center.y + uy * offset },
          alpha: 0.25,
          weight: 0.25,
        },
      ],
    };
  }

  if (motionPx < 0.75) {
    return {
      center,
      samples: [{ transform: center, alpha: 1, weight: 1 }],
      motionPx,
    };
  }

  // Adaptive odd sample count (3..11) keeps adjacent sub-frames ~1px apart on scrolls
  let count = Math.min(11, Math.max(3, Math.ceil(motionPx * 1.15) + 1));
  if (count % 2 === 0) count = Math.min(11, count + 1);

  const mid = (count - 1) / 2;
  const rawWeights: number[] = [];
  let totalWeight = 0;
  for (let k = 0; k < count; k++) {
    const w = mid + 1 - Math.abs(k - mid);
    rawWeights.push(w);
    totalWeight += w;
  }

  // Order forward on slide-in (top edge enters) and reverse on slide-out (bottom edge exits)
  // so leading/trailing edges taper cleanly into the dark background without hard ghost borders.
  const isExiting = center.y + center.drawH < stageH - 1;
  const orderedIndices: number[] = [];
  for (let k = 0; k < count; k++) {
    orderedIndices.push(isExiting ? count - 1 - k : k);
  }

  const samples: ShutterSubFrame[] = [];
  let cumWeight = 0;
  for (let pos = 0; pos < orderedIndices.length; pos++) {
    const idx = orderedIndices[pos];
    const tSample = tStart + (idx / (count - 1)) * (tEnd - tStart);
    const tf =
      idx === 0
        ? tfStart
        : idx === count - 1
          ? tfEnd
          : idx === mid && Math.abs(tSample - time) < 1e-5
            ? center
            : computePageTransformAtTime(win, tSample, stageW, stageH, imgW, imgH, page, {
                smoothScroll,
              });
    if (!tf.visible) continue;
    const rawW = rawWeights[idx];
    cumWeight += rawW;
    samples.push({
      transform: tf,
      alpha: samples.length === 0 ? 1 : rawW / cumWeight,
      weight: rawW / totalWeight,
    });
  }

  return {
    center,
    samples: samples.length > 0 ? samples : [{ transform: center, alpha: 1, weight: 1 }],
    motionPx,
  };
}

export function getActiveCueAtTime(cues: SubtitleCue[], time: number): SubtitleCue | null {
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    if (time >= cue.startSec && time <= cue.endSec) {
      return cue;
    }
  }
  return null;
}

/**
 * Live Tap-to-Sync helper: marks `currentIndex` endSec = `time` and `currentIndex + 1` startSec = `time`.
 */
export function snapCueBoundary(
  cues: SubtitleCue[],
  currentIndex: number,
  time: number
): SubtitleCue[] {
  if (currentIndex < 0 || currentIndex >= cues.length) return cues;
  const t = Number(Math.max(0, time).toFixed(2));
  return cues.map((cue, idx) => {
    if (idx === currentIndex) {
      return { ...cue, endSec: Math.max(cue.startSec + 0.2, t) };
    }
    if (idx === currentIndex + 1) {
      const newStart = Math.max(cues[currentIndex].startSec + 0.2, t);
      return {
        ...cue,
        startSec: newStart,
        endSec: Math.max(newStart + 0.4, cue.endSec),
      };
    }
    return cue;
  });
}

export interface TimelineZoomWindow {
  zoomLevel: number;
  viewStartSec: number;
  viewEndSec: number;
  viewDurationSec: number;
}

export function computeTimelineZoomWindow(
  totalDuration: number,
  zoomLevel: number,
  viewStartSec: number
): TimelineZoomWindow {
  const safeTotal = Math.max(0.1, totalDuration);
  const clampedZoom = Math.max(1, Math.min(16, zoomLevel));
  const viewDurationSec = safeTotal / clampedZoom;
  const maxStart = Math.max(0, safeTotal - viewDurationSec);
  const clampedStart = Math.max(0, Math.min(maxStart, viewStartSec));
  return {
    zoomLevel: clampedZoom,
    viewStartSec: clampedStart,
    viewEndSec: clampedStart + viewDurationSec,
    viewDurationSec,
  };
}

export function zoomTimelineAtAnchor(
  totalDuration: number,
  currentWindow: TimelineZoomWindow,
  nextZoomLevel: number,
  anchorRatio = 0.5
): TimelineZoomWindow {
  const ratio = Math.max(0, Math.min(1, anchorRatio));
  const anchorTime = currentWindow.viewStartSec + ratio * currentWindow.viewDurationSec;
  const safeTotal = Math.max(0.1, totalDuration);
  const clampedZoom = Math.max(1, Math.min(16, nextZoomLevel));
  const nextViewDur = safeTotal / clampedZoom;
  const nextStart = anchorTime - ratio * nextViewDur;
  return computeTimelineZoomWindow(safeTotal, clampedZoom, nextStart);
}

export function timeToCanvasX(
  timeSec: number,
  win: TimelineZoomWindow,
  canvasWidth: number
): number {
  return ((timeSec - win.viewStartSec) / Math.max(0.001, win.viewDurationSec)) * canvasWidth;
}

export function canvasXToTime(
  ratio01: number,
  win: TimelineZoomWindow
): number {
  const r = Math.max(0, Math.min(1, ratio01));
  return win.viewStartSec + r * win.viewDurationSec;
}

/**
 * Shifts `cues[fromIndex .. end]` forward or backward by `deltaSec` while keeping
 * every shifted cue's duration intact and preventing overlap with `cues[fromIndex - 1]`.
 */
export function rippleShiftCuesFromIndex(
  cues: SubtitleCue[],
  fromIndex: number,
  deltaSec: number
): SubtitleCue[] {
  if (fromIndex < 0 || fromIndex >= cues.length || !Number.isFinite(deltaSec)) {
    return cues;
  }

  const target = cues[fromIndex];
  const minStart = fromIndex > 0 ? cues[fromIndex - 1].startSec + 0.25 : 0;
  const effectiveDelta = Math.max(minStart - target.startSec, deltaSec);
  if (Math.abs(effectiveDelta) < 0.005) return cues;

  const newFromStart = Number((target.startSec + effectiveDelta).toFixed(2));

  return cues.map((cue, idx) => {
    if (idx === fromIndex - 1 && cue.endSec > newFromStart) {
      return {
        ...cue,
        endSec: Number(Math.max(cue.startSec + 0.25, newFromStart).toFixed(2)),
      };
    }
    if (idx >= fromIndex) {
      return {
        ...cue,
        startSec: Number(Math.max(0, cue.startSec + effectiveDelta).toFixed(2)),
        endSec: Number(Math.max(0.25, cue.endSec + effectiveDelta).toFixed(2)),
      };
    }
    return cue;
  });
}

/**
 * Anchors `cues[fromIndex].startSec` directly to `targetStartSec` and ripples
 * all subsequent cues by the exact same offset.
 */
export function snapCueStartAndRipple(
  cues: SubtitleCue[],
  fromIndex: number,
  targetStartSec: number
): SubtitleCue[] {
  if (fromIndex < 0 || fromIndex >= cues.length || !Number.isFinite(targetStartSec)) {
    return cues;
  }
  const delta = targetStartSec - cues[fromIndex].startSec;
  return rippleShiftCuesFromIndex(cues, fromIndex, delta);
}

/**
 * Deletes a cue (e.g. a line skipped by TTS audio). When `closeGap` is true,
 * pulls all subsequent cues earlier so the next spoken line fills its start slot.
 */
export function removeCueAndCompact(
  cues: SubtitleCue[],
  removeIndex: number,
  closeGap = true
): SubtitleCue[] {
  if (removeIndex < 0 || removeIndex >= cues.length) return cues;
  if (!closeGap || removeIndex === cues.length - 1) {
    return cues.filter((_, idx) => idx !== removeIndex);
  }

  const removed = cues[removeIndex];
  const next = cues[removeIndex + 1];
  const shiftBack = Math.max(0, next.startSec - removed.startSec);

  return cues
    .filter((_, idx) => idx !== removeIndex)
    .map((cue, newIdx) => {
      if (newIdx >= removeIndex && shiftBack > 0) {
        return {
          ...cue,
          startSec: Number(Math.max(0, cue.startSec - shiftBack).toFixed(2)),
          endSec: Number(Math.max(0.25, cue.endSec - shiftBack).toFixed(2)),
        };
      }
      return cue;
    });
}

export interface AlignedCueHit {
  id: string;
  startSec: number;
  endSec: number;
  spoken?: boolean;
}

/**
 * Sanitizes AI-aligned cue timestamps so they stay strictly monotonic, non-overlapping,
 * and flags any cues detected as unspoken/omitted in the voice-over audio.
 */
export function sanitizeAlignedCues(
  originalCues: SubtitleCue[],
  alignedHits: AlignedCueHit[],
  totalDurationSec: number
): { cues: SubtitleCue[]; skippedIds: string[]; updatedCount: number } {
  const hitMap = new Map<string, AlignedCueHit>();
  for (const hit of alignedHits) {
    if (hit && typeof hit.id === 'string') {
      hitMap.set(hit.id, hit);
    }
  }

  const maxDur = Math.max(
    1,
    totalDurationSec > 0
      ? totalDurationSec
      : originalCues[originalCues.length - 1]?.endSec ?? 30
  );

  const skippedIds: string[] = [];
  let updatedCount = 0;

  // Track next spoken cue's valid start so unspoken/missing lines never push later aligned cues off-beat
  const validStarts: (number | null)[] = originalCues.map((c) => {
    const hit = hitMap.get(c.id);
    if (!hit || hit.spoken === false || !Number.isFinite(hit.startSec) || !Number.isFinite(hit.endSec)) {
      return null;
    }
    return Math.max(0, Math.min(maxDur - 0.1, hit.startSec));
  });

  const nextAlignedStartAfter = new Array<number>(originalCues.length).fill(maxDur);
  let runningNext = maxDur;
  for (let i = originalCues.length - 1; i >= 0; i--) {
    nextAlignedStartAfter[i] = runningNext;
    if (validStarts[i] !== null) {
      runningNext = validStarts[i]!;
    }
  }

  const result: SubtitleCue[] = [];
  let cursor = 0;

  for (let i = 0; i < originalCues.length; i++) {
    const orig = originalCues[i];
    const hit = hitMap.get(orig.id);
    const isExplicitlySkipped = hit?.spoken === false;
    const hasValidHit =
      Boolean(hit) &&
      !isExplicitlySkipped &&
      Number.isFinite(hit!.startSec) &&
      Number.isFinite(hit!.endSec) &&
      hit!.endSec > hit!.startSec + 0.05;

    if (hasValidHit && hit) {
      updatedCount++;
      const start = Number(Math.max(cursor, Math.min(maxDur - 0.25, hit.startSec)).toFixed(2));
      const ceilEnd = i < originalCues.length - 1 ? nextAlignedStartAfter[i] : maxDur;
      const desiredEnd = Math.max(start + 0.3, hit.endSec);
      const cappedEnd = Math.min(desiredEnd, Math.max(start + 0.25, ceilEnd));
      const end = Number(Math.min(maxDur, cappedEnd).toFixed(2));
      result.push({ ...orig, startSec: start, endSec: Math.max(start + 0.25, end) });
      cursor = Math.max(cursor, end);
    } else {
      skippedIds.push(orig.id);
      // Place unspoken/skipped cue as a tiny zero-drift marker right at cursor without stealing time from next spoken line
      const availGap = Math.max(0, nextAlignedStartAfter[i] - cursor);
      const slotDur = availGap >= 0.2 ? Math.min(0.25, availGap * 0.5) : 0.05;
      const start = Number(Math.min(maxDur - slotDur, cursor).toFixed(2));
      const end = Number(Math.min(maxDur, start + slotDur).toFixed(2));
      result.push({ ...orig, startSec: start, endSec: end });
      cursor = Math.max(cursor, end);
    }
  }

  return { cues: result, skippedIds, updatedCount };
}

/**
 * Creates 1 proportional beat cue per active manga page across the voice-over duration
 * so users without a written script can immediately spread pages and Tap-to-Sync.
 */
export function buildPageBeatCues(
  pages: MangaPageItem[],
  totalDurationSec: number
): SubtitleCue[] {
  const activeCount = pages.filter((p) => !p.excluded).length;
  if (activeCount === 0) return [];

  const duration = totalDurationSec > 0 ? totalDurationSec : activeCount * 8;
  const step = duration / activeCount;

  return Array.from({ length: activeCount }, (_, idx) => {
    const startSec = Number((idx * step).toFixed(2));
    const endSec =
      idx === activeCount - 1 ? Number(duration.toFixed(2)) : Number(((idx + 1) * step).toFixed(2));
    return {
      id: `cue-${idx + 1}`,
      pageNumber: idx + 1,
      text: `Page ${String(idx + 1).padStart(2, '0')}`,
      isRtl: false,
      startSec,
      endSec: Math.max(startSec + 0.25, endSec),
    };
  });
}

export interface TranscribedSegmentInput {
  pageNumber?: number;
  startSec: number;
  endSec: number;
  text: string;
}

/**
 * Normalizes AI-transcribed spoken segments into monotonic, non-overlapping SubtitleCues
 * mapped sequentially across the active manga pages.
 */
export function sanitizeTranscribedCues(
  segments: TranscribedSegmentInput[],
  totalDurationSec: number,
  activePageCount: number
): SubtitleCue[] {
  const cleaned = segments
    .filter((s) => s && typeof s.text === 'string' && s.text.trim().length > 0)
    .map((s) => ({
      text: s.text.trim(),
      startSec: Number.isFinite(Number(s.startSec)) ? Math.max(0, Number(s.startSec)) : 0,
      endSec: Number.isFinite(Number(s.endSec)) ? Math.max(0.25, Number(s.endSec)) : 0,
      pageNumber: Number.isFinite(Number(s.pageNumber)) ? Math.round(Number(s.pageNumber)) : 0,
    }))
    .sort((a, b) => a.startSec - b.startSec);

  if (cleaned.length === 0) return [];

  const maxDur = Math.max(
    1,
    totalDurationSec > 0 ? totalDurationSec : cleaned[cleaned.length - 1].endSec || 30
  );
  const maxPages = Math.max(1, activePageCount || 1);

  let cursor = 0;
  let lastPage = 1;

  return cleaned.map((item, idx) => {
    const start = Number(Math.max(cursor, Math.min(maxDur - 0.25, item.startSec)).toFixed(2));
    const rawEnd = item.endSec > start + 0.25 ? item.endSec : start + 2.0;
    const end = Number(
      Math.max(start + 0.25, Math.min(maxDur, idx === cleaned.length - 1 ? Math.max(rawEnd, start + 0.25) : rawEnd)).toFixed(2)
    );
    cursor = end;

    const fallbackPage = Math.min(
      maxPages,
      Math.max(1, Math.floor((idx / cleaned.length) * maxPages) + 1)
    );
    const candidatePage = item.pageNumber >= 1 && item.pageNumber <= maxPages ? item.pageNumber : fallbackPage;
    const pageNumber = Math.max(lastPage, Math.min(maxPages, candidatePage));
    lastPage = pageNumber;

    return {
      id: `cue-${idx + 1}`,
      pageNumber,
      text: item.text,
      isRtl: isRtlText(item.text),
      startSec: start,
      endSec: end,
    };
  });
}

/**
 * Formats SubtitleCues back into [Page XX] script blocks so Import & Order stays synced.
 */
export function formatCuesAsScript(cues: SubtitleCue[]): string {
  if (cues.length === 0) return '';
  const groups = new Map<number, string[]>();
  const order: number[] = [];

  for (const cue of cues) {
    const line = cue.text.trim();
    if (!line) continue;
    if (!groups.has(cue.pageNumber)) {
      groups.set(cue.pageNumber, []);
      order.push(cue.pageNumber);
    }
    groups.get(cue.pageNumber)!.push(line);
  }

  return order
    .map((pageNum) => `[Page ${String(pageNum).padStart(2, '0')}]\n${groups.get(pageNum)!.join('\n')}`)
    .join('\n\n');
}



