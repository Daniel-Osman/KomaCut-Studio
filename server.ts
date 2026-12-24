import { GoogleGenAI, Type } from '@google/genai';
import { execFile } from 'child_process';
import crypto from 'crypto';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import { createServer as createViteServer } from 'vite';
import type {
  MangaPageItem,
  PageTurnSfxPreset,
  SpreadSettings,
  SubtitleCue,
} from './src/types/manga';
import {
  buildFfmpegAudioMixArgs,
  buildYouTubeFfmpegVideoArgs,
  mergeChapterSegmentsWithFfmpeg,
  renderTitleCardSegment,
} from './src/utils/headlessRenderer';
import { encodePcmToWavBytes, synthesizePageTurnPcm } from './src/utils/sfxSynth';
import {
  collectProjectMediaKeys,
  sanitizeMediaMimeType,
  sortProjectsByUpdated,
  toProjectMeta,
  type StoredProjectMeta,
  type StoredProjectRecord,
} from './src/utils/projectHelpers';
import {
  applyCritiquePatches,
  type VideoCritiquePatch,
} from './src/utils/videoCriticCore';
import { watchAndCritiqueVideo } from './src/utils/videoWatcher';

dotenv.config();

const execFileAsync = promisify(execFile);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_ASSETS_DIR = path.resolve(__dirname, 'public/assets');
const RENDERS_UPLOAD_DIR = path.resolve(__dirname, 'uploads/renders');
const RENDERS_MANIFEST_PATH = path.join(RENDERS_UPLOAD_DIR, 'manifest.json');
const PROJECTS_UPLOAD_DIR = path.resolve(__dirname, 'uploads/projects');
const PROJECTS_MANIFEST_PATH = path.join(PROJECTS_UPLOAD_DIR, 'manifest.json');
const DEMO_AUDIO_DISK_PATH = path.resolve(
  __dirname,
  'public/assets/aistudio/voice_over_for_the_four_pages_ae03d1fd.mp3'
);

interface ServerSavedRender {
  id: string;
  projectId: string;
  projectName: string;
  filename: string;
  sizeBytes: number;
  fps: number;
  width: number;
  height: number;
  durationSec: number;
  clipRange: 'full' | '10s';
  engineLabel: string;
  createdAt: number;
  watchReport?: unknown;
}

function ensureRendersDir(): void {
  if (!fs.existsSync(RENDERS_UPLOAD_DIR)) {
    fs.mkdirSync(RENDERS_UPLOAD_DIR, { recursive: true });
  }
}

function readRendersManifest(): ServerSavedRender[] {
  try {
    ensureRendersDir();
    if (!fs.existsSync(RENDERS_MANIFEST_PATH)) return [];
    const raw = fs.readFileSync(RENDERS_MANIFEST_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ServerSavedRender =>
        Boolean(item && typeof item.id === 'string' && typeof item.filename === 'string')
    );
  } catch {
    return [];
  }
}

function writeRendersManifest(entries: ServerSavedRender[]): void {
  ensureRendersDir();
  fs.writeFileSync(RENDERS_MANIFEST_PATH, JSON.stringify(entries, null, 2), 'utf-8');
}

function sanitizeSafeSegment(raw: string, fallback = 'project'): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  return (cleaned || fallback).slice(0, 64);
}

function getSafeRenderPath(filename: string): string | null {
  const base = path.basename(filename);
  const resolved = path.resolve(RENDERS_UPLOAD_DIR, base);
  if (!resolved.startsWith(RENDERS_UPLOAD_DIR + path.sep)) return null;
  return resolved;
}

function sanitizeSafeMediaKey(raw: string): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!/^[a-zA-Z0-9_-]+$/.test(trimmed)) return null;
  return trimmed;
}

function ensureProjectsDir(): void {
  if (!fs.existsSync(PROJECTS_UPLOAD_DIR)) {
    fs.mkdirSync(PROJECTS_UPLOAD_DIR, { recursive: true });
  }
}

function writeFileAtomic(filePath: string, data: string | Buffer): void {
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

function getSafeProjectDir(projectId: string): string | null {
  const safeId = sanitizeSafeMediaKey(projectId);
  if (!safeId) return null;
  const resolved = path.resolve(PROJECTS_UPLOAD_DIR, safeId);
  if (!resolved.startsWith(PROJECTS_UPLOAD_DIR + path.sep)) return null;
  return resolved;
}

function getSafeProjectMediaPath(
  projectId: string,
  mediaKey: string
): { filePath: string; metaPath: string } | null {
  const projDir = getSafeProjectDir(projectId);
  const safeKey = sanitizeSafeMediaKey(mediaKey);
  if (!projDir || !safeKey) return null;
  const mediaDir = path.resolve(projDir, 'media');
  if (!mediaDir.startsWith(projDir + path.sep)) return null;
  const filePath = path.resolve(mediaDir, safeKey);
  const metaPath = path.resolve(mediaDir, `${safeKey}.meta.json`);
  if (!filePath.startsWith(mediaDir + path.sep)) return null;
  if (!metaPath.startsWith(mediaDir + path.sep)) return null;
  return { filePath, metaPath };
}

function listProjectMediaKeys(projectId: string): string[] {
  const projDir = getSafeProjectDir(projectId);
  if (!projDir) return [];
  const mediaDir = path.resolve(projDir, 'media');
  if (!fs.existsSync(mediaDir)) return [];
  return fs
    .readdirSync(mediaDir)
    .filter(
      (name) =>
        !name.endsWith('.meta.json') &&
        !name.endsWith('.tmp') &&
        !name.startsWith('.tmp_') &&
        sanitizeSafeMediaKey(name) !== null
    );
}

function readProjectsManifest(): StoredProjectMeta[] {
  try {
    ensureProjectsDir();
    if (!fs.existsSync(PROJECTS_MANIFEST_PATH)) return [];
    const raw = fs.readFileSync(PROJECTS_MANIFEST_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredProjectMeta =>
        Boolean(item && typeof item.id === 'string' && typeof item.name === 'string')
    );
  } catch {
    return [];
  }
}

function writeProjectsManifest(entries: StoredProjectMeta[]): void {
  ensureProjectsDir();
  writeFileAtomic(PROJECTS_MANIFEST_PATH, JSON.stringify(sortProjectsByUpdated(entries), null, 2));
}

/**
 * Scans project subdirectories directly on disk as the authoritative source of truth.
 * Prevents concurrent PUT/DELETE requests from dropping entries via manifest read-modify-write races.
 */
function scanProjectsFromDisk(): StoredProjectMeta[] {
  ensureProjectsDir();
  const entries = fs.readdirSync(PROJECTS_UPLOAD_DIR, { withFileTypes: true });
  const list: StoredProjectMeta[] = [];
  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    const safeId = sanitizeSafeMediaKey(dirent.name);
    if (!safeId) continue;
    const projDir = getSafeProjectDir(safeId);
    if (!projDir) continue;
    const projJson = path.join(projDir, 'project.json');
    if (!fs.existsSync(projJson)) continue;
    try {
      const raw = fs.readFileSync(projJson, 'utf-8');
      const rec = JSON.parse(raw) as StoredProjectRecord;
      if (!rec || typeof rec.name !== 'string' || !Array.isArray(rec.pages) || !Array.isArray(rec.cues)) {
        continue;
      }
      list.push(toProjectMeta({ ...rec, id: safeId }, 'server'));
    } catch {
      // Skip partially written or corrupt project records without failing the whole listing
    }
  }
  return sortProjectsByUpdated(list);
}

const ALLOWED_AUDIO_EXTS = new Set(['wav', 'mp3', 'm4a', 'mp4', 'ogg', 'webm', 'flac', 'aac']);
function sanitizeAudioExt(raw: unknown, fallback: string): string {
  const cleaned = String(raw || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ALLOWED_AUDIO_EXTS.has(cleaned) ? cleaned : fallback;
}

function resolvePublicAssetPath(assetUrl?: string): string | null {
  if (!assetUrl || typeof assetUrl !== 'string') return null;
  const cleanUrl = assetUrl.split('?')[0].split('#')[0];
  if (!cleanUrl.startsWith('/assets/')) return null;
  const rel = cleanUrl.slice('/assets/'.length);
  const resolved = path.resolve(PUBLIC_ASSETS_DIR, rel);
  if (!resolved.startsWith(PUBLIC_ASSETS_DIR + path.sep)) return null;
  return fs.existsSync(resolved) ? resolved : null;
}

interface RenderJob {
  id: string;
  projectId: string;
  projectName: string;
  dir: string;
  fps: number;
  width: number;
  height: number;
  clipRange: 'full' | '10s';
  durationSec: number;
  audioPath: string | null;
  bgmPath: string | null;
  bgmVolume: number;
  autoDuck: boolean;
  bgmFadeInSec: number;
  bgmFadeOutSec: number;
  sfxPath: string | null;
  exportProfile: 'youtube' | 'master';
  outputPath: string;
  createdAt: number;
}

const renderJobs = new Map<string, RenderJob>();

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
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

function cleanupOldJobs(): void {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, job] of renderJobs.entries()) {
    if (job.createdAt < cutoff) {
      fs.rmSync(job.dir, { recursive: true, force: true });
      renderJobs.delete(id);
    }
  }
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '80mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  const uploadedSyncAudio = new Map<string, { filePath: string; mimeType: string; createdAt: number }>();

  async function resolveAudioForGemini(params: {
    audioBase64?: string;
    audioAssetUrl?: string;
    uploadedAudioId?: string;
    useDemoAudio?: boolean;
    mimeType?: string;
    tempFiles: string[];
  }): Promise<{ base64Data: string; audioMime: string } | { status: number; error: string }> {
    let base64Data = params.audioBase64;
    let audioMime = params.mimeType || 'audio/wav';
    let diskSourcePath: string | null = null;

    if (params.uploadedAudioId) {
      const entry = uploadedSyncAudio.get(params.uploadedAudioId);
      if (entry && fs.existsSync(entry.filePath)) {
        diskSourcePath = entry.filePath;
        audioMime = entry.mimeType || audioMime;
        params.tempFiles.push(entry.filePath);
        uploadedSyncAudio.delete(params.uploadedAudioId);
      }
    }

    if (!diskSourcePath) {
      diskSourcePath = resolvePublicAssetPath(params.audioAssetUrl);
    }

    if (!diskSourcePath && params.useDemoAudio && !base64Data) {
      if (!fs.existsSync(DEMO_AUDIO_DISK_PATH)) {
        return { status: 404, error: 'Demo audio file not found on server.' };
      }
      diskSourcePath = DEMO_AUDIO_DISK_PATH;
    }

    if (diskSourcePath && !base64Data) {
      const stat = fs.statSync(diskSourcePath);
      if (stat.size > 10 * 1024 * 1024) {
        const mp3Tmp = path.join('/tmp', `komacut_sync_${crypto.randomUUID()}.mp3`);
        params.tempFiles.push(mp3Tmp);
        await execFileAsync('ffmpeg', [
          '-y',
          '-i',
          diskSourcePath,
          '-ac',
          '1',
          '-ar',
          '24000',
          '-b:a',
          '48k',
          mp3Tmp,
        ]);
        base64Data = fs.readFileSync(mp3Tmp).toString('base64');
        audioMime = 'audio/mp3';
      } else {
        base64Data = fs.readFileSync(diskSourcePath).toString('base64');
        if (diskSourcePath.endsWith('.mp3')) audioMime = 'audio/mp3';
        else if (diskSourcePath.endsWith('.m4a') || diskSourcePath.endsWith('.mp4')) audioMime = 'audio/mp4';
        else if (diskSourcePath.endsWith('.wav')) audioMime = 'audio/wav';
      }
    } else if (base64Data && Buffer.byteLength(base64Data, 'base64') > 12 * 1024 * 1024) {
      const rawTmp = path.join('/tmp', `komacut_raw_${crypto.randomUUID()}.audio`);
      const mp3Tmp = path.join('/tmp', `komacut_sync_${crypto.randomUUID()}.mp3`);
      params.tempFiles.push(rawTmp, mp3Tmp);
      fs.writeFileSync(rawTmp, Buffer.from(base64Data, 'base64'));
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        rawTmp,
        '-ac',
        '1',
        '-ar',
        '24000',
        '-b:a',
        '48k',
        mp3Tmp,
      ]);
      base64Data = fs.readFileSync(mp3Tmp).toString('base64');
      audioMime = 'audio/mp3';
    }

    if (!base64Data) {
      return { status: 400, error: 'Audio data is required.' };
    }

    return { base64Data, audioMime };
  }

  function cleanupOldSyncAudioUploads(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, entry] of uploadedSyncAudio.entries()) {
      if (entry.createdAt < cutoff) {
        if (fs.existsSync(entry.filePath)) fs.rmSync(entry.filePath, { force: true });
        uploadedSyncAudio.delete(id);
      }
    }
  }

  // Chunked audio upload endpoints for large WAV/MP3 voice-over files (>10MB)
  app.post('/api/sync-audio/upload/start', (req, res) => {
    try {
      cleanupOldSyncAudioUploads();
      const { mimeType } = (req.body || {}) as { mimeType?: string };
      const safeMime = sanitizeMediaMimeType(mimeType);
      const uploadId = crypto.randomUUID();
      const safeExt =
        safeMime.includes('mpeg')
          ? 'mp3'
          : safeMime.includes('mp4')
          ? 'm4a'
          : 'audio';
      const filePath = path.join('/tmp', `komacut_sync_up_${uploadId}.${safeExt}`);
      fs.writeFileSync(filePath, Buffer.alloc(0));
      uploadedSyncAudio.set(uploadId, {
        filePath,
        mimeType: safeMime === 'application/octet-stream' ? 'audio/wav' : safeMime,
        createdAt: Date.now(),
      });
      return res.json({ uploadId });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start audio upload.';
      return res.status(500).json({ error: message });
    }
  });

  app.post(
    '/api/sync-audio/upload/chunk',
    express.raw({ type: 'application/octet-stream', limit: '25mb' }),
    (req, res) => {
      try {
        const uploadId = String(req.query.uploadId || '');
        const entry = uploadedSyncAudio.get(uploadId);
        if (!entry) {
          return res.status(404).json({ error: 'Audio upload session not found.' });
        }
        const buf = req.body as Buffer;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
          return res.status(400).json({ error: 'Empty audio chunk.' });
        }
        fs.appendFileSync(entry.filePath, buf);
        return res.json({ ok: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to write audio chunk.';
        return res.status(500).json({ error: message });
      }
    }
  );

  // 1. Gemini Audio-to-Script Forced Alignment
  app.post('/api/sync-audio', async (req, res) => {
    const tempFiles: string[] = [];
    try {
      const { audioBase64, audioAssetUrl, uploadedAudioId, useDemoAudio, mimeType, cues, totalDurationSec } = req.body as {
        audioBase64?: string;
        audioAssetUrl?: string;
        uploadedAudioId?: string;
        useDemoAudio?: boolean;
        mimeType?: string;
        cues?: { id: string; pageNumber: number; text: string }[];
        totalDurationSec?: number;
      };

      if (!Array.isArray(cues) || cues.length === 0) {
        return res.status(400).json({ error: 'No subtitle cues provided for alignment.' });
      }

      const resolvedAudio = await resolveAudioForGemini({
        audioBase64,
        audioAssetUrl,
        uploadedAudioId,
        useDemoAudio,
        mimeType,
        tempFiles,
      });
      if ('error' in resolvedAudio) {
        return res.status(resolvedAudio.status).json({ error: resolvedAudio.error });
      }

      const ai = getGeminiClient();

      const cueListText = cues
        .map((c, idx) => `${idx + 1}. [id=${c.id}, Page ${c.pageNumber}] ${c.text}`)
        .join('\n');

      const prompt = `Listen carefully to the provided voice-over audio (total duration ~${(
        totalDurationSec || 30
      ).toFixed(2)} seconds).
Align each exact narration line below to the precise moment it begins and ends in the audio.
Rules:
- Keep timestamps strictly non-overlapping, monotonically increasing, and within [0, ${(
        totalDurationSec || 30
      ).toFixed(2)}].
- CRITICAL: If the voice-over audio completely skips or omits a narration line (for instance if TTS dropped a paragraph and jumped straight to the next sentence), set "spoken": false for that omitted line and align the next spoken line at its REAL spoken timestamp so later cues stay synchronized.
- For every line actually spoken in the audio, set "spoken": true.
- Return one entry for every cue ID in the exact same order.

Narration lines:
${cueListText}`;

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: resolvedAudio.audioMime,
                data: resolvedAudio.base64Data,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          systemInstruction:
            'You are a precision audio-to-script forced aligner. Output accurate timestamps in seconds matching spoken phrases, and flag omitted lines with spoken=false without drifting following cues.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING, description: 'The exact cue id from the input list.' },
                startSec: { type: Type.NUMBER, description: 'Start timestamp in seconds.' },
                endSec: { type: Type.NUMBER, description: 'End timestamp in seconds.' },
                spoken: {
                  type: Type.BOOLEAN,
                  description: 'True if the line was actually spoken in audio, false if skipped/omitted.',
                },
              },
              required: ['id', 'startSec', 'endSec', 'spoken'],
            },
          },
        },
      });

      const rawJson = (response.text ?? '[]').trim();
      const aligned = JSON.parse(rawJson) as {
        id: string;
        startSec: number;
        endSec: number;
        spoken?: boolean;
      }[];
      return res.json({ aligned });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Audio alignment failed.';
      console.error('[/api/sync-audio]', message);
      return res.status(500).json({ error: message });
    } finally {
      for (const f of tempFiles) {
        if (fs.existsSync(f)) fs.rmSync(f, { force: true });
      }
    }
  });

  // 1b. Gemini Audio Transcription & Page-Mapped Subtitle Generator (when no script exists yet)
  app.post('/api/transcribe-audio', async (req, res) => {
    const tempFiles: string[] = [];
    try {
      const { audioBase64, audioAssetUrl, uploadedAudioId, useDemoAudio, mimeType, totalDurationSec, pageCount } =
        req.body as {
          audioBase64?: string;
          audioAssetUrl?: string;
          uploadedAudioId?: string;
          useDemoAudio?: boolean;
          mimeType?: string;
          totalDurationSec?: number;
          pageCount?: number;
        };

      const resolvedAudio = await resolveAudioForGemini({
        audioBase64,
        audioAssetUrl,
        uploadedAudioId,
        useDemoAudio,
        mimeType,
        tempFiles,
      });
      if ('error' in resolvedAudio) {
        return res.status(resolvedAudio.status).json({ error: resolvedAudio.error });
      }

      const dur = Math.max(1, Number(totalDurationSec) || 60);
      const targetPages = Math.max(1, Math.min(200, Math.round(Number(pageCount) || 1)));
      const ai = getGeminiClient();

      const prompt = `Listen to the entire voice-over narration audio (total duration ~${dur.toFixed(
        2
      )} seconds) for a ${targetPages}-page manga chapter.
Transcribe EVERY spoken sentence verbatim in its original spoken language (for example Arabic or English) with accurate startSec and endSec timestamps covering the full audio from 0s to ${dur.toFixed(
        2
      )}s.
Rules:
- Split long passages into natural, readable 1-sentence subtitle cues (~4 to 12 seconds each).
- Assign each cue an integer "pageNumber" from 1 to ${targetPages} in strictly non-decreasing order so the narration distributes cleanly across all ${targetPages} pages from start to finish.
- Keep timestamps strictly non-overlapping, monotonically increasing, and within [0, ${dur.toFixed(2)}].
- Never truncate early — continue transcribing through the very end of the recording.`;

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: resolvedAudio.audioMime,
                data: resolvedAudio.base64Data,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          systemInstruction:
            'You are a precision manga narration transcriber and subtitle timer. Return clean, verbatim timed subtitle segments mapped across sequential page numbers covering the full audio duration.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                pageNumber: {
                  type: Type.INTEGER,
                  description: `Sequential page number between 1 and ${targetPages}.`,
                },
                startSec: { type: Type.NUMBER, description: 'Start timestamp in seconds.' },
                endSec: { type: Type.NUMBER, description: 'End timestamp in seconds.' },
                text: { type: Type.STRING, description: 'Verbatim spoken sentence in original language.' },
              },
              required: ['pageNumber', 'startSec', 'endSec', 'text'],
            },
          },
        },
      });

      const rawJson = (response.text ?? '[]').trim();
      const segments = JSON.parse(rawJson) as Array<{
        pageNumber?: number;
        startSec: number;
        endSec: number;
        text: string;
      }>;
      return res.json({ segments });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Audio transcription failed.';
      console.error('[/api/transcribe-audio]', message);
      return res.status(500).json({ error: message });
    } finally {
      for (const f of tempFiles) {
        if (fs.existsSync(f)) fs.rmSync(f, { force: true });
      }
    }
  });

  // 2. Gemini Manga Blur / Nudity & Graphic Gore Detector
  app.post('/api/detect-blur', async (req, res) => {
    try {
      const { imageBase64, mimeType } = req.body as {
        imageBase64?: string;
        mimeType?: string;
      };

      if (!imageBase64) {
        return res.status(400).json({ error: 'Image payload is required.' });
      }

      const ai = getGeminiClient();

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: mimeType || 'image/jpeg',
                data: imageBase64,
              },
            },
            {
              text: `You are a YouTube Trust & Safety compliance reviewer inspecting a black-and-white manga page (such as Berserk).
Identify ONLY clear monetization / policy risks:
1. Exposed nudity (exposed breasts/nipples, genitalia, bare buttocks).
2. Extreme graphic visceral gore (severed limbs/heads with raw flesh/bone, exposed entrails/organs, close-up extreme blood spray).
Do NOT flag benign clothed characters, armor, speech bubbles, swords without graphic disembowelment, or dramatic shadows.
Return tight normalized bounding boxes [x, y, w, h] between 0 and 1 relative to the full page, plus a short reason label and recommendedStyle ("gaussian" for soft skin/nudity, "mosaic" or "dark" for intense visceral gore). Return [] if clean.`,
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
                x: { type: Type.NUMBER, description: 'Left normalized coordinate 0..1' },
                y: { type: Type.NUMBER, description: 'Top normalized coordinate 0..1' },
                w: { type: Type.NUMBER, description: 'Width normalized 0..1' },
                h: { type: Type.NUMBER, description: 'Height normalized 0..1' },
                label: { type: Type.STRING, description: 'Short reason label' },
                recommendedStyle: {
                  type: Type.STRING,
                  description: 'gaussian, mosaic, or dark',
                },
              },
              required: ['x', 'y', 'w', 'h', 'label'],
            },
          },
        },
      });

      const rawRegions = JSON.parse((response.text ?? '[]').trim()) as Array<{
        x?: number;
        y?: number;
        w?: number;
        h?: number;
        label?: string;
        recommendedStyle?: string;
      }>;

      const regions = Array.isArray(rawRegions)
        ? rawRegions
            .map((r) => {
              const x = Math.max(0, Math.min(0.96, Number(r.x) || 0));
              const y = Math.max(0, Math.min(0.96, Number(r.y) || 0));
              const w = Math.max(0.03, Math.min(1 - x, Number(r.w) || 0.08));
              const h = Math.max(0.03, Math.min(1 - y, Number(r.h) || 0.08));
              const style =
                r.recommendedStyle === 'mosaic' || r.recommendedStyle === 'dark'
                  ? r.recommendedStyle
                  : 'gaussian';
              return {
                x: Number(x.toFixed(4)),
                y: Number(y.toFixed(4)),
                w: Number(w.toFixed(4)),
                h: Number(h.toFixed(4)),
                label: String(r.label || 'AI Flagged').slice(0, 60),
                recommendedStyle: style,
              };
            })
            .slice(0, 12)
        : [];

      return res.json({ regions });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Blur detection failed.';
      console.error('[/api/detect-blur]', message);
      return res.status(500).json({ error: message });
    }
  });

  // 3. Gemini YouTube Packaging Optimizer (SEO Title, Description, Tags)
  app.post('/api/youtube-package', async (req, res) => {
    try {
      const { scriptText, chaptersText, pageCount } = req.body as {
        scriptText?: string;
        chaptersText?: string;
        pageCount?: number;
      };

      if (!scriptText && !chaptersText) {
        return res.status(400).json({ error: 'Script or chapters text is required.' });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: {
          parts: [
            {
              text: `Generate an engaging, high-CTR YouTube video title, concise story description (preserving the exact chapter timestamps below), and 8 relevant tags in the same language as the narration script.\n\nPages: ${pageCount || 1}\n\nChapters:\n${chaptersText || ''}\n\nScript:\n${scriptText || ''}`,
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              description: { type: Type.STRING },
              tags: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['title', 'description', 'tags'],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? '{}').trim()) as {
        title?: string;
        description?: string;
        tags?: string[];
      };
      return res.json(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'YouTube package optimization failed.';
      console.error('[/api/youtube-package]', message);
      return res.status(500).json({ error: message });
    }
  });

  // 4. Deterministic MP4 Video Render Pipeline (Canvas frames -> FFmpeg H.264/AAC + BGM ducking)
  app.post('/api/render/start', (req, res) => {
    try {
      cleanupOldJobs();
      const {
        projectId,
        projectName,
        fps,
        width,
        height,
        clipRange,
        durationSec,
        audioBase64,
        audioAssetUrl,
        audioExt,
        useDemoAudio,
        bgmBase64,
        bgmExt,
        bgmVolume,
        autoDuck,
        bgmFadeInSec,
        bgmFadeOutSec,
        pageTurnSfx,
        pageTurnSfxVolume,
        sfxTriggerTimes,
        exportProfile,
      } = req.body as {
        projectId?: string;
        projectName?: string;
        fps?: number;
        width?: number;
        height?: number;
        clipRange?: 'full' | '10s';
        durationSec?: number;
        audioBase64?: string;
        audioAssetUrl?: string;
        audioExt?: string;
        useDemoAudio?: boolean;
        bgmBase64?: string;
        bgmExt?: string;
        bgmVolume?: number;
        autoDuck?: boolean;
        bgmFadeInSec?: number;
        bgmFadeOutSec?: number;
        pageTurnSfx?: PageTurnSfxPreset;
        pageTurnSfxVolume?: number;
        sfxTriggerTimes?: number[];
        exportProfile?: 'youtube' | 'master';
      };

      const jobId = crypto.randomUUID();
      const dir = path.join('/tmp', `komacut_render_${jobId}`);
      fs.mkdirSync(dir, { recursive: true });

      let audioPath: string | null = null;
      const resolvedAudioAsset = resolvePublicAssetPath(audioAssetUrl);
      if (audioBase64) {
        const safeExt = sanitizeAudioExt(audioExt, 'wav');
        audioPath = path.join(dir, `audio.${safeExt}`);
        fs.writeFileSync(audioPath, Buffer.from(audioBase64, 'base64'));
      } else if (resolvedAudioAsset) {
        const safeExt = sanitizeAudioExt(path.extname(resolvedAudioAsset).slice(1), 'wav');
        audioPath = path.join(dir, `audio.${safeExt}`);
        fs.copyFileSync(resolvedAudioAsset, audioPath);
      } else if (useDemoAudio && fs.existsSync(DEMO_AUDIO_DISK_PATH)) {
        audioPath = path.join(dir, 'audio.mp3');
        fs.copyFileSync(DEMO_AUDIO_DISK_PATH, audioPath);
      }

      let bgmPath: string | null = null;
      if (bgmBase64) {
        const safeExt = sanitizeAudioExt(bgmExt, 'mp3');
        bgmPath = path.join(dir, `bgm.${safeExt}`);
        fs.writeFileSync(bgmPath, Buffer.from(bgmBase64, 'base64'));
      }

      const clampedDur = Math.max(1, Number(durationSec) || 60);
      let sfxPath: string | null = null;
      if (
        (pageTurnSfx === 'paper' || pageTurnSfx === 'whoosh') &&
        Array.isArray(sfxTriggerTimes) &&
        sfxTriggerTimes.length > 0
      ) {
        const sfxVol = Math.max(0.02, Math.min(1, Number(pageTurnSfxVolume) || 0.35));
        const sampleRate = 48000;
        const clip = synthesizePageTurnPcm(pageTurnSfx, sampleRate);
        const totalSamples = Math.max(1, Math.ceil(clampedDur * sampleRate));
        const mix = new Float32Array(totalSamples);
        for (const rawT of sfxTriggerTimes) {
          const t = Number(rawT);
          if (!Number.isFinite(t) || t <= 0 || t >= clampedDur - 0.1) continue;
          const startSample = Math.round(t * sampleRate);
          for (let j = 0; j < clip.length; j++) {
            const idx = startSample + j;
            if (idx >= totalSamples) break;
            mix[idx] = Math.max(-0.98, Math.min(0.98, mix[idx] + clip[j] * sfxVol));
          }
        }
        sfxPath = path.join(dir, 'sfx_track.wav');
        fs.writeFileSync(sfxPath, encodePcmToWavBytes(mix, sampleRate));
      }

      const job: RenderJob = {
        id: jobId,
        projectId: sanitizeSafeSegment(projectId || 'default', 'default'),
        projectName: (projectName || 'Manga Project').slice(0, 100),
        dir,
        fps: Math.max(15, Math.min(60, Number(fps) || 30)),
        width: Number(width) || 1920,
        height: Number(height) || 1080,
        clipRange: clipRange === '10s' ? '10s' : 'full',
        durationSec: clampedDur,
        audioPath,
        bgmPath,
        bgmVolume: Math.max(0.02, Math.min(1, Number(bgmVolume) || 0.35)),
        autoDuck: autoDuck !== false,
        bgmFadeInSec: Math.max(0, Math.min(10, Number(bgmFadeInSec) || 0)),
        bgmFadeOutSec: Math.max(0, Math.min(10, Number(bgmFadeOutSec) || 0)),
        sfxPath,
        exportProfile: exportProfile === 'master' ? 'master' : 'youtube',
        outputPath: path.join(dir, 'output.mp4'),
        createdAt: Date.now(),
      };
      renderJobs.set(jobId, job);

      return res.json({ jobId });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start render job.';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/render/frames', (req, res) => {
    try {
      const { jobId, frames } = req.body as {
        jobId?: string;
        frames?: { index: number; dataUrl: string }[];
      };

      const job = jobId ? renderJobs.get(jobId) : undefined;
      if (!job) {
        return res.status(404).json({ error: 'Render job not found.' });
      }
      if (!Array.isArray(frames)) {
        return res.status(400).json({ error: 'Invalid frames payload.' });
      }

      for (const frame of frames) {
        if (
          !frame ||
          !Number.isInteger(frame.index) ||
          frame.index < 0 ||
          frame.index >= 1_000_000 ||
          typeof frame.dataUrl !== 'string'
        ) {
          return res.status(400).json({ error: 'Invalid frame entry.' });
        }
        const commaIdx = frame.dataUrl.indexOf(',');
        const b64 = commaIdx >= 0 ? frame.dataUrl.slice(commaIdx + 1) : frame.dataUrl;
        const filename = `frame_${String(frame.index).padStart(6, '0')}.jpg`;
        const framePath = path.resolve(job.dir, filename);
        if (!framePath.startsWith(path.resolve(job.dir) + path.sep)) {
          return res.status(400).json({ error: 'Invalid frame path.' });
        }
        fs.writeFileSync(framePath, Buffer.from(b64, 'base64'));
      }

      return res.json({ saved: frames.length });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to store video frames.';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/render/finish', async (req, res) => {
    try {
      const { jobId } = req.body as { jobId?: string };
      const job = jobId ? renderJobs.get(jobId) : undefined;
      if (!job) {
        return res.status(404).json({ error: 'Render job not found.' });
      }

      const audioMix = buildFfmpegAudioMixArgs({
        audioPath: job.audioPath ?? undefined,
        bgmPath: job.bgmPath ?? undefined,
        bgmVolume: job.bgmVolume,
        autoDuck: job.autoDuck,
        bgmFadeInSec: job.bgmFadeInSec,
        bgmFadeOutSec: job.bgmFadeOutSec,
        sfxPath: job.sfxPath ?? undefined,
        durationSec: job.durationSec,
      });

      const args: string[] = [
        '-y',
        '-threads',
        '0',
        '-framerate',
        String(job.fps),
        '-i',
        path.join(job.dir, 'frame_%06d.jpg'),
        ...audioMix.inputArgs,
        ...buildYouTubeFfmpegVideoArgs(job.width, job.fps, job.exportProfile),
        ...audioMix.outputArgs,
        job.outputPath,
      ];

      await execFileAsync('ffmpeg', args, { maxBuffer: 1024 * 1024 * 10 });

      ensureRendersDir();
      const persistedFilename = `${sanitizeSafeSegment(job.projectId)}_${Date.now()}_${sanitizeSafeSegment(job.id)}.mp4`;
      const persistedPath = path.join(RENDERS_UPLOAD_DIR, persistedFilename);
      fs.copyFileSync(job.outputPath, persistedPath);

      const stat = fs.statSync(persistedPath);
      const savedEntry: ServerSavedRender = {
        id: job.id,
        projectId: job.projectId,
        projectName: job.projectName,
        filename: persistedFilename,
        sizeBytes: stat.size,
        fps: job.fps,
        width: job.width,
        height: job.height,
        durationSec: job.durationSec,
        clipRange: job.clipRange,
        engineLabel: 'Server FFmpeg H.264 (CPU)',
        createdAt: Date.now(),
      };
      const manifest = readRendersManifest().filter((r) => r.id !== savedEntry.id);
      manifest.unshift(savedEntry);
      writeRendersManifest(manifest);

      fs.rmSync(job.dir, { recursive: true, force: true });
      renderJobs.delete(job.id);

      return res.json({
        jobId: savedEntry.id,
        downloadUrl: `/api/renders/file/${savedEntry.id}`,
        sizeBytes: stat.size,
        renderRecord: savedEntry,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'FFmpeg encoding failed.';
      console.error('[/api/render/finish]', message);
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/render/cancel', (req, res) => {
    const { jobId } = req.body as { jobId?: string };
    const job = jobId ? renderJobs.get(jobId) : undefined;
    if (job) {
      fs.rmSync(job.dir, { recursive: true, force: true });
      renderJobs.delete(job.id);
    }
    res.json({ ok: true });
  });

  app.get('/api/render/download/:jobId', (req, res) => {
    const safeId = sanitizeSafeSegment(req.params.jobId || '', '');
    const job = renderJobs.get(req.params.jobId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (job && fs.existsSync(job.outputPath)) {
      return res.download(job.outputPath, 'komacut-manga-story.mp4');
    }
    const entry = readRendersManifest().find((r) => r.id === req.params.jobId || r.id === safeId);
    const filePath = entry ? getSafeRenderPath(entry.filename) : null;
    if (!filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Rendered video not found.' });
    }
    res.download(filePath, entry?.filename || 'komacut-manga-story.mp4');
  });

  // Persistent Saved Renders API (saved in uploads/renders/)
  app.get('/api/renders', (req, res) => {
    const projectIdParam = typeof req.query.projectId === 'string' ? req.query.projectId : '';
    const safeProject = projectIdParam ? sanitizeSafeSegment(projectIdParam, '') : '';
    const manifest = readRendersManifest();
    const valid: ServerSavedRender[] = [];
    let dirty = false;
    for (const item of manifest) {
      const p = getSafeRenderPath(item.filename);
      if (p && fs.existsSync(p)) {
        valid.push(item);
      } else {
        dirty = true;
      }
    }
    if (dirty) writeRendersManifest(valid);
    const filtered = safeProject
      ? valid.filter((r) => r.projectId === safeProject || r.projectId === projectIdParam)
      : valid;
    res.json({
      renders: filtered.map((r) => ({
        ...r,
        downloadUrl: `/api/renders/file/${encodeURIComponent(r.id)}`,
      })),
    });
  });

  app.post(
    '/api/renders/upload',
    express.raw({ type: 'video/mp4', limit: '1024mb' }),
    (req, res) => {
      try {
        const bodyBuf = req.body as Buffer;
        if (!Buffer.isBuffer(bodyBuf) || bodyBuf.length === 0) {
          return res.status(400).json({ error: 'Empty MP4 payload.' });
        }
        const renderId = sanitizeSafeSegment(
          String(req.query.renderId || crypto.randomUUID()),
          crypto.randomUUID()
        );
        const projectId = sanitizeSafeSegment(String(req.query.projectId || 'default'), 'default');
        const projectName = String(req.query.projectName || 'Manga Project').slice(0, 100);
        const fps = Math.max(15, Math.min(60, Number(req.query.fps) || 30));
        const width = Number(req.query.width) || 1920;
        const height = Number(req.query.height) || 1080;
        const durationSec = Math.max(1, Number(req.query.durationSec) || 1);
        const clipRange = req.query.clipRange === '10s' ? '10s' : 'full';
        const engineLabel = String(req.query.engineLabel || 'WebCodecs MP4').slice(0, 80);

        ensureRendersDir();
        const filename = `${projectId}_${Date.now()}_${renderId}.mp4`;
        const filePath = path.join(RENDERS_UPLOAD_DIR, filename);
        fs.writeFileSync(filePath, bodyBuf);

        const savedEntry: ServerSavedRender = {
          id: renderId,
          projectId,
          projectName,
          filename,
          sizeBytes: bodyBuf.length,
          fps,
          width,
          height,
          durationSec,
          clipRange,
          engineLabel,
          createdAt: Date.now(),
        };
        const manifest = readRendersManifest().filter((r) => r.id !== savedEntry.id);
        manifest.unshift(savedEntry);
        writeRendersManifest(manifest);

        return res.json({
          renderRecord: {
            ...savedEntry,
            downloadUrl: `/api/renders/file/${encodeURIComponent(savedEntry.id)}`,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to save uploaded render.';
        return res.status(500).json({ error: message });
      }
    }
  );

  // Chunked MP4 upload for large WebCodecs renders (bypasses proxy single-body limits like 32MB)
  const chunkedUploads = new Map<
    string,
    {
      tempPath: string;
      renderId: string;
      projectId: string;
      projectName: string;
      fps: number;
      width: number;
      height: number;
      durationSec: number;
      clipRange: 'full' | '10s';
      engineLabel: string;
      bytesWritten: number;
      createdAt: number;
    }
  >();

  function cleanupOldRenderUploads(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, sess] of chunkedUploads.entries()) {
      if (sess.createdAt < cutoff) {
        if (fs.existsSync(sess.tempPath)) fs.rmSync(sess.tempPath, { force: true });
        chunkedUploads.delete(id);
      }
    }
  }

  app.post('/api/renders/upload/start', (req, res) => {
    try {
      cleanupOldRenderUploads();
      const body = (req.body || {}) as Record<string, unknown>;
      const renderId = sanitizeSafeSegment(
        String(body.renderId || crypto.randomUUID()),
        crypto.randomUUID()
      );
      const projectId = sanitizeSafeSegment(String(body.projectId || 'default'), 'default');
      const projectName = String(body.projectName || 'Manga Project').slice(0, 100);
      const fps = Math.max(15, Math.min(60, Number(body.fps) || 30));
      const width = Number(body.width) || 1920;
      const height = Number(body.height) || 1080;
      const durationSec = Math.max(1, Number(body.durationSec) || 1);
      const clipRange = body.clipRange === '10s' ? '10s' : 'full';
      const engineLabel = String(body.engineLabel || 'WebCodecs MP4').slice(0, 80);

      ensureRendersDir();
      const uploadId = crypto.randomUUID();
      const tempPath = path.join(RENDERS_UPLOAD_DIR, `.tmp_upload_${uploadId}.mp4`);
      fs.writeFileSync(tempPath, Buffer.alloc(0));

      chunkedUploads.set(uploadId, {
        tempPath,
        renderId,
        projectId,
        projectName,
        fps,
        width,
        height,
        durationSec,
        clipRange,
        engineLabel,
        bytesWritten: 0,
        createdAt: Date.now(),
      });

      return res.json({ uploadId });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to initialize chunked upload.';
      return res.status(500).json({ error: message });
    }
  });

  app.post(
    '/api/renders/upload/chunk',
    express.raw({ type: 'application/octet-stream', limit: '25mb' }),
    (req, res) => {
      try {
        const uploadId = String(req.query.uploadId || '');
        const session = chunkedUploads.get(uploadId);
        if (!session) {
          return res.status(404).json({ error: 'Chunk upload session not found.' });
        }
        const buf = req.body as Buffer;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
          return res.status(400).json({ error: 'Empty upload chunk.' });
        }
        fs.appendFileSync(session.tempPath, buf);
        session.bytesWritten += buf.length;
        return res.json({ ok: true, bytesWritten: session.bytesWritten });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to write render chunk.';
        return res.status(500).json({ error: message });
      }
    }
  );

  app.post('/api/renders/upload/finish', (req, res) => {
    try {
      const { uploadId } = (req.body || {}) as { uploadId?: string };
      const session = uploadId ? chunkedUploads.get(uploadId) : undefined;
      if (!session || !fs.existsSync(session.tempPath)) {
        return res.status(404).json({ error: 'Chunk upload session not found.' });
      }
      chunkedUploads.delete(uploadId!);

      const filename = `${session.projectId}_${Date.now()}_${session.renderId}.mp4`;
      const finalPath = path.join(RENDERS_UPLOAD_DIR, filename);
      fs.renameSync(session.tempPath, finalPath);
      const stat = fs.statSync(finalPath);

      const savedEntry: ServerSavedRender = {
        id: session.renderId,
        projectId: session.projectId,
        projectName: session.projectName,
        filename,
        sizeBytes: stat.size,
        fps: session.fps,
        width: session.width,
        height: session.height,
        durationSec: session.durationSec,
        clipRange: session.clipRange,
        engineLabel: session.engineLabel,
        createdAt: Date.now(),
      };
      const manifest = readRendersManifest().filter((r) => r.id !== savedEntry.id);
      manifest.unshift(savedEntry);
      writeRendersManifest(manifest);

      return res.json({
        renderRecord: {
          ...savedEntry,
          downloadUrl: `/api/renders/file/${encodeURIComponent(savedEntry.id)}`,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to finalize chunked upload.';
      return res.status(500).json({ error: message });
    }
  });

  app.patch('/api/renders/:renderId', (req, res) => {
    const manifest = readRendersManifest();
    const idx = manifest.findIndex((r) => r.id === req.params.renderId);
    if (idx === -1) {
      return res.status(404).json({ error: 'Saved render not found.' });
    }
    if (req.body && 'watchReport' in req.body) {
      manifest[idx].watchReport = req.body.watchReport;
      writeRendersManifest(manifest);
    }
    return res.json({ ok: true });
  });

  app.get('/api/renders/file/:renderId', (req, res) => {
    const entry = readRendersManifest().find((r) => r.id === req.params.renderId);
    const filePath = entry ? getSafeRenderPath(entry.filename) : null;
    if (!entry || !filePath || !fs.existsSync(filePath)) {
      return res.status(404).json({ error: 'Saved render file not found.' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.query.download === '1') {
      return res.download(filePath, entry.filename);
    }
    return res.sendFile(filePath);
  });

  app.delete('/api/renders/:renderId', (req, res) => {
    const manifest = readRendersManifest();
    const idx = manifest.findIndex((r) => r.id === req.params.renderId);
    if (idx !== -1) {
      const [removed] = manifest.splice(idx, 1);
      const filePath = getSafeRenderPath(removed.filename);
      if (filePath && fs.existsSync(filePath)) {
        fs.rmSync(filePath, { force: true });
      }
      writeRendersManifest(manifest);
    }
    return res.json({ ok: true });
  });

  // Persistent Server-Side Projects & Media Storage API (uploads/projects/)
  const projectMediaUploads = new Map<
    string,
    {
      projectId: string;
      tempPath: string;
      finalPath: string;
      metaPath: string;
      mimeType: string;
      bytesWritten: number;
      createdAt: number;
    }
  >();

  function cleanupOldProjectMediaUploads(): void {
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [id, sess] of projectMediaUploads.entries()) {
      if (sess.createdAt < cutoff) {
        if (fs.existsSync(sess.tempPath)) {
          fs.rmSync(sess.tempPath, { force: true });
        }
        projectMediaUploads.delete(id);
      }
    }
  }

  app.get('/api/projects', (_req, res) => {
    try {
      const projects = scanProjectsFromDisk();
      // Keep manifest.json synced as a best-effort derived cache
      try {
        writeProjectsManifest(projects);
      } catch {
        // non-fatal
      }
      return res.json({ projects });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list server projects.';
      return res.status(500).json({ error: message });
    }
  });

  app.get('/api/projects/:projectId', (req, res) => {
    try {
      const projDir = getSafeProjectDir(req.params.projectId);
      if (!projDir) {
        return res.status(400).json({ error: 'Invalid project ID.' });
      }
      const projJson = path.join(projDir, 'project.json');
      if (!fs.existsSync(projJson)) {
        return res.status(404).json({ error: 'Project not found on server.' });
      }
      const raw = fs.readFileSync(projJson, 'utf-8');
      const project = JSON.parse(raw) as StoredProjectRecord;
      const existingMediaKeys = listProjectMediaKeys(req.params.projectId);
      return res.json({ project, existingMediaKeys });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load server project.';
      return res.status(500).json({ error: message });
    }
  });

  app.put('/api/projects/:projectId', (req, res) => {
    try {
      const projectId = sanitizeSafeMediaKey(req.params.projectId);
      const projDir = projectId ? getSafeProjectDir(projectId) : null;
      if (!projectId || !projDir) {
        return res.status(400).json({ error: 'Invalid project ID.' });
      }

      const body = req.body as Partial<StoredProjectRecord> | undefined;
      if (
        !body ||
        typeof body !== 'object' ||
        typeof body.name !== 'string' ||
        !Array.isArray(body.pages) ||
        !Array.isArray(body.cues)
      ) {
        return res.status(400).json({ error: 'Invalid project payload.' });
      }

      const record: StoredProjectRecord = {
        ...(body as StoredProjectRecord),
        id: projectId,
        name: body.name.trim().slice(0, 64) || 'Untitled Project',
        createdAt: Number.isFinite(body.createdAt) ? Number(body.createdAt) : Date.now(),
        updatedAt: Number.isFinite(body.updatedAt) ? Number(body.updatedAt) : Date.now(),
      };

      // Reject accidental persistence of gigantic base64 data URLs inside project.json
      const serialized = JSON.stringify(record);
      if (serialized.length > 20 * 1024 * 1024) {
        return res.status(413).json({
          error: 'Project metadata is too large. Upload images/audio as media blobs.',
        });
      }

      fs.mkdirSync(projDir, { recursive: true });
      const projJson = path.join(projDir, 'project.json');
      writeFileAtomic(projJson, serialized);

      const meta = toProjectMeta(record, 'server');
      try {
        writeProjectsManifest(scanProjectsFromDisk());
      } catch {
        // non-fatal cache refresh
      }

      const existingMediaKeys = listProjectMediaKeys(projectId);
      const referencedKeys = collectProjectMediaKeys(record);
      const missingMediaKeys = referencedKeys.filter((k) => !existingMediaKeys.includes(k));

      return res.json({
        ok: true,
        project: meta,
        existingMediaKeys,
        missingMediaKeys,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to save project to server.';
      return res.status(500).json({ error: message });
    }
  });

  app.delete('/api/projects/:projectId', (req, res) => {
    try {
      const projectId = sanitizeSafeMediaKey(req.params.projectId);
      const projDir = projectId ? getSafeProjectDir(projectId) : null;
      if (!projectId || !projDir) {
        return res.status(400).json({ error: 'Invalid project ID.' });
      }
      if (fs.existsSync(projDir)) {
        fs.rmSync(projDir, { recursive: true, force: true });
      }
      try {
        writeProjectsManifest(scanProjectsFromDisk());
      } catch {
        // non-fatal cache refresh
      }
      return res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to delete server project.';
      return res.status(500).json({ error: message });
    }
  });

  app.head('/api/projects/:projectId/media/:mediaKey', (req, res) => {
    const paths = getSafeProjectMediaPath(req.params.projectId, req.params.mediaKey);
    if (!paths || !fs.existsSync(paths.filePath)) {
      return res.status(404).end();
    }
    return res.status(200).end();
  });

  app.get('/api/projects/:projectId/media/:mediaKey', (req, res) => {
    try {
      const paths = getSafeProjectMediaPath(req.params.projectId, req.params.mediaKey);
      if (!paths || !fs.existsSync(paths.filePath)) {
        return res.status(404).json({ error: 'Project media asset not found.' });
      }
      let mimeType = 'application/octet-stream';
      if (fs.existsSync(paths.metaPath)) {
        try {
          const meta = JSON.parse(fs.readFileSync(paths.metaPath, 'utf-8')) as {
            mimeType?: string;
          };
          mimeType = sanitizeMediaMimeType(meta.mimeType);
        } catch {
          mimeType = 'application/octet-stream';
        }
      }
      res.setHeader('Content-Type', mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.sendFile(paths.filePath);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to read project media.';
      return res.status(500).json({ error: message });
    }
  });

  app.put(
    '/api/projects/:projectId/media/:mediaKey',
    express.raw({
      type: ['image/*', 'audio/*', 'application/octet-stream'],
      limit: '25mb',
    }),
    (req, res) => {
      try {
        const paths = getSafeProjectMediaPath(req.params.projectId, req.params.mediaKey);
        if (!paths) {
          return res.status(400).json({ error: 'Invalid project ID or media key.' });
        }
        const buf = req.body as Buffer;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
          return res.status(400).json({ error: 'Empty media payload.' });
        }
        const mimeType = sanitizeMediaMimeType(
          typeof req.headers['content-type'] === 'string'
            ? req.headers['content-type']
            : String(req.query.mimeType || '')
        );
        fs.mkdirSync(path.dirname(paths.filePath), { recursive: true });
        writeFileAtomic(paths.filePath, buf);
        writeFileAtomic(
          paths.metaPath,
          JSON.stringify({ mimeType, sizeBytes: buf.length, updatedAt: Date.now() })
        );
        return res.json({ ok: true, sizeBytes: buf.length, mimeType });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to save project media.';
        return res.status(500).json({ error: message });
      }
    }
  );

  app.post('/api/projects/:projectId/media/upload/start', (req, res) => {
    try {
      cleanupOldProjectMediaUploads();
      const projectId = sanitizeSafeMediaKey(req.params.projectId);
      const body = (req.body || {}) as { mediaKey?: string; mimeType?: string };
      const paths = projectId
        ? getSafeProjectMediaPath(projectId, String(body.mediaKey || ''))
        : null;
      if (!projectId || !paths) {
        return res.status(400).json({ error: 'Invalid project ID or media key.' });
      }
      fs.mkdirSync(path.dirname(paths.filePath), { recursive: true });
      const uploadId = crypto.randomUUID();
      const tempPath = path.join(path.dirname(paths.filePath), `.tmp_media_${uploadId}`);
      fs.writeFileSync(tempPath, Buffer.alloc(0));

      projectMediaUploads.set(uploadId, {
        projectId,
        tempPath,
        finalPath: paths.filePath,
        metaPath: paths.metaPath,
        mimeType: sanitizeMediaMimeType(body.mimeType),
        bytesWritten: 0,
        createdAt: Date.now(),
      });
      return res.json({ uploadId });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to start media upload.';
      return res.status(500).json({ error: message });
    }
  });

  app.post(
    '/api/projects/:projectId/media/upload/chunk',
    express.raw({ type: 'application/octet-stream', limit: '25mb' }),
    (req, res) => {
      try {
        const projectId = sanitizeSafeMediaKey(req.params.projectId);
        const uploadId = String(req.query.uploadId || '');
        const session = projectMediaUploads.get(uploadId);
        if (!session || !projectId || session.projectId !== projectId) {
          return res.status(404).json({ error: 'Media upload session not found.' });
        }
        const buf = req.body as Buffer;
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
          return res.status(400).json({ error: 'Empty media chunk.' });
        }
        fs.appendFileSync(session.tempPath, buf);
        session.bytesWritten += buf.length;
        return res.json({ ok: true, bytesWritten: session.bytesWritten });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to write media chunk.';
        return res.status(500).json({ error: message });
      }
    }
  );

  app.post('/api/projects/:projectId/media/upload/finish', (req, res) => {
    try {
      const projectId = sanitizeSafeMediaKey(req.params.projectId);
      const { uploadId } = (req.body || {}) as { uploadId?: string };
      const session = uploadId ? projectMediaUploads.get(uploadId) : undefined;
      if (
        !session ||
        !projectId ||
        session.projectId !== projectId ||
        !fs.existsSync(session.tempPath)
      ) {
        return res.status(404).json({ error: 'Media upload session not found.' });
      }
      projectMediaUploads.delete(uploadId!);
      fs.renameSync(session.tempPath, session.finalPath);
      const stat = fs.statSync(session.finalPath);
      writeFileAtomic(
        session.metaPath,
        JSON.stringify({
          mimeType: session.mimeType,
          sizeBytes: stat.size,
          updatedAt: Date.now(),
        })
      );
      return res.json({ ok: true, sizeBytes: stat.size, mimeType: session.mimeType });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to finalize media upload.';
      return res.status(500).json({ error: message });
    }
  });

  // Merge rendered parts (plus optional Intro/Outro title cards) into a single full-chapter MP4
  app.post('/api/renders/merge-chapter', async (req, res) => {
    const tmpDir = path.join('/tmp', `komacut_merge_${crypto.randomUUID()}`);
    try {
      const {
        renderIds,
        outputName,
        width,
        height,
        fps,
        introCard,
        outroCard,
        fadeAudio,
      } = req.body as {
        renderIds?: string[];
        outputName?: string;
        width?: number;
        height?: number;
        fps?: number;
        introCard?: { enabled?: boolean; title?: string; subtitle?: string; durationSec?: number };
        outroCard?: { enabled?: boolean; title?: string; subtitle?: string; durationSec?: number };
        fadeAudio?: boolean;
      };

      if (!Array.isArray(renderIds) || renderIds.length === 0) {
        return res.status(400).json({ error: 'Select at least one rendered part to merge.' });
      }

      const manifest = readRendersManifest();
      const partPaths: string[] = [];
      let detectedWidth = Number(width) || 0;
      let detectedHeight = Number(height) || 0;
      let detectedFps = Number(fps) || 0;

      for (const rawId of renderIds) {
        if (typeof rawId !== 'string') continue;
        const entry = manifest.find((r) => r.id === rawId);
        const safePath = entry ? getSafeRenderPath(entry.filename) : null;
        if (!entry || !safePath || !fs.existsSync(safePath)) {
          return res.status(404).json({ error: `Rendered part not found on disk: ${rawId}` });
        }
        partPaths.push(safePath);
        if (!detectedWidth) detectedWidth = entry.width || 1920;
        if (!detectedHeight) detectedHeight = entry.height || 1080;
        if (!detectedFps) detectedFps = entry.fps || 30;
      }

      if (partPaths.length === 0) {
        return res.status(400).json({ error: 'No valid rendered part files were found.' });
      }

      const outW = Math.max(640, Math.min(1920, detectedWidth || 1920));
      const outH = Math.max(360, Math.min(1080, detectedHeight || 1080));
      const outFps = Math.max(24, Math.min(60, detectedFps || 30));

      fs.mkdirSync(tmpDir, { recursive: true });
      const segmentPaths: string[] = [];

      if (introCard?.enabled) {
        const introPath = path.join(tmpDir, 'intro_card.mp4');
        await renderTitleCardSegment({
          title: String(introCard.title || outputName || 'Berserk · Full Chapter').slice(0, 120),
          subtitle: String(introCard.subtitle || '').slice(0, 140),
          durationSec: Math.max(1.5, Math.min(8, Number(introCard.durationSec) || 2.5)),
          width: outW,
          height: outH,
          fps: outFps,
          variant: 'intro',
          outPath: introPath,
        });
        segmentPaths.push(introPath);
      }

      segmentPaths.push(...partPaths);

      if (outroCard?.enabled) {
        const outroPath = path.join(tmpDir, 'outro_card.mp4');
        await renderTitleCardSegment({
          title: String(outroCard.title || 'End of Chapter').slice(0, 120),
          subtitle: String(outroCard.subtitle || 'Subscribe for the next chapter').slice(0, 140),
          durationSec: Math.max(1.5, Math.min(8, Number(outroCard.durationSec) || 3)),
          width: outW,
          height: outH,
          fps: outFps,
          variant: 'outro',
          outPath: outroPath,
        });
        segmentPaths.push(outroPath);
      }

      ensureRendersDir();
      const mergeId = `chapter-${crypto.randomUUID().slice(0, 8)}`;
      const cleanProjectName = String(outputName || 'Merged Full Chapter').slice(0, 100);
      const safeFilePrefix = sanitizeSafeSegment(cleanProjectName, 'merged_chapter');
      const filename = `${safeFilePrefix}_${Date.now()}_${mergeId}.mp4`;
      const persistedPath = path.join(RENDERS_UPLOAD_DIR, filename);

      const result = await mergeChapterSegmentsWithFfmpeg({
        segmentPaths,
        width: outW,
        height: outH,
        fps: outFps,
        fadeAudio: fadeAudio !== false,
        outPath: persistedPath,
      });

      const savedEntry: ServerSavedRender = {
        id: mergeId,
        projectId: 'merged-chapter',
        projectName: cleanProjectName,
        filename,
        sizeBytes: result.sizeBytes,
        fps: outFps,
        width: outW,
        height: outH,
        durationSec: result.durationSec,
        clipRange: 'full',
        engineLabel: `Chapter Merger (${partPaths.length} parts · FFmpeg)`,
        createdAt: Date.now(),
      };

      const nextManifest = [savedEntry, ...readRendersManifest().filter((r) => r.id !== mergeId)];
      writeRendersManifest(nextManifest);

      return res.json({
        renderRecord: {
          ...savedEntry,
          downloadUrl: `/api/renders/file/${encodeURIComponent(savedEntry.id)}`,
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to merge chapter parts.';
      console.error('[/api/renders/merge-chapter]', message);
      return res.status(500).json({ error: message });
    } finally {
      if (fs.existsSync(tmpDir)) {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  // 5. Autonomous Video Watch & Self-Fix Endpoints
  app.post('/api/video/watch', async (req, res) => {
    let tempVideoPath: string | null = null;
    try {
      const {
        jobId,
        videoBase64,
        pages,
        cues,
        settings,
        scriptRaw,
        targetScore,
        skipAi,
      } = req.body as {
        jobId?: string;
        videoBase64?: string;
        pages?: MangaPageItem[];
        cues?: SubtitleCue[];
        settings?: SpreadSettings;
        scriptRaw?: string;
        targetScore?: number;
        skipAi?: boolean;
      };

      if (!Array.isArray(pages) || !Array.isArray(cues) || !settings) {
        return res.status(400).json({ error: 'Project state (pages, cues, settings) is required.' });
      }

      let videoPath: string | null = null;
      if (jobId) {
        const job = renderJobs.get(jobId);
        if (job && fs.existsSync(job.outputPath)) {
          videoPath = job.outputPath;
        } else {
          const savedEntry = readRendersManifest().find((r) => r.id === jobId);
          const savedPath = savedEntry ? getSafeRenderPath(savedEntry.filename) : null;
          if (savedPath && fs.existsSync(savedPath)) {
            videoPath = savedPath;
          }
        }
      }

      if (!videoPath && videoBase64) {
        const commaIdx = videoBase64.indexOf(',');
        const rawB64 = commaIdx >= 0 ? videoBase64.slice(commaIdx + 1) : videoBase64;
        tempVideoPath = path.join('/tmp', `komacut_watch_upload_${crypto.randomUUID()}.mp4`);
        fs.writeFileSync(tempVideoPath, Buffer.from(rawB64, 'base64'));
        videoPath = tempVideoPath;
      }

      if (!videoPath) {
        return res.status(400).json({ error: 'Either a valid jobId or videoBase64 MP4 is required.' });
      }

      const { report, visuals } = await watchAndCritiqueVideo({
        videoPath,
        pages,
        cues,
        settings,
        scriptRaw,
        targetScore: targetScore ?? 85,
        skipAi: Boolean(skipAi),
      });

      return res.json({
        report,
        meta: visuals.meta,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Video watch analysis failed.';
      console.error('[/api/video/watch]', message);
      return res.status(500).json({ error: message });
    } finally {
      if (tempVideoPath && fs.existsSync(tempVideoPath)) {
        fs.rmSync(tempVideoPath, { force: true });
      }
    }
  });

  app.post('/api/video/apply-fixes', (req, res) => {
    try {
      const { pages, cues, settings, patches, totalDurationSec } = req.body as {
        pages?: MangaPageItem[];
        cues?: SubtitleCue[];
        settings?: SpreadSettings;
        patches?: VideoCritiquePatch;
        totalDurationSec?: number;
      };
      if (!Array.isArray(pages) || !Array.isArray(cues) || !settings || !patches) {
        return res.status(400).json({ error: 'pages, cues, settings, and patches are required.' });
      }
      const patched = applyCritiquePatches(
        { pages, cues, settings, totalDurationSec },
        patches
      );
      return res.json(patched);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to apply video critique fixes.';
      return res.status(500).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`KomaCut Studio server running on http://localhost:${PORT}`);
  });
}

startServer();
