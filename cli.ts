import { GoogleGenAI, Type } from '@google/genai';
import { loadImage } from '@napi-rs/canvas';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import type {
  BlurRegion,
  MangaPageItem,
  PageWindow,
  SpreadSettings,
  SubtitleCue,
} from './src/types/manga';
import {
  CLI_HELP_TEXT,
  deriveDefaultSrtPath,
  parseCliArgs,
  resolveImagePaths,
} from './src/utils/cliHelpers';
import {
  createDemoAlignedCues,
  createDemoPages,
  DEFAULT_SPREAD_SETTINGS,
  DEMO_FILENAME_LIST,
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

async function runAutoSync(
  audioPath: string,
  cues: SubtitleCue[],
  totalDurationSec: number
): Promise<SubtitleCue[]> {
  const ai = getGeminiClient();
  const audioBase64 = fs.readFileSync(audioPath).toString('base64');
  const mimeType = getMimeTypeForFile(audioPath);

  const cueListText = cues
    .map((c, idx) => `${idx + 1}. [id=${c.id}, Page ${c.pageNumber}] ${c.text}`)
    .join('\n');

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: {
      parts: [
        { inlineData: { mimeType, data: audioBase64 } },
        {
          text: `Listen carefully to the voice-over audio (duration ~${totalDurationSec.toFixed(
            2
          )}s). Align each exact narration line below to the precise moment it begins and ends. Keep timestamps non-overlapping and strictly within [0, ${totalDurationSec.toFixed(
            2
          )}].\n\n${cueListText}`,
        },
      ],
    },
    config: {
      systemInstruction:
        'You are a precision audio-to-script forced aligner. Output accurate timestamps in seconds.',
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

  return cues.map((cue) => {
    const hit = map.get(cue.id);
    if (!hit) return cue;
    return {
      ...cue,
      startSec: Number(Math.max(0, hit.startSec).toFixed(2)),
      endSec: Number(Math.max(hit.startSec + 0.3, hit.endSec).toFixed(2)),
    };
  });
}

async function runAutoBlurForPage(page: MangaPageItem): Promise<BlurRegion[]> {
  if (!fs.existsSync(page.url)) return page.blurs;
  const ai = getGeminiClient();
  const imageBase64 = fs.readFileSync(page.url).toString('base64');
  const mimeType = getMimeTypeForFile(page.url);

  const response = await ai.models.generateContent({
    model: 'gemini-4-hydrogen',
    contents: {
      parts: [
        { inlineData: { mimeType, data: imageBase64 } },
        {
          text: 'Inspect this manga page for any exposed nudity or extreme graphic gore that should be blurred for YouTube safety. Return normalized bounding boxes [x, y, w, h] between 0 and 1. Return an empty array if none are present.',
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

  const added: BlurRegion[] = detected.map((r, idx) => ({
    id: `ai-blur-${page.id}-${idx}`,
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

  return [...page.blurs, ...added];
}

async function main() {
  const args = process.argv.slice(2);

  // Internal parallel chunk worker entrypoint: --internal-chunk <jobJson> <startFrame> <endFrame> <outMp4>
  if (args[0] === '--internal-chunk') {
    const [, jobJsonPath, startStr, endStr, chunkOut] = args;
    const job = JSON.parse(fs.readFileSync(jobJsonPath, 'utf8')) as {
      pages: MangaPageItem[];
      windows: PageWindow[];
      cues: SubtitleCue[];
      settings: SpreadSettings;
      width: number;
      height: number;
      fps: number;
      durationSec: number;
    };
    await renderHeadlessMp4({
      ...job,
      startFrame: Number(startStr),
      endFrame: Number(endStr),
      noAudio: true,
      workers: 1,
      outPath: chunkOut,
    });
    return;
  }

  const opts = parseCliArgs(args);
  const log = (msg: string) => {
    process.stderr.write(`${msg}\n`);
  };

  if (opts.help) {
    process.stdout.write(CLI_HELP_TEXT);
    return;
  }

  let pages: MangaPageItem[] = [];
  let filenameListRaw = '';
  let scriptRaw = '';
  let cues: SubtitleCue[] = [];
  let settings: SpreadSettings = {
    ...DEFAULT_SPREAD_SETTINGS,
    staggerDelay: opts.staggerDelay,
    transDuration: opts.transDuration,
    subtitleFontSize: opts.subtitleFontSize,
    autoWideSpreads: opts.autoWideSpreads,
    showSubtitles: opts.burnSubtitles,
    showColumnBadges: opts.showBadges,
  };
  let audioPath: string | undefined = opts.audioPath
    ? path.resolve(opts.audioPath)
    : undefined;
  let bgmPath: string | undefined = opts.bgmPath ? path.resolve(opts.bgmPath) : undefined;

  if (bgmPath && !fs.existsSync(bgmPath)) {
    throw new Error(`BGM audio file not found: ${bgmPath}`);
  }

  if (opts.demo) {
    pages = createDemoPages();
    filenameListRaw = DEMO_FILENAME_LIST;
    scriptRaw = DEMO_SCRIPT_TEXT;
    cues = createDemoAlignedCues();
    if (!audioPath) {
      const demoAudio = path.resolve(
        'public/assets/aistudio/voice_over_for_the_four_pages_ae03d1fd.mp3'
      );
      if (fs.existsSync(demoAudio)) {
        audioPath = demoAudio;
      }
    }
  }

  if (opts.images.length > 0) {
    const resolvedPaths = resolveImagePaths(opts.images);
    if (resolvedPaths.length === 0) {
      throw new Error('No image files found matching --images.');
    }

    let orderedPaths = resolvedPaths;
    if (opts.orderPath) {
      filenameListRaw = fs.readFileSync(path.resolve(opts.orderPath), 'utf8');
      const orderList = parseFileNameList(filenameListRaw);
      const wrapped = resolvedPaths.map((p) => ({ name: path.basename(p), fullPath: p }));
      const matched = matchFilesToOrderList(wrapped, orderList);
      orderedPaths = [...matched.ordered, ...matched.unusedFiles].map((item) => item.fullPath);
    }

    pages = await Promise.all(
      orderedPaths.map(async (filePath, idx) => {
        const img = await loadImage(fs.readFileSync(filePath));
        return {
          id: `cli-page-${idx + 1}`,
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

  if (opts.projectPath) {
    const proj = JSON.parse(fs.readFileSync(path.resolve(opts.projectPath), 'utf8'));
    if (typeof proj.filenameListRaw === 'string' && !filenameListRaw) {
      filenameListRaw = proj.filenameListRaw;
    }
    if (typeof proj.scriptRaw === 'string') scriptRaw = proj.scriptRaw;
    if (Array.isArray(proj.cues)) cues = proj.cues;
    if (proj.settings) {
      settings = {
        ...settings,
        ...proj.settings,
        showSubtitles: opts.burnSubtitles,
        showColumnBadges: opts.showBadges,
      };
    }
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

  if (opts.blursPath) {
    const blurMap = JSON.parse(fs.readFileSync(path.resolve(opts.blursPath), 'utf8')) as Record<
      string,
      BlurRegion[]
    >;
    pages = pages.map((page, idx) => {
      const byName = blurMap[page.name];
      const byIndex = blurMap[String(idx + 1)];
      const regions = byName || byIndex;
      return regions ? { ...page, blurs: regions } : page;
    });
  }

  if (pages.length === 0) {
    throw new Error('No pages loaded. Pass --images <path> or --demo. Run --help for usage.');
  }

  const audioDurationSec = audioPath ? await probeAudioDurationSec(audioPath) : 0;

  if (opts.scriptPath) {
    scriptRaw = fs.readFileSync(path.resolve(opts.scriptPath), 'utf8');
    const parsed = parseSubtitleScript(scriptRaw);
    const targetDur = audioDurationSec > 0 ? audioDurationSec : Math.max(8, parsed.length * 8);
    cues = buildInitialCuesFromScript(parsed, targetDur);
  }

  if (opts.autoSync) {
    if (!audioPath) throw new Error('--auto-sync requires --audio (or --demo).');
    if (cues.length === 0) throw new Error('--auto-sync requires --script (or --demo).');
    log(`[komacut] Auto-aligning ${cues.length} cues to audio via Gemini...`);
    cues = await runAutoSync(audioPath, cues, audioDurationSec);
  }

  if (opts.autoBlur) {
    log(`[komacut] Scanning ${pages.length} page(s) for blur regions via Gemini...`);
    pages = await Promise.all(
      pages.map(async (p) => ({
        ...p,
        blurs: await runAutoBlurForPage(p),
      }))
    );
  }

  let timeline = computePageWindows(pages, cues, settings, audioDurationSec);
  let windows = timeline.windows;
  let totalDuration = timeline.totalDuration;
  let renderDuration = opts.maxDurationSec
    ? Math.min(totalDuration, opts.maxDurationSec)
    : totalDuration;

  const outPath = path.resolve(opts.outPath);
  const parsedOut = path.parse(outPath);
  const outBase = path.join(parsedOut.dir, parsedOut.name);
  const srtPath = deriveDefaultSrtPath(outPath, opts.srtPath);

  const persistArtifacts = () => {
    fs.mkdirSync(path.dirname(srtPath), { recursive: true });
    if (cues.length > 0) {
      fs.writeFileSync(srtPath, exportToSrt(cues), 'utf8');
    }
    if (opts.saveProjectPath) {
      const projectSavePath = path.resolve(opts.saveProjectPath);
      fs.mkdirSync(path.dirname(projectSavePath), { recursive: true });
      fs.writeFileSync(
        projectSavePath,
        JSON.stringify(
          {
            version: 2,
            filenameListRaw,
            scriptRaw,
            cues,
            settings,
            bgm: bgmPath
              ? { path: bgmPath, volume: opts.bgmVolume, autoDuck: opts.autoDuck }
              : null,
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
  };

  persistArtifacts();

  let mp4Result: { outPath: string; totalFrames: number; sizeBytes: number } | null = null;
  let watchReport: VideoWatchReport | null = null;
  let critiquePath: string | null = null;
  let contactSheetPath: string | null = null;
  const refinementHistory: {
    round: number;
    overallScore: number;
    passed: boolean;
    summary: string;
    issueCount: number;
    appliedChanges: string[];
  }[] = [];

  const saveWatchOutputs = (report: VideoWatchReport, sheetBuf: Buffer) => {
    critiquePath = `${outBase}.critique.json`;
    contactSheetPath = `${outBase}.sheet.jpg`;
    fs.mkdirSync(path.dirname(critiquePath), { recursive: true });
    const { contactSheetDataUrl: _omit, ...serializableReport } = report;
    fs.writeFileSync(critiquePath, JSON.stringify(serializableReport, null, 2), 'utf8');
    fs.writeFileSync(contactSheetPath, sheetBuf);
  };

  // If user passed an existing MP4 via --watch <file> without rendering first (or pre-fix before render)
  if (opts.watch && opts.watchPath) {
    const targetVideo = path.resolve(opts.watchPath);
    log(`[komacut] Watching video ${targetVideo}...`);
    const watched = await watchAndCritiqueVideo({
      videoPath: targetVideo,
      pages,
      cues,
      settings,
      scriptRaw,
      targetScore: opts.targetScore,
    });
    watchReport = watched.report;
    saveWatchOutputs(watched.report, watched.visuals.contactSheetBuffer);

    let appliedChanges: string[] = [];
    if (opts.autoFix && shouldContinueRefining(watched.report, opts.targetScore)) {
      const patched = applyCritiquePatches(
        { pages, cues, settings, totalDurationSec: totalDuration },
        watched.report.patches
      );
      pages = patched.pages;
      cues = patched.cues;
      settings = patched.settings;
      appliedChanges = patched.appliedChanges;
      timeline = computePageWindows(pages, cues, settings, audioDurationSec);
      windows = timeline.windows;
      totalDuration = timeline.totalDuration;
      renderDuration = opts.maxDurationSec
        ? Math.min(totalDuration, opts.maxDurationSec)
        : totalDuration;
      persistArtifacts();
      log(`[komacut] Applied ${appliedChanges.length} pre-render fix(es) from watched video.`);
    }

    refinementHistory.push({
      round: 0,
      overallScore: watched.report.overallScore,
      passed: watched.report.passed,
      summary: watched.report.summary,
      issueCount: watched.report.issues.length,
      appliedChanges,
    });
  }

  if (!opts.dryRun) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const targetWidth = opts.resolution === '1080p' ? 1920 : 1280;
    const targetHeight = opts.resolution === '1080p' ? 1080 : 720;

    if (opts.autoFix) {
      let lastRenderedWidth = 0;
      let lastRenderedFps = 0;

      for (let round = 1; round <= opts.fixRounds; round++) {
        const isLastPossible = round === opts.fixRounds;
        const passWidth = isLastPossible ? targetWidth : 1280;
        const passHeight = isLastPossible ? targetHeight : 720;
        const passFps = isLastPossible ? opts.fps : Math.min(opts.fps, 24);

        log(
          `[komacut] Auto-Fix Round ${round}/${opts.fixRounds}: rendering ${passWidth}x${passHeight} @ ${passFps}fps...`
        );

        mp4Result = await renderHeadlessMp4({
          pages,
          windows,
          cues,
          settings,
          audioPath,
          bgmPath,
          bgmVolume: opts.bgmVolume,
          autoDuck: opts.autoDuck,
          workers: opts.workers,
          outPath,
          width: passWidth,
          height: passHeight,
          fps: passFps,
          durationSec: renderDuration,
          onProgress: (frame, total) => {
            if (!opts.json) log(`[komacut] Frame ${frame}/${total}`);
          },
        });
        lastRenderedWidth = passWidth;
        lastRenderedFps = passFps;

        log(`[komacut] Watching Round ${round} video via Gemini multimodal reviewer...`);
        const watched = await watchAndCritiqueVideo({
          videoPath: outPath,
          pages,
          cues,
          settings,
          scriptRaw,
          targetScore: opts.targetScore,
        });
        watchReport = watched.report;
        saveWatchOutputs(watched.report, watched.visuals.contactSheetBuffer);

        if (!isLastPossible && shouldContinueRefining(watched.report, opts.targetScore)) {
          const patched = applyCritiquePatches(
            { pages, cues, settings, totalDurationSec: totalDuration },
            watched.report.patches
          );
          pages = patched.pages;
          cues = patched.cues;
          settings = patched.settings;
          timeline = computePageWindows(pages, cues, settings, audioDurationSec);
          windows = timeline.windows;
          totalDuration = timeline.totalDuration;
          renderDuration = opts.maxDurationSec
            ? Math.min(totalDuration, opts.maxDurationSec)
            : totalDuration;
          persistArtifacts();

          refinementHistory.push({
            round,
            overallScore: watched.report.overallScore,
            passed: watched.report.passed,
            summary: watched.report.summary,
            issueCount: watched.report.issues.length,
            appliedChanges: patched.appliedChanges,
          });
          log(
            `[komacut] Round ${round} score ${watched.report.overallScore}/100 — applied ${patched.appliedChanges.length} fix(es), re-rendering...`
          );
          if (patched.appliedChanges.length === 0) break;
        } else {
          refinementHistory.push({
            round,
            overallScore: watched.report.overallScore,
            passed: watched.report.passed,
            summary: watched.report.summary,
            issueCount: watched.report.issues.length,
            appliedChanges: [],
          });
          log(`[komacut] Round ${round} score ${watched.report.overallScore}/100 — refinement complete.`);
          break;
        }
      }

      // If final approved pass was a fast 720p check pass but user asked for 1080p/higher fps, render final master
      if (lastRenderedWidth !== targetWidth || lastRenderedFps !== opts.fps) {
        log(`[komacut] Rendering final master ${targetWidth}x${targetHeight} @ ${opts.fps}fps...`);
        mp4Result = await renderHeadlessMp4({
          pages,
          windows,
          cues,
          settings,
          audioPath,
          bgmPath,
          bgmVolume: opts.bgmVolume,
          autoDuck: opts.autoDuck,
          workers: opts.workers,
          outPath,
          width: targetWidth,
          height: targetHeight,
          fps: opts.fps,
          durationSec: renderDuration,
        });
      }
    } else {
      log(
        `[komacut] Rendering ${pages.length} pages (${targetWidth}x${targetHeight} @ ${opts.fps}fps, ${renderDuration.toFixed(
          2
        )}s, workers=${opts.workers})...`
      );

      mp4Result = await renderHeadlessMp4({
        pages,
        windows,
        cues,
        settings,
        audioPath,
        bgmPath,
        bgmVolume: opts.bgmVolume,
        autoDuck: opts.autoDuck,
        workers: opts.workers,
        outPath,
        width: targetWidth,
        height: targetHeight,
        fps: opts.fps,
        durationSec: renderDuration,
        onProgress: (frame, total) => {
          if (!opts.json) {
            log(`[komacut] Frame ${frame}/${total}`);
          }
        },
      });

      if (opts.watch && !opts.watchPath) {
        log(`[komacut] Watching rendered MP4 via Gemini multimodal reviewer...`);
        const watched = await watchAndCritiqueVideo({
          videoPath: outPath,
          pages,
          cues,
          settings,
          scriptRaw,
          targetScore: opts.targetScore,
        });
        watchReport = watched.report;
        saveWatchOutputs(watched.report, watched.visuals.contactSheetBuffer);
      }
    }
  }

  let youtubeOutputs:
    | {
        chaptersPath: string;
        metadataPath: string;
        thumbnailPath: string;
        title: string;
        chaptersCount: number;
      }
    | null = null;

  if (opts.youtube) {
    const ytPack = buildYouTubePackage(pages, cues, opts.title);
    const chaptersPath = `${outBase}.chapters.txt`;
    const metadataPath = `${outBase}.youtube.json`;
    const thumbnailPath = `${outBase}.thumb.jpg`;

    fs.mkdirSync(path.dirname(chaptersPath), { recursive: true });
    fs.writeFileSync(chaptersPath, ytPack.chaptersText, 'utf8');
    fs.writeFileSync(metadataPath, JSON.stringify(ytPack, null, 2), 'utf8');

    const thumbIdx = Math.min(pages.length - 1, Math.max(0, opts.thumbPage - 1));
    await renderHeadlessThumbnail({
      page: pages[thumbIdx],
      titleText: ytPack.title,
      outPath: thumbnailPath,
    });

    youtubeOutputs = {
      chaptersPath,
      metadataPath,
      thumbnailPath,
      title: ytPack.title,
      chaptersCount: ytPack.chapters.length,
    };
  }

  const serializableWatchReport = watchReport
    ? (({ contactSheetDataUrl: _omit, ...rest }) => rest)(watchReport)
    : null;

  const summary = {
    ok: true,
    dryRun: opts.dryRun,
    mp4Path: mp4Result ? mp4Result.outPath : null,
    sizeBytes: mp4Result ? mp4Result.sizeBytes : 0,
    totalFrames: mp4Result ? mp4Result.totalFrames : 0,
    workers: opts.workers,
    srtPath: cues.length > 0 ? srtPath : null,
    projectJsonPath: opts.saveProjectPath ? path.resolve(opts.saveProjectPath) : null,
    critiquePath,
    contactSheetPath,
    watchReport: serializableWatchReport,
    refinementHistory: refinementHistory.length > 0 ? refinementHistory : undefined,
    youtube: youtubeOutputs,
    durationSec: Number(renderDuration.toFixed(2)),
    fullTimelineDurationSec: Number(totalDuration.toFixed(2)),
    pages: pages.map((p, idx) => ({
      pageNumber: idx + 1,
      name: p.name,
      width: p.width,
      height: p.height,
      slot: windows[idx]?.slot,
      cameraPreset: p.cameraPreset ?? 'scroll',
      blurCount: p.blurs.length,
    })),
    cueCount: cues.length,
  };

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    log(
      opts.dryRun
        ? `[komacut] Dry run complete. SRT: ${summary.srtPath ?? 'none'}`
        : `[komacut] Render complete: ${summary.mp4Path} (${(
            summary.sizeBytes /
            (1024 * 1024)
          ).toFixed(2)} MB)`
    );
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: message })}\n`);
  } else {
    process.stderr.write(`[komacut] Error: ${message}\n`);
  }
  process.exit(1);
});
