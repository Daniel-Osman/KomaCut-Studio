import { GoogleGenAI, Type } from '@google/genai';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import type { MangaPageItem, SpreadSettings, SubtitleCue } from '../types/manga';
import { ensureHeadlessFonts } from './headlessRenderer';
import { formatTimecode } from './parsers';
import type {
  VideoCritiqueIssue,
  VideoCritiquePatch,
  VideoWatchReport,
} from './videoCriticCore';

const execFileAsync = promisify(execFile);

export interface VideoStreamMeta {
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  sizeBytes: number;
}

export interface KeyframeSample {
  timestampSec: number;
  base64: string;
}

export interface ExtractedVideoVisuals {
  meta: VideoStreamMeta;
  contactSheetBuffer: Buffer;
  contactSheetDataUrl: string;
  keyframes: KeyframeSample[];
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured in environment.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export async function inspectRenderedVideoMeta(videoPath: string): Promise<VideoStreamMeta> {
  const resolved = path.resolve(videoPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Rendered video not found: ${videoPath}`);
  }
  const stat = fs.statSync(resolved);

  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-show_format',
    '-show_streams',
    '-of',
    'json',
    resolved,
  ]);

  const parsed = JSON.parse(stdout || '{}') as {
    format?: { duration?: string };
    streams?: {
      codec_type?: string;
      codec_name?: string;
      width?: number;
      height?: number;
      avg_frame_rate?: string;
    }[];
  };

  const streams = parsed.streams || [];
  const vStream = streams.find((s) => s.codec_type === 'video');
  const aStream = streams.find((s) => s.codec_type === 'audio');

  let fps = 30;
  if (vStream?.avg_frame_rate && vStream.avg_frame_rate.includes('/')) {
    const [num, den] = vStream.avg_frame_rate.split('/').map(Number);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      fps = Number((num / den).toFixed(2));
    }
  }

  const durationSec = Math.max(0.1, Number(parsed.format?.duration || 0) || 0);

  return {
    durationSec,
    width: vStream?.width || 1920,
    height: vStream?.height || 1080,
    fps,
    hasVideo: Boolean(vStream),
    hasAudio: Boolean(aStream),
    videoCodec: vStream?.codec_name || null,
    audioCodec: aStream?.codec_name || null,
    sizeBytes: stat.size,
  };
}

export async function extractVideoVisuals(
  videoPath: string,
  maxFrames = 6
): Promise<ExtractedVideoVisuals> {
  ensureHeadlessFonts();
  const resolved = path.resolve(videoPath);
  const meta = await inspectRenderedVideoMeta(resolved);

  const count = Math.max(2, Math.min(12, maxFrames));
  const tmpDir = path.join('/tmp', `komacut_watch_${crypto.randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  const keyframes: KeyframeSample[] = [];
  try {
    const dur = Math.max(0.5, meta.durationSec);
    const step = dur / count;

    for (let i = 0; i < count; i++) {
      const ts = Number(Math.min(dur - 0.12, Math.max(0.05, step * (i + 0.45))).toFixed(2));
      const framePath = path.join(tmpDir, `kf_${i}.jpg`);
      await execFileAsync('ffmpeg', [
        '-y',
        '-ss',
        String(ts),
        '-i',
        resolved,
        '-frames:v',
        '1',
        '-vf',
        'scale=640:-2',
        '-q:v',
        '3',
        framePath,
      ]);

      if (fs.existsSync(framePath)) {
        const buf = fs.readFileSync(framePath);
        keyframes.push({ timestampSec: ts, base64: buf.toString('base64') });
      }
    }

    // Build labeled grid contact sheet with @napi-rs/canvas
    const cols = keyframes.length <= 4 ? 2 : 3;
    const rows = Math.ceil(Math.max(1, keyframes.length) / cols);
    const tileW = 480;
    const tileH = 270;
    const pad = 12;
    const sheetW = cols * tileW + (cols + 1) * pad;
    const sheetH = rows * tileH + (rows + 1) * pad;

    const sheet = createCanvas(sheetW, sheetH);
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, sheetW, sheetH);

    for (let i = 0; i < keyframes.length; i++) {
      const kf = keyframes[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const tx = pad + col * (tileW + pad);
      const ty = pad + row * (tileH + pad);

      const img = await loadImage(Buffer.from(kf.base64, 'base64'));
      ctx.drawImage(img, tx, ty, tileW, tileH);

      ctx.strokeStyle = '#27272a';
      ctx.lineWidth = 2;
      ctx.strokeRect(tx, ty, tileW, tileH);

      // Crisp timestamp badge on top-left of tile
      ctx.fillStyle = 'rgba(9, 9, 11, 0.85)';
      ctx.fillRect(tx + 8, ty + 8, 126, 26);
      ctx.strokeStyle = 'rgba(220, 38, 38, 0.7)';
      ctx.lineWidth = 1;
      ctx.strokeRect(tx + 8, ty + 8, 126, 26);

      ctx.fillStyle = '#f4f4f5';
      ctx.font = 'bold 13px "Noto Sans", "DejaVu Sans", monospace';
      ctx.textBaseline = 'middle';
      ctx.fillText(`#${i + 1} · ${formatTimecode(kf.timestampSec)}`, tx + 15, ty + 21);
    }

    const contactSheetBuffer = sheet.encodeSync('jpeg', 86);
    const contactSheetDataUrl = `data:image/jpeg;base64,${contactSheetBuffer.toString('base64')}`;

    return {
      meta,
      contactSheetBuffer,
      contactSheetDataUrl,
      keyframes,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function prepareWatchableMp4Payload(
  videoPath: string,
  sizeBytes: number
): Promise<{ mp4Base64: string; cleanupPath?: string }> {
  const MAX_INLINE_BYTES = 1.5 * 1024 * 1024;
  if (sizeBytes <= MAX_INLINE_BYTES) {
    return { mp4Base64: fs.readFileSync(videoPath).toString('base64') };
  }

  // Downscale cleanly to a fast lightweight review proxy preserving continuous motion + full audio
  const proxyPath = path.join('/tmp', `komacut_proxy_${crypto.randomUUID()}.mp4`);
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i',
      videoPath,
      '-vf',
      'scale=640:360',
      '-r',
      '8',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '28',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      '-movflags',
      '+faststart',
      proxyPath,
    ],
    { maxBuffer: 1024 * 1024 * 10 }
  );

  return {
    mp4Base64: fs.readFileSync(proxyPath).toString('base64'),
    cleanupPath: proxyPath,
  };
}

export async function watchAndCritiqueVideo(opts: {
  videoPath: string;
  pages: MangaPageItem[];
  cues: SubtitleCue[];
  settings: SpreadSettings;
  scriptRaw?: string;
  targetScore?: number;
  maxFrames?: number;
  skipAi?: boolean;
}): Promise<{
  report: VideoWatchReport;
  visuals: ExtractedVideoVisuals;
}> {
  const targetScore = opts.targetScore ?? 85;
  const visuals = await extractVideoVisuals(opts.videoPath, opts.maxFrames ?? 6);
  const { meta, contactSheetBuffer, contactSheetDataUrl } = visuals;

  if (opts.skipAi) {
    const basicIssues: VideoCritiqueIssue[] = [];
    if (!meta.hasAudio && opts.cues.length > 0) {
      basicIssues.push({
        timestampSec: 0,
        severity: 'high',
        category: 'audio-ducking',
        description: 'Rendered MP4 has no audio track despite narration cues being configured.',
        fixAction: 'Verify voice-over audio path before re-rendering.',
      });
    }
    return {
      visuals,
      report: {
        overallScore: basicIssues.length === 0 ? 90 : 50,
        passed: basicIssues.length === 0,
        summary: `Stream inspection complete (${meta.width}x${meta.height}, ${meta.durationSec.toFixed(
          2
        )}s, audio=${meta.hasAudio ? meta.audioCodec : 'none'}).`,
        videoDurationSec: Number(meta.durationSec.toFixed(2)),
        issues: basicIssues,
        patches: {},
        contactSheetDataUrl,
      },
    };
  }

  const ai = getGeminiClient();
  const payload = await prepareWatchableMp4Payload(path.resolve(opts.videoPath), meta.sizeBytes);

  try {
    const projectSummary = {
      videoDurationSec: Number(meta.durationSec.toFixed(2)),
      resolution: `${meta.width}x${meta.height}`,
      hasAudio: meta.hasAudio,
      settings: {
        staggerDelay: opts.settings.staggerDelay,
        transDuration: opts.settings.transDuration,
        subtitleFontSize: opts.settings.subtitleFontSize,
        autoWideSpreads: opts.settings.autoWideSpreads,
      },
      pages: opts.pages.map((p, idx) => ({
        pageNumber: idx + 1,
        name: p.name,
        dimensions: `${p.width}x${p.height}`,
        spreadMode: p.spreadMode,
        cameraPreset: p.cameraPreset ?? 'scroll',
        existingBlurCount: p.blurs.length,
        existingBlurs: p.blurs.map((b) => ({
          x: b.x,
          y: b.y,
          w: b.w,
          h: b.h,
          label: b.label || '',
        })),
      })),
      cues: opts.cues.map((c) => ({
        id: c.id,
        pageNumber: c.pageNumber,
        startSec: c.startSec,
        endSec: c.endSec,
        text: c.text,
      })),
    };

    const prompt = `Watch the full rendered manga storytelling video (both visuals and spoken voice-over/music audio) and inspect the attached labeled frame contact sheet.
Compare what you actually see and hear against the current KomaCut project configuration below:

${JSON.stringify(projectSummary, null, 2)}

Evaluate carefully for real defects that would make a YouTube viewer or creator stop watching:
1. Audio-to-subtitle sync: Do burned-in subtitles appear/disappear cleanly when each line is actually spoken in the voice-over? If any cue is early/late/too short, provide exact corrected startSec/endSec in patches.cueUpdates using the exact cue "id".
2. Subtitle readability & sizing: Are subtitles too small, clipped, or wrapping excessively? If so, adjust settingsUpdates.subtitleFontSize (24..52).
3. Manga reading pace & camera framing: Are vertical scrolls or spread transitions too jarring/fast/slow, or would a dramatic page benefit from cameraPreset ('scroll' | 'zoom-in' | 'hold-panel' | 'climax-shake') or spreadMode ('auto' | 'two-column' | 'wide')?
4. YouTube safety / missed nudity or extreme gore: Do you see ANY unblurred nudity or extreme graphic gore on a page? If so, provide normalized [x, y, w, h] coordinates (0..1 relative to the source manga page) in pageUpdates.addBlurs.
5. Audio balance / missing audio: Flag any missing voice-over or BGM drowning out narration.

Important rules:
- Only propose patches that fix genuine observed defects or noticeably improve sync/readability. Do NOT invent fake problems if the video is already well-synced and clean!
- Keep cueUpdates monotonically increasing and non-overlapping within [0, ${meta.durationSec.toFixed(
      2
    )}].
- Score honestly from 0 to 100 (passed = true if overallScore >= ${targetScore} and zero high severity issues).`;

    const generateWithRetry = async () => {
      const delays = [1200];
      let lastErr: unknown;
      for (let attempt = 0; attempt <= delays.length; attempt++) {
        try {
          return await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: {
              parts: [
                {
                  inlineData: {
                    mimeType: 'video/mp4',
                    data: payload.mp4Base64,
                  },
                },
                {
                  inlineData: {
                    mimeType: 'image/jpeg',
                    data: contactSheetBuffer.toString('base64'),
                  },
                },
                { text: prompt },
              ],
            },
            config: {
              systemInstruction:
                'You are an autonomous QA video director and editor for KomaCut Studio. Watch the rendered video carefully, hear the voice-over, detect real sync/visual/safety/pacing issues, and return precise machine-applicable JSON patches.',
              responseMimeType: 'application/json',
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  overallScore: { type: Type.NUMBER, description: 'Quality score 0..100' },
                  summary: {
                    type: Type.STRING,
                    description: 'Concise assessment of the rendered video',
                  },
                  issues: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        timestampSec: { type: Type.NUMBER },
                        severity: { type: Type.STRING, description: 'high | medium | low' },
                        category: {
                          type: Type.STRING,
                          description:
                            'subtitle-sync | subtitle-readability | pacing-scroll | uncensored-region | layout-crop | audio-ducking | other',
                        },
                        pageNumber: { type: Type.INTEGER },
                        cueId: { type: Type.STRING },
                        description: { type: Type.STRING },
                        fixAction: { type: Type.STRING },
                      },
                      required: ['timestampSec', 'severity', 'category', 'description', 'fixAction'],
                    },
                  },
                  patches: {
                    type: Type.OBJECT,
                    properties: {
                      cueUpdates: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            id: { type: Type.STRING },
                            startSec: { type: Type.NUMBER },
                            endSec: { type: Type.NUMBER },
                            text: { type: Type.STRING },
                          },
                          required: ['id'],
                        },
                      },
                      pageUpdates: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            pageNumber: { type: Type.INTEGER },
                            cameraPreset: { type: Type.STRING },
                            spreadMode: { type: Type.STRING },
                            addBlurs: {
                              type: Type.ARRAY,
                              items: {
                                type: Type.OBJECT,
                                properties: {
                                  x: { type: Type.NUMBER },
                                  y: { type: Type.NUMBER },
                                  w: { type: Type.NUMBER },
                                  h: { type: Type.NUMBER },
                                  style: { type: Type.STRING },
                                  label: { type: Type.STRING },
                                },
                                required: ['x', 'y', 'w', 'h'],
                              },
                            },
                          },
                          required: ['pageNumber'],
                        },
                      },
                      settingsUpdates: {
                        type: Type.OBJECT,
                        properties: {
                          staggerDelay: { type: Type.NUMBER },
                          transDuration: { type: Type.NUMBER },
                          subtitleFontSize: { type: Type.INTEGER },
                          autoWideSpreads: { type: Type.BOOLEAN },
                        },
                      },
                    },
                  },
                },
                required: ['overallScore', 'summary', 'issues', 'patches'],
              },
            },
          });
        } catch (err) {
          lastErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isTransient =
            msg.includes('503') ||
            msg.includes('UNAVAILABLE') ||
            msg.includes('429') ||
            msg.includes('RESOURCE_EXHAUSTED');
          if (!isTransient || attempt === delays.length) {
            try {
              const parsedErr = JSON.parse(msg) as { error?: { message?: string; code?: number } };
              if (parsedErr?.error?.message) {
                throw new Error(
                  `Gemini video reviewer (${parsedErr.error.code ?? 'API'}): ${parsedErr.error.message}`
                );
              }
            } catch (parseFallback) {
              if (parseFallback instanceof Error && parseFallback.message.startsWith('Gemini video reviewer')) {
                throw parseFallback;
              }
            }
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
        }
      }
      throw lastErr;
    };

    const response = await generateWithRetry();

    const raw = JSON.parse((response.text ?? '{}').trim()) as {
      overallScore?: number;
      summary?: string;
      issues?: VideoCritiqueIssue[];
      patches?: VideoCritiquePatch;
    };

    const issues = Array.isArray(raw.issues) ? raw.issues : [];
    if (!meta.hasAudio && opts.cues.length > 0) {
      issues.unshift({
        timestampSec: 0,
        severity: 'high',
        category: 'audio-ducking',
        description: 'Rendered MP4 is missing its audio track.',
        fixAction: 'Ensure voice-over audio is supplied and re-render.',
      });
    }

    const overallScore = Math.max(0, Math.min(100, Math.round(raw.overallScore ?? 75)));
    const hasHigh = issues.some((i) => i.severity === 'high');

    return {
      visuals,
      report: {
        overallScore,
        passed: overallScore >= targetScore && !hasHigh,
        summary: raw.summary || 'Video review completed.',
        videoDurationSec: Number(meta.durationSec.toFixed(2)),
        issues,
        patches: raw.patches || {},
        contactSheetDataUrl,
      },
    };
  } finally {
    if (payload.cleanupPath && fs.existsSync(payload.cleanupPath)) {
      fs.rmSync(payload.cleanupPath, { force: true });
    }
  }
}
