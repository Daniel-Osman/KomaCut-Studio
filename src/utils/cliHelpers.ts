import fs from 'fs';
import path from 'path';

export interface CliOptions {
  help: boolean;
  demo: boolean;
  images: string[];
  orderPath?: string;
  scriptPath?: string;
  audioPath?: string;
  bgmPath?: string;
  bgmVolume: number;
  autoDuck: boolean;
  projectPath?: string;
  blursPath?: string;
  outPath: string;
  srtPath?: string;
  saveProjectPath?: string;
  resolution: '1080p' | '720p';
  fps: number;
  workers: number;
  maxDurationSec?: number;
  burnSubtitles: boolean;
  showBadges: boolean;
  autoWideSpreads: boolean;
  staggerDelay: number;
  transDuration: number;
  subtitleFontSize: number;
  autoSync: boolean;
  autoBlur: boolean;
  watch: boolean;
  watchPath?: string;
  autoFix: boolean;
  fixRounds: number;
  targetScore: number;
  youtube: boolean;
  thumbPage: number;
  title?: string;
  dryRun: boolean;
  json: boolean;
}

export const CLI_HELP_TEXT = `KomaCut Studio CLI — Headless Manga Storytelling Video Pipeline

Usage:
  npx tsx cli.ts [options]

Inputs:
  --images <path...>       Image file(s) or directory containing manga scans
  --order <file>           Optional filename order list (<files names /> or plain lines)
  --script <file>          Narration script file ([Page 01] / <substitute /> format)
  --audio <file>           Voice-over audio file (.wav, .mp3, .m4a)
  --bgm <file>             Optional background music track (looped automatically)
  --bgm-volume <0..1>      Background music mix level (default: 0.35)
  --no-duck                Disable automatic music ducking during narration
  --project <file>         Load existing komacut-project.json (merges blurs/cues/settings)
  --blurs <file>           Optional JSON map of page filename/index to BlurRegion[]
  --demo                   Use built-in 4-page Berserk demo assets and Arabic audio

AI Automation & Self-Fix (requires GEMINI_API_KEY in env):
  --auto-sync              Align narration script cues to voice-over via Gemini
  --auto-blur              Detect nudity / graphic gore regions on pages via Gemini
  --watch [mp4]            Watch rendered MP4 (visuals + audio) and output critique + patches
  --auto-fix               Autonomous loop: render -> watch -> patch fixes -> re-render
  --fix-rounds <1..3>      Max self-correction render rounds (default: 2)
  --target-score <1..100>  Quality score threshold to pass early (default: 85)

Output & Render Settings:
  --out <file>             Output MP4 path (default: ./komacut-output.mp4)
  --srt <file>             Output SRT path (default: <out>.srt)
  --save-project <file>    Save komacut-project.json for handoff to Web Studio UI
  --resolution <1080p|720p> Video resolution (default: 1080p)
  --fps <number>           Frame rate 15-60 (default: 30)
  --workers <1..8>         Parallel render workers for long chapters (default: 1)
  --duration <sec>         Optional clip cap in seconds (useful for fast test renders)
  --no-subtitles           Disable burned-in subtitles in MP4 (SRT still exported)
  --show-badges            Include LEFT/RIGHT reading-order helper badges
  --no-auto-wide           Disable automatic 16:9 panning on wide double-page spreads
  --stagger <sec>          Left-page stagger delay in seconds (default: 2.2)
  --trans <sec>            Slide in/out transition duration in seconds (default: 0.85)
  --sub-size <px>          Subtitle font size at 1080p (default: 34)

YouTube Packaging:
  --youtube                Export <out>.chapters.txt, <out>.youtube.json, and <out>.thumb.jpg
  --thumb-page <N>         1-based page number to render for the thumbnail (default: 1)
  --title <text>           Custom title for YouTube metadata and thumbnail overlay

Agent & Automation Flags:
  --dry-run                Parse inputs, run optional AI steps, write SRT/JSON, skip MP4
  --json                   Print machine-readable JSON result to stdout (logs go to stderr)
  -h, --help               Show this help message
`;

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.svg']);

export function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    demo: false,
    images: [],
    bgmVolume: 0.35,
    autoDuck: true,
    outPath: 'komacut-output.mp4',
    resolution: '1080p',
    fps: 30,
    workers: 1,
    burnSubtitles: true,
    showBadges: false,
    autoWideSpreads: true,
    staggerDelay: 2.2,
    transDuration: 0.85,
    subtitleFontSize: 34,
    autoSync: false,
    autoBlur: false,
    watch: false,
    autoFix: false,
    fixRounds: 2,
    targetScore: 85,
    youtube: false,
    thumbPage: 1,
    dryRun: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for flag ${arg}`);
      }
      return argv[++i];
    };

    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '--demo':
        opts.demo = true;
        break;
      case '--images': {
        while (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          const val = argv[++i];
          for (const part of val.split(',')) {
            const trimmed = part.trim();
            if (trimmed) opts.images.push(trimmed);
          }
        }
        if (opts.images.length === 0) {
          throw new Error('Missing value for flag --images');
        }
        break;
      }
      case '--order':
        opts.orderPath = next();
        break;
      case '--script':
        opts.scriptPath = next();
        break;
      case '--audio':
        opts.audioPath = next();
        break;
      case '--bgm':
        opts.bgmPath = next();
        break;
      case '--bgm-volume': {
        const vol = Number(next());
        if (!Number.isFinite(vol) || vol < 0 || vol > 1) {
          throw new Error('Invalid --bgm-volume. Expected number between 0 and 1.');
        }
        opts.bgmVolume = vol;
        break;
      }
      case '--no-duck':
        opts.autoDuck = false;
        break;
      case '--project':
        opts.projectPath = next();
        break;
      case '--blurs':
        opts.blursPath = next();
        break;
      case '--out':
        opts.outPath = next();
        break;
      case '--srt':
        opts.srtPath = next();
        break;
      case '--save-project':
        opts.saveProjectPath = next();
        break;
      case '--resolution': {
        const res = next();
        if (res !== '1080p' && res !== '720p') {
          throw new Error(`Invalid --resolution "${res}". Expected 1080p or 720p.`);
        }
        opts.resolution = res;
        break;
      }
      case '--fps': {
        const fps = Number(next());
        if (!Number.isFinite(fps) || fps < 15 || fps > 60) {
          throw new Error('Invalid --fps. Expected number between 15 and 60.');
        }
        opts.fps = Math.round(fps);
        break;
      }
      case '--workers': {
        const w = Number(next());
        if (!Number.isFinite(w) || w < 1 || w > 8) {
          throw new Error('Invalid --workers. Expected integer between 1 and 8.');
        }
        opts.workers = Math.round(w);
        break;
      }
      case '--duration': {
        const dur = Number(next());
        if (!Number.isFinite(dur) || dur <= 0) {
          throw new Error('Invalid --duration. Expected positive number of seconds.');
        }
        opts.maxDurationSec = dur;
        break;
      }
      case '--stagger':
        opts.staggerDelay = Math.max(0.2, Number(next()) || 2.2);
        break;
      case '--trans':
        opts.transDuration = Math.max(0.2, Number(next()) || 0.85);
        break;
      case '--sub-size':
        opts.subtitleFontSize = Math.max(16, Math.min(72, Number(next()) || 34));
        break;
      case '--no-subtitles':
        opts.burnSubtitles = false;
        break;
      case '--show-badges':
        opts.showBadges = true;
        break;
      case '--no-auto-wide':
        opts.autoWideSpreads = false;
        break;
      case '--auto-sync':
        opts.autoSync = true;
        break;
      case '--auto-blur':
        opts.autoBlur = true;
        break;
      case '--watch':
        opts.watch = true;
        if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          opts.watchPath = argv[++i];
        }
        break;
      case '--auto-fix':
        opts.autoFix = true;
        opts.watch = true;
        break;
      case '--fix-rounds': {
        const r = Number(next());
        if (!Number.isFinite(r) || r < 1 || r > 3) {
          throw new Error('Invalid --fix-rounds. Expected integer between 1 and 3.');
        }
        opts.fixRounds = Math.round(r);
        break;
      }
      case '--target-score': {
        const s = Number(next());
        if (!Number.isFinite(s) || s < 1 || s > 100) {
          throw new Error('Invalid --target-score. Expected number between 1 and 100.');
        }
        opts.targetScore = Math.round(s);
        break;
      }
      case '--youtube':
        opts.youtube = true;
        break;
      case '--thumb-page': {
        const p = Number(next());
        if (!Number.isFinite(p) || p < 1) {
          throw new Error('Invalid --thumb-page. Expected integer >= 1.');
        }
        opts.thumbPage = Math.round(p);
        break;
      }
      case '--title':
        opts.title = next();
        break;
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--json':
        opts.json = true;
        break;
      default:
        throw new Error(`Unknown CLI flag: ${arg}`);
    }
  }

  return opts;
}

/**
 * Expands files and directories into sorted image file paths.
 */
export function resolveImagePaths(inputs: string[]): string[] {
  const collected: string[] = [];

  for (const input of inputs) {
    const resolved = path.resolve(input);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Image path does not exist: ${input}`);
    }
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      const entries = fs
        .readdirSync(resolved)
        .filter((name) => IMAGE_EXTS.has(path.extname(name).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      for (const entry of entries) {
        collected.push(path.join(resolved, entry));
      }
    } else if (stat.isFile()) {
      collected.push(resolved);
    }
  }

  return collected;
}

export function deriveDefaultSrtPath(outPath: string, explicitSrtPath?: string): string {
  if (explicitSrtPath) return path.resolve(explicitSrtPath);
  const parsed = path.parse(path.resolve(outPath));
  return path.join(parsed.dir, `${parsed.name}.srt`);
}
