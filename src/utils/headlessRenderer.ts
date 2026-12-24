import {
  createCanvas,
  GlobalFonts,
  loadImage,
  type Canvas,
  type Image,
  type SKRSContext2D,
} from '@napi-rs/canvas';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type {
  BlurRegion,
  MangaPageItem,
  PageWindow,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';
import { computeMotionBlurShutterSamples, getActiveCueAtTime } from './timeline';
import { buildKaraokeLines } from './subtitleHelper';
import { buildMixedSfxTrackWavBytes } from './sfxSynth';

const execFileAsync = promisify(execFile);

let fontsRegistered = false;

export function ensureHeadlessFonts(): void {
  if (fontsRegistered) return;
  fontsRegistered = true;

  const fontCandidates: [string, string][] = [
    ['/usr/share/fonts/truetype/noto/NotoNaskhArabic-Bold.ttf', 'Noto Naskh Arabic'],
    ['/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf', 'Noto Sans'],
    ['/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', 'DejaVu Sans'],
  ];

  for (const [fontPath, alias] of fontCandidates) {
    if (fs.existsSync(fontPath)) {
      GlobalFonts.registerFromPath(fontPath, alias);
    }
  }
}

export async function probeAudioDurationSec(audioPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      audioPath,
    ]);
    const parsed = parseFloat(stdout.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  } catch {
    // Fallback to WAV header byteRate if ffprobe fails
  }

  const buf = fs.readFileSync(audioPath);
  if (buf.length > 44 && buf.toString('ascii', 0, 4) === 'RIFF') {
    const byteRate = buf.readUInt32LE(28);
    if (byteRate > 0) {
      return (buf.length - 44) / byteRate;
    }
  }
  throw new Error(`Unable to determine audio duration for: ${audioPath}`);
}

function drawRoundedRect(
  ctx: SKRSContext2D,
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

function wrapTextLines(ctx: SKRSContext2D, text: string, maxWidth: number): string[] {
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

function drawHeadlessBlurRegion(
  ctx: SKRSContext2D,
  img: Image,
  blur: BlurRegion,
  drawW: number,
  drawH: number
): void {
  const shape = blur.shape || 'rect';
  const feather = Math.max(0, blur.feather ?? 8);
  const pad = Math.ceil(feather * (drawW / 960));

  const rx = blur.x * drawW;
  const ry = blur.y * drawH;
  const rw = Math.max(6, blur.w * drawW);
  const rh = Math.max(6, blur.h * drawH);

  const px = Math.floor(rx - pad);
  const py = Math.floor(ry - pad);
  const pw = Math.max(4, Math.ceil(rw + pad * 2));
  const ph = Math.max(4, Math.ceil(rh + pad * 2));

  const patchCanvas = createCanvas(pw, ph);
  const maskCanvas = createCanvas(pw, ph);
  const pctx = patchCanvas.getContext('2d');
  const mctx = maskCanvas.getContext('2d');

  // 1. Draw censored pixels into patchCanvas
  if (blur.style === 'dark') {
    pctx.fillStyle = 'rgba(9, 9, 11, 0.96)';
    pctx.fillRect(0, 0, pw, ph);
  } else if (blur.style === 'mosaic') {
    const blockPx = Math.max(6, Math.round(blur.intensity * 1.4));
    const smallW = Math.max(2, Math.round(pw / blockPx));
    const smallH = Math.max(2, Math.round(ph / blockPx));
    const scratch = createCanvas(smallW, smallH);
    const sctx = scratch.getContext('2d');
    const sx = Math.max(0, (px / drawW) * img.width);
    const sy = Math.max(0, (py / drawH) * img.height);
    const sw = Math.max(1, (pw / drawW) * img.width);
    const sh = Math.max(1, (ph / drawH) * img.height);
    sctx.drawImage(img, sx, sy, sw, sh, 0, 0, smallW, smallH);

    pctx.imageSmoothingEnabled = false;
    pctx.drawImage(scratch, 0, 0, smallW, smallH, 0, 0, pw, ph);
    pctx.imageSmoothingEnabled = true;
  } else {
    const blurPx = Math.max(4, Math.round(blur.intensity * (drawW / 960)));
    pctx.save();
    pctx.filter = `blur(${blurPx}px)`;
    pctx.drawImage(img, -px, -py, drawW, drawH);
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
  mctx.beginPath();

  if (shape === 'ellipse') {
    mctx.ellipse(rx - px + rw / 2, ry - py + rh / 2, rw / 2, rh / 2, 0, 0, Math.PI * 2);
    mctx.fill();
  } else if (shape === 'brush' && blur.points && blur.points.length > 0) {
    const brushWidth = Math.max(14, blur.intensity * 1.6 * (drawW / 960));
    mctx.lineCap = 'round';
    mctx.lineJoin = 'round';
    mctx.lineWidth = brushWidth;
    if (blur.points.length === 1) {
      mctx.arc(blur.points[0].x * drawW - px, blur.points[0].y * drawH - py, brushWidth / 2, 0, Math.PI * 2);
      mctx.fill();
    } else {
      mctx.moveTo(blur.points[0].x * drawW - px, blur.points[0].y * drawH - py);
      for (let i = 1; i < blur.points.length; i++) {
        mctx.lineTo(blur.points[i].x * drawW - px, blur.points[i].y * drawH - py);
      }
      mctx.stroke();
    }
  } else {
    mctx.rect(rx - px, ry - py, rw, rh);
    mctx.fill();
  }

  mctx.filter = 'none';
  mctx.restore();

  // 3. Apply mask via destination-in and composite onto target page canvas
  pctx.save();
  pctx.globalCompositeOperation = 'destination-in';
  pctx.drawImage(maskCanvas, 0, 0);
  pctx.restore();

  ctx.drawImage(patchCanvas, px, py);
}

async function loadHeadlessImage(url: string): Promise<Image> {
  if (url.startsWith('data:image/svg+xml')) {
    const commaIdx = url.indexOf(',');
    const rawSvg = decodeURIComponent(url.slice(commaIdx + 1));
    return loadImage(Buffer.from(rawSvg, 'utf8'));
  }
  if (fs.existsSync(url)) {
    return loadImage(fs.readFileSync(url));
  }
  return loadImage(url);
}

export async function loadAndBakePages(
  pages: MangaPageItem[]
): Promise<Map<string, Canvas>> {
  const baked = new Map<string, Canvas>();

  for (const page of pages) {
    const img = await loadHeadlessImage(page.url);
    const w = img.width || page.width || 960;
    const h = img.height || page.height || 1358;
    const canvas = createCanvas(w, h);
    const cctx = canvas.getContext('2d');
    cctx.imageSmoothingEnabled = true;
    cctx.imageSmoothingQuality = 'high';
    cctx.drawImage(img, 0, 0, w, h);

    for (const blur of page.blurs) {
      drawHeadlessBlurRegion(cctx, img, blur, w, h);
    }

    baked.set(page.id, canvas);
  }

  return baked;
}

export function renderHeadlessStageFrame(
  ctx: SKRSContext2D,
  width: number,
  height: number,
  time: number,
  pages: MangaPageItem[],
  windows: PageWindow[],
  cues: SubtitleCue[],
  settings: SpreadSettings,
  bakedPages: Map<string, Canvas>,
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

    const source = bakedPages.get(page.id);
    if (!source) continue;

    const { center, samples } = computeMotionBlurShutterSamples(
      win,
      time,
      width,
      height,
      source.width,
      source.height,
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
    ctx.font = `bold ${fontSize}px "Noto Sans", "DejaVu Sans", sans-serif`;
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
        ? `bold ${fontSize}px "Noto Naskh Arabic", "Noto Sans", sans-serif`
        : `bold ${fontSize}px "Noto Sans", "DejaVu Sans", sans-serif`;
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

export async function renderHeadlessThumbnail(opts: {
  page: MangaPageItem;
  titleText: string;
  outPath: string;
  width?: number;
  height?: number;
}): Promise<string> {
  ensureHeadlessFonts();
  const width = opts.width ?? 1280;
  const height = opts.height ?? 720;

  const baked = await loadAndBakePages([opts.page]);
  const source = baked.get(opts.page.id);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, width, height);

  if (source) {
    const scale = Math.max(width / source.width, height / source.height);
    const dw = source.width * scale;
    const dh = source.height * scale;
    const dx = (width - dw) / 2;
    const dy = (height - dh) * 0.25;
    ctx.drawImage(source, dx, dy, dw, dh);
  }

  const grad = ctx.createLinearGradient(0, height * 0.3, 0, height);
  grad.addColorStop(0, 'rgba(9, 9, 11, 0.12)');
  grad.addColorStop(0.65, 'rgba(9, 9, 11, 0.72)');
  grad.addColorStop(1, 'rgba(9, 9, 11, 0.95)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  const isRtl = /[\u0600-\u06FF]/.test(opts.titleText);
  ctx.font = isRtl
    ? 'bold 52px "Noto Naskh Arabic", "Noto Sans", sans-serif'
    : 'bold 50px "Noto Sans", "DejaVu Sans", sans-serif';
  ctx.direction = isRtl ? 'rtl' : 'ltr';
  ctx.textAlign = isRtl ? 'right' : 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#ffffff';
  ctx.shadowColor = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur = 12;

  const lines = wrapTextLines(ctx, opts.titleText, width - 110).slice(0, 2);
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

  fs.mkdirSync(path.dirname(opts.outPath), { recursive: true });
  fs.writeFileSync(opts.outPath, canvas.encodeSync('jpeg', 90));
  return opts.outPath;
}

export function buildYouTubeFfmpegVideoArgs(
  width: number,
  fps: number,
  profile: 'youtube' | 'master' = 'youtube'
): string[] {
  const isHighFps = fps >= 50;
  const is1440p = width >= 2560;
  const is1080p = width >= 1920 && width < 2560;
  const level = is1440p ? '5.1' : '4.2';
  const gop = String(Math.max(24, Math.round(fps * 2)));

  if (profile === 'master') {
    const maxrate = is1440p ? (isHighFps ? '40M' : '28M') : is1080p ? (isHighFps ? '24M' : '18M') : isHighFps ? '14M' : '10M';
    const bufsize = is1440p ? (isHighFps ? '80M' : '56M') : is1080p ? (isHighFps ? '48M' : '36M') : isHighFps ? '28M' : '20M';
    return [
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-profile:v', 'high',
      '-level:v', level,
      '-crf', '17',
      '-maxrate', maxrate,
      '-bufsize', bufsize,
      '-bf', '2',
      '-flags', '+cgop',
      '-g', gop,
      '-colorspace', 'bt709',
      '-color_primaries', 'bt709',
      '-color_trc', 'bt709',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
    ];
  }

  // Official YouTube SDR recommended H.264 settings:
  // High Profile + 2 consecutive B-frames + Closed GOP (2s) + BT.709 color + +faststart
  // CRF 20 with bitrate cap produces ~250-450 MB for 15-min 1080p30 manga storytelling cleanly.
  const maxrate = is1440p ? (isHighFps ? '28M' : '18M') : is1080p ? (isHighFps ? '15M' : '10M') : isHighFps ? '9M' : '6M';
  const bufsize = is1440p ? (isHighFps ? '56M' : '36M') : is1080p ? (isHighFps ? '30M' : '20M') : isHighFps ? '18M' : '12M';

  return [
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-profile:v', 'high',
    '-level:v', level,
    '-crf', '20',
    '-maxrate', maxrate,
    '-bufsize', bufsize,
    '-bf', '2',
    '-flags', '+cgop',
    '-g', gop,
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
  ];
}

export function buildFfmpegAudioMixArgs(opts: {
  audioPath?: string;
  bgmPath?: string;
  bgmVolume?: number;
  autoDuck?: boolean;
  bgmFadeInSec?: number;
  bgmFadeOutSec?: number;
  sfxPath?: string;
  durationSec: number;
}): { inputArgs: string[]; outputArgs: string[] } {
  const hasVo = Boolean(opts.audioPath && fs.existsSync(opts.audioPath));
  const hasBgm = Boolean(opts.bgmPath && fs.existsSync(opts.bgmPath));
  const hasSfx = Boolean(opts.sfxPath && fs.existsSync(opts.sfxPath));
  const bgmVol = Math.max(0.02, Math.min(1, opts.bgmVolume ?? 0.35));
  const autoDuck = opts.autoDuck !== false;
  const totalDurNum = Math.max(0.1, opts.durationSec);
  const dur = totalDurNum.toFixed(3);

  const fadeIn = Math.max(0, Math.min(totalDurNum * 0.45, opts.bgmFadeInSec ?? 0));
  const fadeOut = Math.max(0, Math.min(totalDurNum * 0.45, opts.bgmFadeOutSec ?? 0));
  const bgmFades: string[] = [];
  if (fadeIn > 0.05) {
    bgmFades.push(`afade=t=in:st=0:d=${fadeIn.toFixed(2)}`);
  }
  if (fadeOut > 0.05) {
    const st = Math.max(0, totalDurNum - fadeOut);
    bgmFades.push(`afade=t=out:st=${st.toFixed(2)}:d=${fadeOut.toFixed(2)}`);
  }
  const bgmFadeSuffix = bgmFades.length > 0 ? `,${bgmFades.join(',')}` : '';

  const inputArgs: string[] = [];
  let nextIdx = 1; // 0 is always video
  let voIdx: number | null = null;
  let bgmIdx: number | null = null;
  let sfxIdx: number | null = null;

  if (hasVo && opts.audioPath) {
    inputArgs.push('-i', opts.audioPath);
    voIdx = nextIdx++;
  }
  if (hasBgm && opts.bgmPath) {
    inputArgs.push('-stream_loop', '-1', '-i', opts.bgmPath);
    bgmIdx = nextIdx++;
  }
  if (hasSfx && opts.sfxPath) {
    inputArgs.push('-i', opts.sfxPath);
    sfxIdx = nextIdx++;
  }

  if (voIdx === null && bgmIdx === null && sfxIdx === null) {
    return { inputArgs: [], outputArgs: [] };
  }

  const filters: string[] = [];
  const mixLabels: string[] = [];

  if (voIdx !== null && bgmIdx !== null) {
    if (autoDuck) {
      filters.push(
        `[${voIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asplit=2[vo_sc][vo_mix]`,
        `[${bgmIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${bgmVol},atrim=0:${dur}${bgmFadeSuffix}[bgm]`,
        `[bgm][vo_sc]sidechaincompress=threshold=0.02:ratio=6:attack=40:release=350[bgm_ducked]`
      );
      mixLabels.push('[vo_mix]', '[bgm_ducked]');
    } else {
      filters.push(
        `[${voIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[vo_mix]`,
        `[${bgmIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${bgmVol},atrim=0:${dur}${bgmFadeSuffix}[bgm]`
      );
      mixLabels.push('[vo_mix]', '[bgm]');
    }
  } else if (voIdx !== null) {
    if (sfxIdx === null) {
      return {
        inputArgs,
        outputArgs: ['-map', '0:v:0', '-map', `${voIdx}:a:0`, '-c:a', 'aac', '-b:a', '192k', '-shortest'],
      };
    }
    filters.push(`[${voIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[vo_mix]`);
    mixLabels.push('[vo_mix]');
  } else if (bgmIdx !== null) {
    filters.push(
      `[${bgmIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=${bgmVol},atrim=0:${dur}${bgmFadeSuffix}[bgm]`
    );
    mixLabels.push('[bgm]');
  }

  if (sfxIdx !== null) {
    filters.push(
      `[${sfxIdx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=0:${dur}[sfx]`
    );
    mixLabels.push('[sfx]');
  }

  let outLabel = mixLabels[0];
  if (mixLabels.length > 1) {
    filters.push(
      `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=0:normalize=0[aout]`
    );
    outLabel = '[aout]';
  }

  return {
    inputArgs,
    outputArgs: [
      '-filter_complex',
      filters.join(';'),
      '-map',
      '0:v:0',
      '-map',
      outLabel,
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-t',
      dur,
    ],
  };
}

export interface HeadlessRenderParams {
  pages: MangaPageItem[];
  windows: PageWindow[];
  cues: SubtitleCue[];
  settings: SpreadSettings;
  audioPath?: string;
  bgmPath?: string;
  bgmVolume?: number;
  autoDuck?: boolean;
  workers?: number;
  startFrame?: number;
  endFrame?: number;
  noAudio?: boolean;
  outPath: string;
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  onProgress?: (frame: number, totalFrames: number) => void;
}

export async function renderHeadlessMp4(params: HeadlessRenderParams): Promise<{
  outPath: string;
  totalFrames: number;
  sizeBytes: number;
}> {
  ensureHeadlessFonts();

  const {
    pages,
    windows,
    cues,
    settings,
    audioPath,
    bgmPath,
    bgmVolume = 0.35,
    autoDuck = true,
    workers = 1,
    startFrame,
    endFrame,
    noAudio = false,
    outPath,
    width,
    height,
    fps,
    durationSec,
    onProgress,
  } = params;

  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));

  // Multi-worker chunked parallel render + concat + sidechain audio mix
  if (workers > 1 && startFrame === undefined && endFrame === undefined && totalFrames >= workers * 2) {
    const tmpDir = path.join('/tmp', `komacut_parallel_${crypto.randomUUID()}`);
    fs.mkdirSync(tmpDir, { recursive: true });

    try {
      const jobJsonPath = path.join(tmpDir, 'job.json');
      fs.writeFileSync(
        jobJsonPath,
        JSON.stringify({ pages, windows, cues, settings, width, height, fps, durationSec }),
        'utf8'
      );

      const framesPerWorker = Math.ceil(totalFrames / workers);
      const chunkPaths: string[] = [];
      const tsxBin = path.resolve('node_modules/.bin/tsx');
      const cliEntry = path.resolve('cli.ts');

      const workerPromises: Promise<void>[] = [];
      for (let w = 0; w < workers; w++) {
        const sFrame = w * framesPerWorker;
        const eFrame = Math.min(totalFrames, (w + 1) * framesPerWorker);
        if (sFrame >= eFrame) break;

        const chunkPath = path.join(tmpDir, `chunk_${String(w).padStart(2, '0')}.mp4`);
        chunkPaths.push(chunkPath);

        workerPromises.push(
          new Promise<void>((resolve, reject) => {
            const proc = spawn(
              fs.existsSync(tsxBin) ? tsxBin : 'npx',
              fs.existsSync(tsxBin)
                ? [cliEntry, '--internal-chunk', jobJsonPath, String(sFrame), String(eFrame), chunkPath]
                : ['tsx', cliEntry, '--internal-chunk', jobJsonPath, String(sFrame), String(eFrame), chunkPath],
              { stdio: ['ignore', 'ignore', 'pipe'] }
            );
            let errText = '';
            proc.stderr.on('data', (d) => {
              errText += d.toString();
            });
            proc.on('error', reject);
            proc.on('close', (code) => {
              if (code === 0) resolve();
              else reject(new Error(`Worker ${w} exited ${code}: ${errText.slice(-400)}`));
            });
          })
        );
      }

      await Promise.all(workerPromises);
      if (onProgress) onProgress(totalFrames, totalFrames);

      const concatListPath = path.join(tmpDir, 'concat.txt');
      fs.writeFileSync(
        concatListPath,
        chunkPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
        'utf8'
      );

      let sfxTmpPath: string | undefined;
      if (!noAudio && settings.pageTurnSfx && settings.pageTurnSfx !== 'none') {
        const sfxBytes = buildMixedSfxTrackWavBytes(
          settings.pageTurnSfx,
          settings.pageTurnSfxVolume ?? 0.35,
          windows,
          durationSec
        );
        if (sfxBytes) {
          sfxTmpPath = path.join(tmpDir, 'sfx_track.wav');
          fs.writeFileSync(sfxTmpPath, sfxBytes);
        }
      }

      const audioMix = noAudio
        ? { inputArgs: [], outputArgs: [] }
        : buildFfmpegAudioMixArgs({
            audioPath,
            bgmPath,
            bgmVolume,
            autoDuck,
            bgmFadeInSec: settings.bgmFadeInSec,
            bgmFadeOutSec: settings.bgmFadeOutSec,
            sfxPath: sfxTmpPath,
            durationSec,
          });

      const mergeArgs = [
        '-y',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        ...audioMix.inputArgs,
        '-c:v',
        'copy',
        ...audioMix.outputArgs,
        '-movflags',
        '+faststart',
        outPath,
      ];

      await execFileAsync('ffmpeg', mergeArgs, { maxBuffer: 1024 * 1024 * 10 });
      const stat = fs.statSync(outPath);
      return { outPath, totalFrames, sizeBytes: stat.size };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const sFrame = Math.max(0, startFrame ?? 0);
  const eFrame = Math.min(totalFrames, endFrame ?? totalFrames);
  const bakedPages = await loadAndBakePages(pages);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  let singleSfxPath: string | undefined;
  if (!noAudio && settings.pageTurnSfx && settings.pageTurnSfx !== 'none') {
    const sfxBytes = buildMixedSfxTrackWavBytes(
      settings.pageTurnSfx,
      settings.pageTurnSfxVolume ?? 0.35,
      windows,
      durationSec
    );
    if (sfxBytes) {
      singleSfxPath = path.join('/tmp', `komacut_sfx_${crypto.randomUUID()}.wav`);
      fs.writeFileSync(singleSfxPath, sfxBytes);
    }
  }

  try {
    const audioMix = noAudio
      ? { inputArgs: [], outputArgs: [] }
      : buildFfmpegAudioMixArgs({
          audioPath,
          bgmPath,
          bgmVolume,
          autoDuck,
          bgmFadeInSec: settings.bgmFadeInSec,
          bgmFadeOutSec: settings.bgmFadeOutSec,
          sfxPath: singleSfxPath,
          durationSec,
        });

  const ffmpegArgs: string[] = [
    '-y',
    '-f',
    'image2pipe',
    '-vcodec',
    'mjpeg',
    '-framerate',
    String(fps),
    '-i',
    '-',
    ...audioMix.inputArgs,
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '18',
    '-g',
    String(fps * 2),
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    ...audioMix.outputArgs,
    outPath,
  ];

  const ffmpegProc = spawn('ffmpeg', ffmpegArgs, {
    stdio: ['pipe', 'ignore', 'pipe'],
  });

  let ffmpegStderr = '';
  ffmpegProc.stderr.on('data', (chunk) => {
    ffmpegStderr += chunk.toString();
  });

  const procExit = new Promise<void>((resolve, reject) => {
    ffmpegProc.on('error', reject);
    ffmpegProc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}: ${ffmpegStderr.slice(-600)}`));
    });
  });

  for (let i = sFrame; i < eFrame; i++) {
    const t = i / fps;
    renderHeadlessStageFrame(ctx, width, height, t, pages, windows, cues, settings, bakedPages, fps);
    const jpegBuf = canvas.encodeSync('jpeg', 90);

    const ok = ffmpegProc.stdin.write(jpegBuf);
    if (!ok) {
      await new Promise<void>((res) => ffmpegProc.stdin.once('drain', res));
    }

    if (onProgress && ((i - sFrame) % 15 === 0 || i === eFrame - 1)) {
      onProgress(i + 1, totalFrames);
    }
  }

  ffmpegProc.stdin.end();
  await procExit;

  const stat = fs.statSync(outPath);
  return {
    outPath,
    totalFrames: eFrame - sFrame,
    sizeBytes: stat.size,
  };
  } finally {
    if (singleSfxPath && fs.existsSync(singleSfxPath)) {
      fs.rmSync(singleSfxPath, { force: true });
    }
  }
}

export async function probeMediaHasAudioAndDuration(
  filePath: string
): Promise<{ hasAudio: boolean; durationSec: number }> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type:format=duration',
      '-of',
      'json',
      filePath,
    ]);
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{ codec_type?: string }>;
      format?: { duration?: string };
    };
    const hasAudio = Boolean(parsed.streams?.some((s) => s.codec_type === 'audio'));
    const dur = parseFloat(parsed.format?.duration || '0');
    return {
      hasAudio,
      durationSec: Number.isFinite(dur) && dur > 0 ? dur : 0,
    };
  } catch {
    return { hasAudio: false, durationSec: 0 };
  }
}

export async function renderTitleCardSegment(opts: {
  title: string;
  subtitle?: string;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  variant: 'intro' | 'outro';
  outPath: string;
}): Promise<void> {
  ensureHeadlessFonts();
  const { title, subtitle = '', width, height, fps, variant, outPath } = opts;
  const dur = Math.max(1, Math.min(10, opts.durationSec));

  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');

  // Atmospheric dark editorial backdrop with subtle crimson accent
  ctx.fillStyle = '#070709';
  ctx.fillRect(0, 0, width, height);

  const radial = ctx.createRadialGradient(
    width * 0.5,
    height * 0.45,
    width * 0.05,
    width * 0.5,
    height * 0.5,
    width * 0.65
  );
  radial.addColorStop(0, variant === 'intro' ? 'rgba(153, 27, 27, 0.24)' : 'rgba(63, 63, 70, 0.22)');
  radial.addColorStop(1, 'rgba(5, 5, 7, 0.96)');
  ctx.fillStyle = radial;
  ctx.fillRect(0, 0, width, height);

  const scale = height / 1080;
  // Subtle geometric editorial rule lines
  ctx.strokeStyle = 'rgba(220, 38, 38, 0.55)';
  ctx.lineWidth = Math.max(2, Math.round(3 * scale));
  const barW = Math.round(140 * scale);
  ctx.beginPath();
  ctx.moveTo(width / 2 - barW / 2, height * 0.36);
  ctx.lineTo(width / 2 + barW / 2, height * 0.36);
  ctx.stroke();

  const isRtlTitle = /[\u0600-\u06FF]/.test(title);
  const titleFontSize = Math.round(64 * scale);
  ctx.font = isRtlTitle
    ? `bold ${titleFontSize}px "Noto Naskh Arabic", "Noto Sans", sans-serif`
    : `bold ${titleFontSize}px "Noto Sans", "DejaVu Sans", sans-serif`;
  ctx.direction = isRtlTitle ? 'rtl' : 'ltr';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#f4f4f5';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.9)';
  ctx.shadowBlur = Math.round(14 * scale);

  const lines = wrapTextLines(ctx, title || 'Manga Chapter', width * 0.78).slice(0, 3);
  const lineH = Math.round(titleFontSize * 1.38);
  const startY = height * 0.49 - ((lines.length - 1) * lineH) / 2;
  lines.forEach((line, idx) => {
    ctx.fillText(line, width / 2, startY + idx * lineH);
  });

  if (subtitle.trim()) {
    const isRtlSub = /[\u0600-\u06FF]/.test(subtitle);
    const subSize = Math.round(30 * scale);
    ctx.shadowBlur = Math.round(6 * scale);
    ctx.font = isRtlSub
      ? `bold ${subSize}px "Noto Naskh Arabic", "Noto Sans", sans-serif`
      : `600 ${subSize}px "Noto Sans", "DejaVu Sans", sans-serif`;
    ctx.direction = isRtlSub ? 'rtl' : 'ltr';
    ctx.fillStyle = '#a1a1aa';
    ctx.fillText(subtitle.trim(), width / 2, startY + lines.length * lineH + Math.round(28 * scale));
  }

  ctx.shadowBlur = 0;

  const imgPath = `${outPath}.png`;
  fs.writeFileSync(imgPath, canvas.encodeSync('png'));

  try {
    const fadeDur = Math.min(0.45, dur * 0.25).toFixed(2);
    const fadeOutStart = Math.max(0.1, dur - Number(fadeDur)).toFixed(2);
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-loop',
        '1',
        '-i',
        imgPath,
        '-f',
        'lavfi',
        '-i',
        'anullsrc=r=48000:cl=stereo',
        '-t',
        dur.toFixed(2),
        '-vf',
        `scale=${width}:${height},fps=${fps},format=yuv420p,fade=t=in:st=0:d=${fadeDur},fade=t=out:st=${fadeOutStart}:d=${fadeDur}`,
        '-c:v',
        'libx264',
        '-preset',
        'fast',
        '-crf',
        '18',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        outPath,
      ],
      { maxBuffer: 1024 * 1024 * 10 }
    );
  } finally {
    if (fs.existsSync(imgPath)) fs.rmSync(imgPath, { force: true });
  }
}

export async function mergeChapterSegmentsWithFfmpeg(opts: {
  segmentPaths: string[];
  width: number;
  height: number;
  fps: number;
  fadeAudio?: boolean;
  outPath: string;
}): Promise<{ durationSec: number; sizeBytes: number }> {
  const { segmentPaths, width, height, fps, fadeAudio = true, outPath } = opts;
  if (segmentPaths.length === 0) {
    throw new Error('No video segments provided for chapter merge.');
  }

  const probes = await Promise.all(segmentPaths.map((p) => probeMediaHasAudioAndDuration(p)));
  const totalDur = probes.reduce((sum, p) => sum + p.durationSec, 0);

  const inputArgs: string[] = [];
  const filterParts: string[] = [];
  const concatInputs: string[] = [];

  segmentPaths.forEach((segPath, idx) => {
    inputArgs.push('-i', segPath);
    filterParts.push(
      `[${idx}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps},format=yuv420p[v${idx}]`
    );
    if (probes[idx].hasAudio) {
      filterParts.push(
        `[${idx}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a${idx}]`
      );
    } else {
      const segDur = Math.max(0.5, probes[idx].durationSec || 5).toFixed(3);
      filterParts.push(`anullsrc=r=48000:cl=stereo,atrim=0:${segDur}[a${idx}]`);
    }
    concatInputs.push(`[v${idx}][a${idx}]`);
  });

  const fadeFilter =
    fadeAudio && totalDur > 4
      ? `;[aout]afade=t=in:st=0:d=1.20,afade=t=out:st=${Math.max(1.2, totalDur - 2.2).toFixed(2)}:d=2.20[afinal]`
      : '';
  const finalAudioMap = fadeFilter ? '[afinal]' : '[aout]';

  const filterComplex =
    filterParts.join(';') +
    `;${concatInputs.join('')}concat=n=${segmentPaths.length}:v=1:a=1[vout][aout]` +
    fadeFilter;

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      ...inputArgs,
      '-filter_complex',
      filterComplex,
      '-map',
      '[vout]',
      '-map',
      finalAudioMap,
      ...buildYouTubeFfmpegVideoArgs(width, fps, 'youtube'),
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      outPath,
    ],
    { maxBuffer: 1024 * 1024 * 20 }
  );

  const outProbe = await probeMediaHasAudioAndDuration(outPath);
  const stat = fs.statSync(outPath);
  return {
    durationSec: outProbe.durationSec || totalDur,
    sizeBytes: stat.size,
  };
}
