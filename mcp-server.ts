import { GoogleGenAI, Type } from '@google/genai';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadImage } from '@napi-rs/canvas';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import type {
  BlurRegion,
  MangaPageItem,
  SpreadSettings,
  SubtitleCue,
} from './src/types/manga';
import { resolveImagePaths } from './src/utils/cliHelpers';
import {
  createDemoAlignedCues,
  createDemoPages,
  DEFAULT_SPREAD_SETTINGS,
  DEMO_SCRIPT_TEXT,
} from './src/utils/demoData';
import {
  probeAudioDurationSec,
  renderHeadlessMp4,
  renderHeadlessThumbnail,
} from './src/utils/headlessRenderer';
import {
  exportToSrt,
  matchFilesToOrderList,
  parseFileNameList,
  parseSubtitleScript,
} from './src/utils/parsers';
import { buildInitialCuesFromScript, computePageWindows } from './src/utils/timeline';
import {
  applyCritiquePatches,
  shouldContinueRefining,
  type VideoCritiquePatch,
  type VideoWatchReport,
} from './src/utils/videoCriticCore';
import { watchAndCritiqueVideo } from './src/utils/videoWatcher';
import { buildYouTubePackage } from './src/utils/youtubePackager';

dotenv.config({ quiet: true });

function getMimeTypeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.mp3') return 'audio/mpeg';
  if (ext === '.m4a') return 'audio/mp4';
  return 'image/jpeg';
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

async function loadWorkspaceInputs(args: {
  demo?: boolean;
  images?: string[];
  orderPath?: string;
  scriptPath?: string;
  audioPath?: string;
  projectPath?: string;
}): Promise<{
  pages: MangaPageItem[];
  cues: SubtitleCue[];
  scriptRaw: string;
  settings: SpreadSettings;
  audioPath?: string;
  audioDurationSec: number;
}> {
  let pages: MangaPageItem[] = [];
  let cues: SubtitleCue[] = [];
  let scriptRaw = '';
  let settings: SpreadSettings = { ...DEFAULT_SPREAD_SETTINGS };
  let audioPath = args.audioPath ? path.resolve(args.audioPath) : undefined;

  if (args.demo) {
    pages = createDemoPages();
    cues = createDemoAlignedCues();
    scriptRaw = DEMO_SCRIPT_TEXT;
    if (!audioPath) {
      const demoAudio = path.resolve(
        'public/assets/aistudio/voice_over_for_the_four_pages_ae03d1fd.mp3'
      );
      if (fs.existsSync(demoAudio)) audioPath = demoAudio;
    }
  }

  if (args.images && args.images.length > 0) {
    const resolved = resolveImagePaths(args.images);
    let orderedPaths = resolved;
    if (args.orderPath) {
      const orderRaw = fs.readFileSync(path.resolve(args.orderPath), 'utf8');
      const wrapped = resolved.map((p) => ({ name: path.basename(p), fullPath: p }));
      const matched = matchFilesToOrderList(wrapped, parseFileNameList(orderRaw));
      orderedPaths = [...matched.ordered, ...matched.unusedFiles].map((i) => i.fullPath);
    }

    pages = await Promise.all(
      orderedPaths.map(async (filePath, idx) => {
        const img = await loadImage(fs.readFileSync(filePath));
        return {
          id: `mcp-page-${idx + 1}`,
          name: path.basename(filePath),
          url: filePath,
          width: img.width || 960,
          height: img.height || 1358,
          spreadMode: 'auto',
          cameraPreset: 'scroll',
          blurs: [],
        };
      })
    );
  }

  if (args.projectPath) {
    const proj = JSON.parse(fs.readFileSync(path.resolve(args.projectPath), 'utf8'));
    if (typeof proj.scriptRaw === 'string') scriptRaw = proj.scriptRaw;
    if (Array.isArray(proj.cues)) cues = proj.cues;
    if (proj.settings) settings = { ...settings, ...proj.settings };
    if (Array.isArray(proj.pageMeta)) {
      pages = pages.map((page) => {
        const match = proj.pageMeta.find(
          (m: { name?: string }) => m.name && m.name.toLowerCase() === page.name.toLowerCase()
        );
        if (!match) return page;
        return {
          ...page,
          spreadMode: match.spreadMode || page.spreadMode,
          cameraPreset: match.cameraPreset || page.cameraPreset,
          zoomFocus: match.zoomFocus || page.zoomFocus,
          blurs: Array.isArray(match.blurs) ? match.blurs : page.blurs,
        };
      });
    }
  }

  const audioDurationSec = audioPath && fs.existsSync(audioPath)
    ? await probeAudioDurationSec(audioPath)
    : 0;

  if (args.scriptPath) {
    scriptRaw = fs.readFileSync(path.resolve(args.scriptPath), 'utf8');
    const parsed = parseSubtitleScript(scriptRaw);
    const targetDur = audioDurationSec > 0 ? audioDurationSec : Math.max(8, parsed.length * 8);
    cues = buildInitialCuesFromScript(parsed, targetDur);
  }

  return { pages, cues, scriptRaw, settings, audioPath, audioDurationSec };
}

const server = new McpServer({
  name: 'komacut-studio',
  version: '2.0.0',
});

server.registerTool(
  'komacut_inspect_project',
  {
    title: 'Inspect KomaCut Manga Project',
    description:
      'Analyze manga pages, spread layouts, voice-over duration, narration cues, and computed reading windows without rendering an MP4.',
    inputSchema: {
      demo: z.boolean().optional().describe('Use built-in 4-page Berserk demo assets'),
      images: z.array(z.string()).optional().describe('Manga image file paths or directories'),
      orderPath: z.string().optional().describe('Optional filename ordering file'),
      scriptPath: z.string().optional().describe('Optional narration script path'),
      audioPath: z.string().optional().describe('Optional voice-over audio file path'),
      projectPath: z.string().optional().describe('Optional komacut-project.json path'),
    },
  },
  async (args) => {
    const loaded = await loadWorkspaceInputs(args);
    const { windows, totalDuration } = computePageWindows(
      loaded.pages,
      loaded.cues,
      loaded.settings,
      loaded.audioDurationSec
    );

    const payload = {
      ok: true,
      pageCount: loaded.pages.length,
      cueCount: loaded.cues.length,
      audioDurationSec: Number(loaded.audioDurationSec.toFixed(2)),
      totalDurationSec: Number(totalDuration.toFixed(2)),
      pages: loaded.pages.map((p, idx) => ({
        pageNumber: idx + 1,
        name: p.name,
        dimensions: `${p.width}x${p.height}`,
        slot: windows[idx]?.slot,
        cameraPreset: p.cameraPreset ?? 'scroll',
        blurCount: p.blurs.length,
        enterStart: windows[idx]?.enterStart,
        exitEnd: windows[idx]?.exitEnd,
      })),
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  }
);

server.registerTool(
  'komacut_sync_audio',
  {
    title: 'Forced-Align Narration Script to Audio',
    description:
      'Use Gemini audio understanding to align script subtitle cues cleanly to the voice-over track and optionally export an .srt file.',
    inputSchema: {
      audioPath: z.string().describe('Path to voice-over audio (.wav/.mp3/.m4a)'),
      scriptPath: z.string().describe('Path to narration script ([Page 01] format)'),
      outSrtPath: z.string().optional().describe('Optional path to write aligned .srt subtitles'),
    },
  },
  async ({ audioPath, scriptPath, outSrtPath }) => {
    const resolvedAudio = path.resolve(audioPath);
    const resolvedScript = path.resolve(scriptPath);
    const durationSec = await probeAudioDurationSec(resolvedAudio);
    const parsed = parseSubtitleScript(fs.readFileSync(resolvedScript, 'utf8'));
    const initialCues = buildInitialCuesFromScript(parsed, durationSec);

    const ai = getGeminiClient();
    const audioBase64 = fs.readFileSync(resolvedAudio).toString('base64');
    const cueListText = initialCues
      .map((c, idx) => `${idx + 1}. [id=${c.id}, Page ${c.pageNumber}] ${c.text}`)
      .join('\n');

    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: {
        parts: [
          { inlineData: { mimeType: getMimeTypeForFile(resolvedAudio), data: audioBase64 } },
          {
            text: `Listen carefully to the voice-over audio (duration ~${durationSec.toFixed(
              2
            )}s). Align each exact narration line below cleanly within [0, ${durationSec.toFixed(
              2
            )}].\n\n${cueListText}`,
          },
        ],
      },
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              startSec: { type: Type.NUMBER },
              endSec: { type: Type.NUMBER },
            },
            required: ['id', 'startSec', 'endSec'],
          },
        },
      },
    });

    const aligned = JSON.parse((response.text ?? '[]').trim()) as {
      id: string;
      startSec: number;
      endSec: number;
    }[];
    const map = new Map(aligned.map((a) => [a.id, a]));
    const cues = initialCues.map((c) => {
      const hit = map.get(c.id);
      return hit
        ? {
            ...c,
            startSec: Number(Math.max(0, hit.startSec).toFixed(2)),
            endSec: Number(Math.max(hit.startSec + 0.3, hit.endSec).toFixed(2)),
          }
        : c;
    });

    if (outSrtPath) {
      const resolvedSrt = path.resolve(outSrtPath);
      fs.mkdirSync(path.dirname(resolvedSrt), { recursive: true });
      fs.writeFileSync(resolvedSrt, exportToSrt(cues), 'utf8');
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, cueCount: cues.length, outSrtPath: outSrtPath ?? null, cues }, null, 2),
        },
      ],
    };
  }
);

server.registerTool(
  'komacut_detect_blurs',
  {
    title: 'Detect YouTube Censorship Regions on Manga Pages',
    description:
      'Scan one or more manga page images with Gemini Vision for nudity or extreme gore and return normalized BlurRegion boxes.',
    inputSchema: {
      images: z.array(z.string()).describe('Paths to manga page images or directory'),
    },
  },
  async ({ images }) => {
    const resolvedPaths = resolveImagePaths(images);
    const ai = getGeminiClient();
    const results: Record<string, BlurRegion[]> = {};

    for (const filePath of resolvedPaths) {
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: getMimeTypeForFile(filePath),
                data: fs.readFileSync(filePath).toString('base64'),
              },
            },
            {
              text: 'Inspect this manga page for exposed nudity or extreme graphic gore that needs blurring for YouTube safety. Return normalized [x, y, w, h] boxes between 0 and 1, or empty array.',
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                x: { type: Type.NUMBER },
                y: { type: Type.NUMBER },
                w: { type: Type.NUMBER },
                h: { type: Type.NUMBER },
                label: { type: Type.STRING },
              },
              required: ['x', 'y', 'w', 'h', 'label'],
            },
          },
        },
      });

      const detected = JSON.parse((response.text ?? '[]').trim()) as {
        x: number;
        y: number;
        w: number;
        h: number;
        label: string;
      }[];

      results[path.basename(filePath)] = detected.map((r, idx) => ({
        id: `ai-blur-${idx + 1}`,
        x: Math.max(0, Math.min(0.95, r.x)),
        y: Math.max(0, Math.min(0.95, r.y)),
        w: Math.max(0.03, Math.min(1 - r.x, r.w)),
        h: Math.max(0.03, Math.min(1 - r.y, r.h)),
        style: 'gaussian',
        shape: 'ellipse',
        feather: 12,
        intensity: 18,
        label: r.label || 'AI Flagged',
      }));
    }

    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, blursByFile: results }, null, 2) }],
    };
  }
);

server.registerTool(
  'komacut_generate_youtube_pack',
  {
    title: 'Generate YouTube Chapters, Metadata & 1280x720 Thumbnail',
    description:
      'Generate YouTube chapter timestamps, title/description/tags, and render a blurred 1280x720 JPEG thumbnail.',
    inputSchema: {
      demo: z.boolean().optional(),
      images: z.array(z.string()).optional(),
      scriptPath: z.string().optional(),
      audioPath: z.string().optional(),
      projectPath: z.string().optional(),
      title: z.string().optional(),
      thumbPage: z.number().int().min(1).optional().default(1),
      outDir: z.string().optional().default('./komacut-youtube'),
    },
  },
  async (args) => {
    const loaded = await loadWorkspaceInputs(args);
    if (loaded.pages.length === 0) {
      throw new Error('No pages provided. Pass demo: true or images.');
    }

    const pack = buildYouTubePackage(loaded.pages, loaded.cues, args.title);
    const outDir = path.resolve(args.outDir);
    fs.mkdirSync(outDir, { recursive: true });

    const chaptersPath = path.join(outDir, 'chapters.txt');
    const metadataPath = path.join(outDir, 'youtube.json');
    const thumbnailPath = path.join(outDir, 'thumbnail.jpg');

    fs.writeFileSync(chaptersPath, pack.chaptersText, 'utf8');
    fs.writeFileSync(metadataPath, JSON.stringify(pack, null, 2), 'utf8');

    const thumbIdx = Math.min(loaded.pages.length - 1, Math.max(0, args.thumbPage - 1));
    await renderHeadlessThumbnail({
      page: loaded.pages[thumbIdx],
      titleText: pack.title,
      outPath: thumbnailPath,
    });

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            { ok: true, chaptersPath, metadataPath, thumbnailPath, package: pack },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  'komacut_render_video',
  {
    title: 'Render Manga Storytelling MP4 Video',
    description:
      'Headlessly render the complete 1920x1080 or 1280x720 H.264/AAC MP4 with scroll-locked blur masks, Arabic/LTR subtitles, optional BGM auto-ducking, parallel workers, and YouTube packaging.',
    inputSchema: {
      demo: z.boolean().optional(),
      images: z.array(z.string()).optional(),
      orderPath: z.string().optional(),
      scriptPath: z.string().optional(),
      audioPath: z.string().optional(),
      bgmPath: z.string().optional(),
      bgmVolume: z.number().min(0).max(1).optional().default(0.35),
      autoDuck: z.boolean().optional().default(true),
      projectPath: z.string().optional(),
      outPath: z.string().optional().default('./komacut-output.mp4'),
      resolution: z.enum(['1080p', '720p']).optional().default('1080p'),
      fps: z.number().int().min(15).max(60).optional().default(30),
      workers: z.number().int().min(1).max(8).optional().default(1),
      durationSec: z.number().positive().optional(),
      youtube: z.boolean().optional().default(false),
    },
  },
  async (args) => {
    const loaded = await loadWorkspaceInputs(args);
    if (loaded.pages.length === 0) {
      throw new Error('No pages provided. Pass demo: true or images.');
    }

    const { windows, totalDuration } = computePageWindows(
      loaded.pages,
      loaded.cues,
      loaded.settings,
      loaded.audioDurationSec
    );
    const renderDuration = args.durationSec
      ? Math.min(totalDuration, args.durationSec)
      : totalDuration;

    const resolvedOut = path.resolve(args.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });

    const width = args.resolution === '1080p' ? 1920 : 1280;
    const height = args.resolution === '1080p' ? 1080 : 720;

    const mp4 = await renderHeadlessMp4({
      pages: loaded.pages,
      windows,
      cues: loaded.cues,
      settings: loaded.settings,
      audioPath: loaded.audioPath,
      bgmPath: args.bgmPath ? path.resolve(args.bgmPath) : undefined,
      bgmVolume: args.bgmVolume,
      autoDuck: args.autoDuck,
      workers: args.workers,
      outPath: resolvedOut,
      width,
      height,
      fps: args.fps,
      durationSec: renderDuration,
    });

    let youtubeInfo: Record<string, string> | null = null;
    if (args.youtube) {
      const parsedOut = path.parse(resolvedOut);
      const base = path.join(parsedOut.dir, parsedOut.name);
      const pack = buildYouTubePackage(loaded.pages, loaded.cues);
      const chaptersPath = `${base}.chapters.txt`;
      const thumbPath = `${base}.thumb.jpg`;
      fs.writeFileSync(chaptersPath, pack.chaptersText, 'utf8');
      await renderHeadlessThumbnail({
        page: loaded.pages[0],
        titleText: pack.title,
        outPath: thumbPath,
      });
      youtubeInfo = { chaptersPath, thumbPath };
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              mp4Path: mp4.outPath,
              totalFrames: mp4.totalFrames,
              sizeBytes: mp4.sizeBytes,
              durationSec: Number(renderDuration.toFixed(2)),
              youtube: youtubeInfo,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  'komacut_watch_video',
  {
    title: 'Watch & Critique Rendered Manga MP4 Video',
    description:
      'Watch a rendered MP4 video (visuals + audio), extract a labeled keyframe contact sheet and stills as MCP images, and return a timestamped quality critique + machine-applicable JSON patches.',
    inputSchema: {
      videoPath: z.string().describe('Path to the rendered .mp4 video file'),
      demo: z.boolean().optional().describe('Use built-in 4-page Berserk demo project context'),
      images: z.array(z.string()).optional().describe('Optional manga image files or directory'),
      orderPath: z.string().optional(),
      scriptPath: z.string().optional(),
      audioPath: z.string().optional(),
      projectPath: z.string().optional().describe('Optional komacut-project.json for page/cue context'),
      maxFrames: z.number().int().min(2).max(12).optional().default(6),
      targetScore: z.number().min(1).max(100).optional().default(85),
      skipAi: z
        .boolean()
        .optional()
        .default(false)
        .describe('Skip Gemini video critique and return only stream stats + contact sheet/frames'),
      outCritiquePath: z.string().optional().describe('Optional path to save .critique.json'),
    },
  },
  async (args) => {
    const resolvedVideo = path.resolve(args.videoPath);
    const loaded = await loadWorkspaceInputs({
      demo: args.demo,
      images: args.images,
      orderPath: args.orderPath,
      scriptPath: args.scriptPath,
      audioPath: args.audioPath,
      projectPath: args.projectPath,
    });

    const { report, visuals } = await watchAndCritiqueVideo({
      videoPath: resolvedVideo,
      pages: loaded.pages,
      cues: loaded.cues,
      settings: loaded.settings,
      scriptRaw: loaded.scriptRaw,
      targetScore: args.targetScore,
      maxFrames: args.maxFrames,
      skipAi: args.skipAi,
    });

    const { contactSheetDataUrl: _omit, ...serializableReport } = report;

    if (args.outCritiquePath) {
      const cPath = path.resolve(args.outCritiquePath);
      fs.mkdirSync(path.dirname(cPath), { recursive: true });
      fs.writeFileSync(cPath, JSON.stringify(serializableReport, null, 2), 'utf8');
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              videoPath: resolvedVideo,
              streamMeta: visuals.meta,
              report: serializableReport,
            },
            null,
            2
          ),
        },
        {
          type: 'image',
          data: visuals.contactSheetBuffer.toString('base64'),
          mimeType: 'image/jpeg',
        },
        ...visuals.keyframes.slice(0, 4).map((kf) => ({
          type: 'image' as const,
          data: kf.base64,
          mimeType: 'image/jpeg',
        })),
      ],
    };
  }
);

server.registerTool(
  'komacut_apply_fixes',
  {
    title: 'Apply Video Critique Fixes to KomaCut Project',
    description:
      'Deterministically apply subtitle timing, blur region, camera preset, and spread setting patches from a critique report onto komacut-project.json and optional .srt.',
    inputSchema: {
      projectPath: z.string().describe('Input komacut-project.json path'),
      outProjectPath: z.string().optional().describe('Output project JSON path (defaults to overwriting projectPath)'),
      outSrtPath: z.string().optional().describe('Optional path to also write updated .srt subtitles'),
      critiquePath: z.string().optional().describe('Optional path to a saved .critique.json report'),
      patches: z
        .object({
          cueUpdates: z
            .array(
              z.object({
                id: z.string(),
                startSec: z.number().optional(),
                endSec: z.number().optional(),
                text: z.string().optional(),
              })
            )
            .optional(),
          pageUpdates: z
            .array(
              z.object({
                pageNumber: z.number().int().min(1),
                cameraPreset: z.enum(['scroll', 'zoom-in', 'hold-panel', 'climax-shake']).optional(),
                spreadMode: z.enum(['auto', 'two-column', 'wide']).optional(),
                addBlurs: z
                  .array(
                    z.object({
                      x: z.number(),
                      y: z.number(),
                      w: z.number(),
                      h: z.number(),
                      style: z.enum(['gaussian', 'mosaic', 'dark']).optional(),
                      shape: z.enum(['rect', 'ellipse', 'brush']).optional(),
                      intensity: z.number().optional(),
                      feather: z.number().optional(),
                      label: z.string().optional(),
                    })
                  )
                  .optional(),
              })
            )
            .optional(),
          settingsUpdates: z
            .object({
              staggerDelay: z.number().optional(),
              transDuration: z.number().optional(),
              subtitleFontSize: z.number().int().optional(),
              autoWideSpreads: z.boolean().optional(),
            })
            .optional(),
        })
        .optional()
        .describe('Inline VideoCritiquePatch object (used if critiquePath is not supplied)'),
    },
  },
  async (args) => {
    const resolvedProj = path.resolve(args.projectPath);
    const proj = JSON.parse(fs.readFileSync(resolvedProj, 'utf8'));

    let patchPayload: VideoCritiquePatch = args.patches || {};
    if (args.critiquePath) {
      const cRaw = JSON.parse(fs.readFileSync(path.resolve(args.critiquePath), 'utf8'));
      patchPayload = (cRaw.patches || cRaw) as VideoCritiquePatch;
    }

    const pages: MangaPageItem[] = (proj.pageMeta || []).map(
      (m: {
        name: string;
        spreadMode?: MangaPageItem['spreadMode'];
        cameraPreset?: MangaPageItem['cameraPreset'];
        zoomFocus?: MangaPageItem['zoomFocus'];
        blurs?: BlurRegion[];
      }, idx: number) => ({
        id: `proj-page-${idx + 1}`,
        name: m.name,
        url: m.name,
        width: 960,
        height: 1358,
        spreadMode: m.spreadMode || 'auto',
        cameraPreset: m.cameraPreset || 'scroll',
        zoomFocus: m.zoomFocus,
        blurs: Array.isArray(m.blurs) ? m.blurs : [],
      })
    );
    const cues: SubtitleCue[] = Array.isArray(proj.cues) ? proj.cues : [];
    const settings: SpreadSettings = { ...DEFAULT_SPREAD_SETTINGS, ...(proj.settings || {}) };

    const patched = applyCritiquePatches({ pages, cues, settings }, patchPayload);

    const updatedProject = {
      ...proj,
      cues: patched.cues,
      settings: patched.settings,
      pageMeta: patched.pages.map((p) => ({
        name: p.name,
        spreadMode: p.spreadMode,
        cameraPreset: p.cameraPreset,
        zoomFocus: p.zoomFocus,
        blurs: p.blurs,
      })),
    };

    const destProj = path.resolve(args.outProjectPath || resolvedProj);
    fs.mkdirSync(path.dirname(destProj), { recursive: true });
    fs.writeFileSync(destProj, JSON.stringify(updatedProject, null, 2), 'utf8');

    if (args.outSrtPath && patched.cues.length > 0) {
      const destSrt = path.resolve(args.outSrtPath);
      fs.mkdirSync(path.dirname(destSrt), { recursive: true });
      fs.writeFileSync(destSrt, exportToSrt(patched.cues), 'utf8');
    }

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              ok: true,
              projectPath: destProj,
              appliedChanges: patched.appliedChanges,
            },
            null,
            2
          ),
        },
      ],
    };
  }
);

server.registerTool(
  'komacut_auto_refine',
  {
    title: 'Autonomous Render, Watch & Self-Fix Loop',
    description:
      'Render the manga video, watch it with Gemini multimodal video+audio inspection, automatically patch detected issues (sync, blurs, font size, pacing, camera presets), and re-render until quality meets targetScore or maxRounds.',
    inputSchema: {
      demo: z.boolean().optional(),
      images: z.array(z.string()).optional(),
      orderPath: z.string().optional(),
      scriptPath: z.string().optional(),
      audioPath: z.string().optional(),
      bgmPath: z.string().optional(),
      bgmVolume: z.number().min(0).max(1).optional().default(0.35),
      autoDuck: z.boolean().optional().default(true),
      projectPath: z.string().optional(),
      outPath: z.string().optional().default('./komacut-refined.mp4'),
      saveProjectPath: z.string().optional(),
      resolution: z.enum(['1080p', '720p']).optional().default('1080p'),
      fps: z.number().int().min(15).max(60).optional().default(30),
      workers: z.number().int().min(1).max(8).optional().default(1),
      durationSec: z.number().positive().optional(),
      maxRounds: z.number().int().min(1).max(3).optional().default(2),
      targetScore: z.number().min(1).max(100).optional().default(85),
    },
  },
  async (args) => {
    const loaded = await loadWorkspaceInputs(args);
    if (loaded.pages.length === 0) {
      throw new Error('No pages provided. Pass demo: true or images.');
    }

    let pages = loaded.pages;
    let cues = loaded.cues;
    let settings = loaded.settings;

    const resolvedOut = path.resolve(args.outPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    const targetWidth = args.resolution === '1080p' ? 1920 : 1280;
    const targetHeight = args.resolution === '1080p' ? 1080 : 720;

    let timeline = computePageWindows(pages, cues, settings, loaded.audioDurationSec);
    let renderDuration = args.durationSec
      ? Math.min(timeline.totalDuration, args.durationSec)
      : timeline.totalDuration;

    const history: {
      round: number;
      overallScore: number;
      passed: boolean;
      summary: string;
      appliedChanges: string[];
    }[] = [];

    let finalReport: VideoWatchReport | null = null;
    let finalSheetBuffer: Buffer | null = null;
    let lastWidth = 0;
    let lastFps = 0;

    for (let round = 1; round <= args.maxRounds; round++) {
      const isLast = round === args.maxRounds;
      const passW = isLast ? targetWidth : 1280;
      const passH = isLast ? targetHeight : 720;
      const passFps = isLast ? args.fps : Math.min(args.fps, 24);

      await renderHeadlessMp4({
        pages,
        windows: timeline.windows,
        cues,
        settings,
        audioPath: loaded.audioPath,
        bgmPath: args.bgmPath ? path.resolve(args.bgmPath) : undefined,
        bgmVolume: args.bgmVolume,
        autoDuck: args.autoDuck,
        workers: args.workers,
        outPath: resolvedOut,
        width: passW,
        height: passH,
        fps: passFps,
        durationSec: renderDuration,
      });
      lastWidth = passW;
      lastFps = passFps;

      const watched = await watchAndCritiqueVideo({
        videoPath: resolvedOut,
        pages,
        cues,
        settings,
        scriptRaw: loaded.scriptRaw,
        targetScore: args.targetScore,
      });
      finalReport = watched.report;
      finalSheetBuffer = watched.visuals.contactSheetBuffer;

      if (!isLast && shouldContinueRefining(watched.report, args.targetScore)) {
        const patched = applyCritiquePatches(
          { pages, cues, settings, totalDurationSec: timeline.totalDuration },
          watched.report.patches
        );
        pages = patched.pages;
        cues = patched.cues;
        settings = patched.settings;
        timeline = computePageWindows(pages, cues, settings, loaded.audioDurationSec);
        renderDuration = args.durationSec
          ? Math.min(timeline.totalDuration, args.durationSec)
          : timeline.totalDuration;

        history.push({
          round,
          overallScore: watched.report.overallScore,
          passed: watched.report.passed,
          summary: watched.report.summary,
          appliedChanges: patched.appliedChanges,
        });
        if (patched.appliedChanges.length === 0) break;
      } else {
        history.push({
          round,
          overallScore: watched.report.overallScore,
          passed: watched.report.passed,
          summary: watched.report.summary,
          appliedChanges: [],
        });
        break;
      }
    }

    if (lastWidth !== targetWidth || lastFps !== args.fps) {
      await renderHeadlessMp4({
        pages,
        windows: timeline.windows,
        cues,
        settings,
        audioPath: loaded.audioPath,
        bgmPath: args.bgmPath ? path.resolve(args.bgmPath) : undefined,
        bgmVolume: args.bgmVolume,
        autoDuck: args.autoDuck,
        workers: args.workers,
        outPath: resolvedOut,
        width: targetWidth,
        height: targetHeight,
        fps: args.fps,
        durationSec: renderDuration,
      });
    }

    if (args.saveProjectPath) {
      const projPath = path.resolve(args.saveProjectPath);
      fs.mkdirSync(path.dirname(projPath), { recursive: true });
      fs.writeFileSync(
        projPath,
        JSON.stringify(
          {
            version: 2,
            scriptRaw: loaded.scriptRaw,
            cues,
            settings,
            pageMeta: pages.map((p) => ({
              name: p.name,
              spreadMode: p.spreadMode,
              cameraPreset: p.cameraPreset,
              zoomFocus: p.zoomFocus,
              blurs: p.blurs,
            })),
          },
          null,
          2
        ),
        'utf8'
      );
    }

    const parsedOut = path.parse(resolvedOut);
    const srtOut = path.join(parsedOut.dir, `${parsedOut.name}.srt`);
    if (cues.length > 0) {
      fs.writeFileSync(srtOut, exportToSrt(cues), 'utf8');
    }

    const serializableReport = finalReport
      ? (({ contactSheetDataUrl: _omit, ...rest }) => rest)(finalReport)
      : null;

    const content: (
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    )[] = [
      {
        type: 'text',
        text: JSON.stringify(
          {
            ok: true,
            mp4Path: resolvedOut,
            srtPath: cues.length > 0 ? srtOut : null,
            projectPath: args.saveProjectPath ? path.resolve(args.saveProjectPath) : null,
            refinementHistory: history,
            finalReport: serializableReport,
          },
          null,
          2
        ),
      },
    ];

    if (finalSheetBuffer) {
      content.push({
        type: 'image',
        data: finalSheetBuffer.toString('base64'),
        mimeType: 'image/jpeg',
      });
    }

    return { content };
  }
);

async function startMcp() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

startMcp().catch((err) => {
  process.stderr.write(`[komacut-mcp] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
