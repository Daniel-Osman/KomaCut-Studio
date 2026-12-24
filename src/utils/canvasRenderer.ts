import type {
  BlurRegion,
  MangaPageItem,
  PageWindow,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';
import { computeMotionBlurShutterSamples, getActiveCueAtTime } from './timeline';
import { buildKaraokeLines } from './subtitleHelper';

let mosaicScratchCanvas: HTMLCanvasElement | null = null;
let patchCanvas: HTMLCanvasElement | null = null;
let maskCanvas: HTMLCanvasElement | null = null;

function getScratchCanvas(
  existing: HTMLCanvasElement | null,
  w: number,
  h: number
): HTMLCanvasElement {
  const c = existing ?? document.createElement('canvas');
  c.width = Math.max(1, w);
  c.height = Math.max(1, h);
  return c;
}

function buildShapePath(
  ctx: CanvasRenderingContext2D,
  blur: BlurRegion,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  offsetX = 0,
  offsetY = 0,
  drawW = 1,
  drawH = 1
): void {
  const shape = blur.shape || 'rect';
  ctx.beginPath();

  if (shape === 'ellipse') {
    ctx.ellipse(
      rx - offsetX + rw / 2,
      ry - offsetY + rh / 2,
      rw / 2,
      rh / 2,
      0,
      0,
      Math.PI * 2
    );
  } else if (shape === 'brush' && blur.points && blur.points.length > 0) {
    const pts = blur.points;
    ctx.moveTo(pts[0].x * drawW - offsetX, pts[0].y * drawH - offsetY);
    for (let i = 1; i < pts.length; i++) {
      ctx.lineTo(pts[i].x * drawW - offsetX, pts[i].y * drawH - offsetY);
    }
  } else {
    ctx.rect(rx - offsetX, ry - offsetY, rw, rh);
  }
}

/**
 * Draws a single manga-aware blur region anchored in source image coordinates.
 * Supports rect, ellipse, and freehand brush shapes with soft edge feathering.
 */
export function drawImageBlurRegion(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  blur: BlurRegion,
  drawX: number,
  drawY: number,
  drawW: number,
  drawH: number
): void {
  const shape = blur.shape || 'rect';
  const feather = Math.max(0, blur.feather ?? 8);
  const pad = Math.ceil(feather * (drawW / 960));

  const rx = drawX + blur.x * drawW;
  const ry = drawY + blur.y * drawH;
  const rw = Math.max(6, blur.w * drawW);
  const rh = Math.max(6, blur.h * drawH);

  // Use offscreen compositing for feathered edges, ellipses, or brush strokes
  const px = Math.floor(rx - pad);
  const py = Math.floor(ry - pad);
  const pw = Math.max(4, Math.ceil(rw + pad * 2));
  const ph = Math.max(4, Math.ceil(rh + pad * 2));

  patchCanvas = getScratchCanvas(patchCanvas, pw, ph);
  maskCanvas = getScratchCanvas(maskCanvas, pw, ph);
  const pctx = patchCanvas.getContext('2d');
  const mctx = maskCanvas.getContext('2d');
  if (!pctx || !mctx) return;

  pctx.clearRect(0, 0, pw, ph);
  mctx.clearRect(0, 0, pw, ph);

  // 1. Draw censored pixels into patchCanvas
  if (blur.style === 'dark') {
    pctx.fillStyle = 'rgba(9, 9, 11, 0.96)';
    pctx.fillRect(0, 0, pw, ph);
  } else if (blur.style === 'mosaic') {
    const blockPx = Math.max(6, Math.round(blur.intensity * 1.4));
    const smallW = Math.max(2, Math.round(pw / blockPx));
    const smallH = Math.max(2, Math.round(ph / blockPx));
    mosaicScratchCanvas = getScratchCanvas(mosaicScratchCanvas, smallW, smallH);
    const sctx = mosaicScratchCanvas.getContext('2d');
    if (sctx) {
      const sx = Math.max(0, ((px - drawX) / drawW) * img.naturalWidth);
      const sy = Math.max(0, ((py - drawY) / drawH) * img.naturalHeight);
      const sw = Math.max(1, (pw / drawW) * img.naturalWidth);
      const sh = Math.max(1, (ph / drawH) * img.naturalHeight);
      sctx.clearRect(0, 0, smallW, smallH);
      sctx.drawImage(img, sx, sy, sw, sh, 0, 0, smallW, smallH);

      pctx.imageSmoothingEnabled = false;
      pctx.drawImage(mosaicScratchCanvas, 0, 0, smallW, smallH, 0, 0, pw, ph);
      pctx.imageSmoothingEnabled = true;
    }
  } else {
    const blurPx = Math.max(4, Math.round(blur.intensity * (drawW / 960)));
    pctx.save();
    pctx.filter = `blur(${blurPx}px)`;
    pctx.drawImage(img, drawX - px, drawY - py, drawW, drawH);
    pctx.filter = 'none';
    pctx.restore();
  }

  // 2. Draw feathered alpha mask into maskCanvas
  mctx.save();
  if (pad > 0) {
    mctx.filter = `blur(${Math.max(1, Math.round(pad * 0.55))}px)`;
  }
  mctx.fillStyle = '#ffffff';
  mctx.strokeStyle = '#ffffff';

  if (shape === 'brush' && blur.points && blur.points.length > 0) {
    const brushWidth = Math.max(14, (blur.intensity * 1.6) * (drawW / 960));
    mctx.lineCap = 'round';
    mctx.lineJoin = 'round';
    mctx.lineWidth = brushWidth;
    buildShapePath(mctx, blur, rx, ry, rw, rh, px - drawX, py - drawY, drawW, drawH);
    if (blur.points.length === 1) {
      mctx.beginPath();
      mctx.arc(
        blur.points[0].x * drawW - (px - drawX),
        blur.points[0].y * drawH - (py - drawY),
        brushWidth / 2,
        0,
        Math.PI * 2
      );
      mctx.fill();
    } else {
      mctx.stroke();
    }
  } else {
    buildShapePath(mctx, blur, rx, ry, rw, rh, px, py);
    mctx.fill();
  }
  mctx.filter = 'none';
  mctx.restore();

  // 3. Apply mask via destination-in and blit onto target canvas
  pctx.save();
  pctx.globalCompositeOperation = 'destination-in';
  pctx.drawImage(maskCanvas, 0, 0);
  pctx.restore();

  ctx.drawImage(patchCanvas, px, py);
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.trim().split(/\s+/);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = words[0];

  for (let i = 1; i < words.length; i++) {
    const testLine = `${current} ${words[i]}`;
    if (ctx.measureText(testLine).width <= maxWidth) {
      current = testLine;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

/**
 * Pre-composites pages that have blur regions or exceed maxTextureWidth onto offscreen canvases.
 * Normal unblurred pages reference their loaded HTMLImageElement directly to avoid duplicating
 * gigabytes of VRAM/RAM textures across 40+ page chapters.
 */
export function buildBakedPageCache(
  pages: MangaPageItem[],
  imageCache: Map<string, HTMLImageElement>,
  maxTextureWidth = 2400
): Map<string, HTMLCanvasElement | HTMLImageElement> {
  const baked = new Map<string, HTMLCanvasElement | HTMLImageElement>();

  for (const page of pages) {
    const img = imageCache.get(page.url);
    if (!img || !img.complete || img.naturalWidth === 0) continue;

    const needsDownscale =
      img.naturalWidth > maxTextureWidth || img.naturalHeight > maxTextureWidth * 2;
    const needsBake = page.blurs.length > 0 || needsDownscale;

    if (!needsBake) {
      baked.set(page.url, img);
      continue;
    }

    const scale = needsDownscale
      ? Math.min(maxTextureWidth / img.naturalWidth, (maxTextureWidth * 2) / img.naturalHeight, 1)
      : 1;
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const cctx = c.getContext('2d');
    if (!cctx) {
      baked.set(page.url, img);
      continue;
    }

    cctx.imageSmoothingEnabled = true;
    cctx.imageSmoothingQuality = 'high';
    cctx.drawImage(img, 0, 0, c.width, c.height);
    for (const blur of page.blurs) {
      drawImageBlurRegion(cctx, img, blur, 0, 0, c.width, c.height);
    }
    baked.set(page.url, c);
  }

  return baked;
}

/**
 * Releases offscreen canvas backing stores created during export to free GPU/RAM immediately.
 */
export function releaseBakedPageCache(
  bakedCache: Map<string, HTMLCanvasElement | HTMLImageElement> | null | undefined
): void {
  if (bakedCache) {
    for (const val of bakedCache.values()) {
      if (val instanceof HTMLCanvasElement) {
        val.width = 0;
        val.height = 0;
      }
    }
    bakedCache.clear();
  }
  for (const scratch of [mosaicScratchCanvas, patchCanvas, maskCanvas]) {
    if (scratch) {
      scratch.width = 0;
      scratch.height = 0;
    }
  }
  mosaicScratchCanvas = null;
  patchCanvas = null;
  maskCanvas = null;
}

export function renderStageFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  time: number,
  pages: MangaPageItem[],
  windows: PageWindow[],
  cues: SubtitleCue[],
  settings: SpreadSettings,
  imageCache: Map<string, HTMLImageElement>,
  bakedCache?: Map<string, HTMLCanvasElement | HTMLImageElement>,
  fps = 30
): void {
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#050507';
  ctx.fillRect(0, 0, width, height);

  let anyWideVisible = false;
  const shutterStrength = settings.motionBlur ?? 1.0;
  const smoothScroll = settings.smoothScroll !== false;

  for (let i = 0; i < windows.length; i++) {
    const win = windows[i];
    const page = pages[win.pageIndex];
    if (!page) continue;

    const source = bakedCache?.get(page.url) ?? imageCache.get(page.url);
    if (!source) continue;

    const natW = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
    const natH = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
    if (natW === 0 || natH === 0) continue;
    if (source instanceof HTMLImageElement && !source.complete) continue;

    const { center, samples } = computeMotionBlurShutterSamples(
      win,
      time,
      width,
      height,
      natW,
      natH,
      page,
      {
        fps,
        strength: shutterStrength,
        smoothScroll,
      }
    );

    if (!center.visible) continue;
    if (win.slot === 'wide') anyWideVisible = true;

    ctx.save();
    ctx.beginPath();
    ctx.rect(center.clipX, center.clipY, center.clipW, center.clipH);
    ctx.clip();

    for (let sIdx = 0; sIdx < samples.length; sIdx++) {
      const s = samples[sIdx];
      const stf = s.transform;
      ctx.globalAlpha = stf.opacity * s.alpha;
      ctx.drawImage(source, stf.x, stf.y, stf.drawW, stf.drawH);

      if (!bakedCache && source instanceof HTMLImageElement) {
        for (const blur of page.blurs) {
          drawImageBlurRegion(ctx, source, blur, stf.x, stf.y, stf.drawW, stf.drawH);
        }
      }
    }

    ctx.restore();
  }

  if (!anyWideVisible && pages.length > 0) {
    ctx.fillStyle = '#18181b';
    ctx.fillRect(Math.round(width / 2) - 1, 0, 2, height);
  }

  if (settings.showColumnBadges && !anyWideVisible && pages.length > 0) {
    const scale = width / 1920;
    const fontSize = Math.round(18 * scale);
    ctx.font = `700 ${fontSize}px "Plus Jakarta Sans", sans-serif`;
    ctx.textBaseline = 'middle';

    ctx.fillStyle = 'rgba(9, 9, 11, 0.72)';
    drawRoundedRect(ctx, 18 * scale, 18 * scale, 210 * scale, 36 * scale, 8 * scale);
    ctx.fill();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.lineWidth = Math.max(1, scale);
    ctx.stroke();
    ctx.fillStyle = '#d4d4d8';
    ctx.textAlign = 'left';
    ctx.fillText('LEFT · Follower', 32 * scale, 36 * scale);

    ctx.fillStyle = 'rgba(9, 9, 11, 0.72)';
    drawRoundedRect(ctx, width - 228 * scale, 18 * scale, 210 * scale, 36 * scale, 8 * scale);
    ctx.fill();
    ctx.strokeStyle = 'rgba(220, 38, 38, 0.65)';
    ctx.stroke();
    ctx.fillStyle = '#fca5a5';
    ctx.textAlign = 'right';
    ctx.fillText('RIGHT · Reads First', width - 32 * scale, 36 * scale);
  }

  if (settings.showSubtitles && cues.length > 0) {
    const activeCue = getActiveCueAtTime(cues, time);
    if (activeCue) {
      const stylePreset = settings.subtitleStyle || 'box';
      const scale = height / 1080;
      const fontSize = Math.round(settings.subtitleFontSize * scale);
      const lineHeight = Math.round(fontSize * 1.48);
      const padX = Math.round(34 * scale);
      const padY = Math.round(16 * scale);
      const maxTextWidth = width * 0.78;

      ctx.font = activeCue.isRtl
        ? `900 ${fontSize}px "Cairo", "Plus Jakarta Sans", sans-serif`
        : `700 ${fontSize}px "Plus Jakarta Sans", sans-serif`;
      ctx.direction = activeCue.isRtl ? 'rtl' : 'ltr';
      ctx.textBaseline = 'middle';

      const lines = wrapTextLines(ctx, activeCue.text, maxTextWidth);
      const widestLine = lines.reduce(
        (max, line) => Math.max(max, ctx.measureText(line).width),
        0
      );

      const boxW = Math.min(width * 0.88, widestLine + padX * 2);
      const boxH = lines.length * lineHeight + padY * 2;
      const boxX = (width - boxW) / 2;
      const boxY = height - boxH - Math.round(height * 0.055);

      if (stylePreset === 'box' || stylePreset === 'karaoke') {
        ctx.fillStyle = stylePreset === 'karaoke' ? 'rgba(5, 5, 7, 0.72)' : 'rgba(5, 5, 7, 0.84)';
        drawRoundedRect(ctx, boxX, boxY, boxW, boxH, Math.round(14 * scale));
        ctx.fill();

        ctx.strokeStyle =
          stylePreset === 'karaoke' ? 'rgba(251, 191, 36, 0.28)' : 'rgba(255, 255, 255, 0.14)';
        ctx.lineWidth = Math.max(1, Math.round(1.5 * scale));
        ctx.stroke();
      }

      if (stylePreset === 'karaoke') {
        const karaokeLines = buildKaraokeLines(lines, activeCue.startSec, activeCue.endSec, time);
        const spaceW = ctx.measureText(' ').width;
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;

        karaokeLines.forEach((kLine, idx) => {
          const ly = boxY + padY + lineHeight * (idx + 0.5);
          if (kLine.tokens.length === 0) return;

          const tokenWidths = kLine.tokens.map((t) => ctx.measureText(t.word).width);
          const totalLineW =
            tokenWidths.reduce((s, w) => s + w, 0) +
            spaceW * Math.max(0, kLine.tokens.length - 1);

          let cursorX = activeCue.isRtl
            ? width / 2 + totalLineW / 2
            : width / 2 - totalLineW / 2;
          ctx.textAlign = activeCue.isRtl ? 'right' : 'left';

          kLine.tokens.forEach((tok, tIdx) => {
            const wWidth = tokenWidths[tIdx];
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.92)';
            ctx.lineWidth = Math.max(3, Math.round(fontSize * 0.14));
            ctx.shadowBlur = tok.isActive ? Math.round(10 * scale) : Math.round(4 * scale);
            ctx.shadowColor = tok.isActive ? 'rgba(251, 191, 36, 0.7)' : 'rgba(0, 0, 0, 0.85)';
            ctx.strokeText(tok.word, cursorX, ly);

            ctx.fillStyle = tok.isActive
              ? '#fbbf24'
              : tok.isSpoken
                ? '#ffffff'
                : '#d4d4d8';
            ctx.fillText(tok.word, cursorX, ly);

            if (activeCue.isRtl) {
              cursorX -= wWidth + spaceW;
            } else {
              cursorX += wWidth + spaceW;
            }
          });
        });
      } else {
        ctx.textAlign = 'center';
        ctx.lineJoin = 'round';
        ctx.miterLimit = 2;

        if (stylePreset === 'glow') {
          ctx.shadowColor = 'rgba(220, 38, 38, 0.88)';
          ctx.shadowBlur = Math.round(16 * scale);
          ctx.shadowOffsetY = 0;
        } else {
          ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
          ctx.shadowBlur = Math.round(6 * scale);
          ctx.shadowOffsetY = Math.round(2 * scale);
        }

        lines.forEach((line, idx) => {
          const ly = boxY + padY + lineHeight * (idx + 0.5);
          if (stylePreset === 'outline' || stylePreset === 'glow') {
            ctx.strokeStyle = 'rgba(0, 0, 0, 0.96)';
            ctx.lineWidth = Math.max(5, Math.round(fontSize * (stylePreset === 'outline' ? 0.2 : 0.16)));
            ctx.strokeText(line, width / 2, ly);
          }
          ctx.fillStyle = '#ffffff';
          ctx.fillText(line, width / 2, ly);
        });
      }

      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;
    }
  }

  ctx.restore();
}

/**
 * Renders a 1280x720 YouTube-ready thumbnail from a manga page with any active blur masks
 * applied, dramatic contrast scrim, and title overlay.
 */
export function renderYouTubeThumbnail(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  page: MangaPageItem,
  titleText: string,
  imageCache: Map<string, HTMLImageElement>
): void {
  ctx.save();
  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, width, height);

  const img = imageCache.get(page.url);
  if (img && img.complete && img.naturalWidth > 0) {
    const scale = Math.max(width / img.naturalWidth, height / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    const dx = (width - dw) / 2;
    const dy = (height - dh) * 0.25;
    ctx.drawImage(img, dx, dy, dw, dh);

    for (const blur of page.blurs) {
      drawImageBlurRegion(ctx, img, blur, dx, dy, dw, dh);
    }
  }

  // Dramatic vignette scrim
  const grad = ctx.createLinearGradient(0, height * 0.3, 0, height);
  grad.addColorStop(0, 'rgba(9, 9, 11, 0.12)');
  grad.addColorStop(0.65, 'rgba(9, 9, 11, 0.72)');
  grad.addColorStop(1, 'rgba(9, 9, 11, 0.95)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const isRtl = /[\u0600-\u06FF]/.test(titleText);
  ctx.font = isRtl
    ? '900 54px "Cairo", "Plus Jakarta Sans", sans-serif'
    : '800 52px "Outfit", "Plus Jakarta Sans", sans-serif';
  ctx.direction = isRtl ? 'rtl' : 'ltr';
  ctx.textAlign = isRtl ? 'right' : 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#ffffff';
  ctx.shadowColor = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur = 12;

  const lines = wrapTextLines(ctx, titleText, width - 110).slice(0, 2);
  const startY = height - 48 - (lines.length - 1) * 66;
  const barY = startY - 76;
  const barX = isRtl ? width - 54 - 96 : 54;

  ctx.save();
  ctx.shadowBlur = 0;
  ctx.fillStyle = '#dc2626';
  ctx.fillRect(barX, barY, 96, 6);
  ctx.restore();

  lines.forEach((line, idx) => {
    ctx.fillText(line, isRtl ? width - 54 : 54, startY + idx * 66);
  });

  ctx.restore();
}
