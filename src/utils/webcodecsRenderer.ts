import { Muxer, StreamTarget } from 'mp4-muxer';
import type {
  AudioTrackInfo,
  BgmTrackInfo,
  MangaPageItem,
  PageWindow,
  SpreadSettings,
  SubtitleCue,
} from '../types/manga';
import {
  buildBakedPageCache,
  releaseBakedPageCache,
  renderStageFrame,
} from './canvasRenderer';
import { scheduleSfxInOfflineAudio } from './sfxSynth';

export type WebCodecsAcceleration = 'auto' | 'gpu' | 'cpu';
export type ExportProfile = 'youtube' | 'master';

export interface YouTubeEncodingSpec {
  videoBitrateBps: number;
  ffmpegCrf: number;
  ffmpegMaxrate: string;
  ffmpegBufsize: string;
  audioBitrateBps: number;
  h264Level: string;
  codecs: string[];
}

export function getYouTubeEncodingSpec(
  width: number,
  _height: number,
  fps: number,
  profile: ExportProfile = 'youtube'
): YouTubeEncodingSpec {
  const isHighFps = fps >= 50;
  const is1440p = width >= 2560;
  const is1080p = width >= 1920 && width < 2560;

  let videoBitrateBps: number;
  let ffmpegMaxrate: string;
  let ffmpegBufsize: string;
  let ffmpegCrf: number;

  if (profile === 'master') {
    ffmpegCrf = 17;
    if (is1440p) {
      videoBitrateBps = isHighFps ? 36_000_000 : 24_000_000;
      ffmpegMaxrate = isHighFps ? '40M' : '28M';
      ffmpegBufsize = isHighFps ? '80M' : '56M';
    } else if (is1080p) {
      videoBitrateBps = isHighFps ? 20_000_000 : 14_000_000;
      ffmpegMaxrate = isHighFps ? '24M' : '18M';
      ffmpegBufsize = isHighFps ? '48M' : '36M';
    } else {
      videoBitrateBps = isHighFps ? 12_000_000 : 8_000_000;
      ffmpegMaxrate = isHighFps ? '14M' : '10M';
      ffmpegBufsize = isHighFps ? '28M' : '20M';
    }
  } else {
    // Official YouTube SDR recommended upload bitrates (keeps 15 min 1080p30 ~300-450 MB)
    ffmpegCrf = 20;
    if (is1440p) {
      videoBitrateBps = isHighFps ? 24_000_000 : 16_000_000;
      ffmpegMaxrate = isHighFps ? '28M' : '18M';
      ffmpegBufsize = isHighFps ? '56M' : '36M';
    } else if (is1080p) {
      videoBitrateBps = isHighFps ? 12_000_000 : 8_000_000;
      ffmpegMaxrate = isHighFps ? '15M' : '10M';
      ffmpegBufsize = isHighFps ? '30M' : '20M';
    } else {
      videoBitrateBps = isHighFps ? 7_500_000 : 5_000_000;
      ffmpegMaxrate = isHighFps ? '9M' : '6M';
      ffmpegBufsize = isHighFps ? '18M' : '12M';
    }
  }

  // Prefer Constrained Baseline + realtime latencyMode first so GPU hardware encoders
  // never emit out-of-order B-frames without DTS/CTS offsets in mp4-muxer.
  // Level 5.0/5.1 is required for 2560x1440; Level 4.0/4.2 fits 1080p/720p.
  const codecs = is1440p
    ? ['avc1.420033', 'avc1.420032', 'avc1.4d0033', 'avc1.4d0032']
    : ['avc1.42002a', 'avc1.420028', 'avc1.4d002a'];

  return {
    videoBitrateBps,
    ffmpegCrf,
    ffmpegMaxrate,
    ffmpegBufsize,
    audioBitrateBps: 192_000,
    h264Level: is1440p ? '5.1' : '4.2',
    codecs,
  };
}

export function computeFastStartChunkBudgets(
  totalFrames: number,
  durationSec: number,
  hasAudio: boolean
): { expectedVideoChunks: number; expectedAudioChunks?: number } {
  const expectedVideoChunks = Math.max(16, Math.ceil(totalFrames) + 32);
  if (!hasAudio) {
    return { expectedVideoChunks };
  }
  const expectedAudioChunks = Math.max(
    64,
    Math.ceil((Math.max(0.1, durationSec) * 48000) / 1024) + 128
  );
  return { expectedVideoChunks, expectedAudioChunks };
}

const MAX_VIDEO_ENCODE_QUEUE = 4;
const MAX_AUDIO_ENCODE_QUEUE = 16;

/**
 * Fixed-size paged byte store for StreamTarget muxing.
 * Prevents single-buffer OOM reallocations (ArrayBufferTarget + fastStart doubling)
 * on multi-minute 1080p MP4 renders while supporting random-offset MP4 header patches.
 */
export class PagedByteStore {
  private readonly pageSize: number;
  private readonly pages: Uint8Array[] = [];
  private totalLength = 0;

  constructor(pageSize = 2 * 1024 * 1024) {
    this.pageSize = Math.max(1024, pageSize);
  }

  write(data: Uint8Array, position: number): void {
    if (data.byteLength === 0) return;
    let srcOffset = 0;
    let destPos = Math.max(0, Math.floor(position));

    while (srcOffset < data.byteLength) {
      const pageIndex = Math.floor(destPos / this.pageSize);
      const pageOffset = destPos % this.pageSize;
      while (this.pages.length <= pageIndex) {
        this.pages.push(new Uint8Array(this.pageSize));
      }

      const spaceInPage = this.pageSize - pageOffset;
      const toCopy = Math.min(spaceInPage, data.byteLength - srcOffset);
      this.pages[pageIndex].set(data.subarray(srcOffset, srcOffset + toCopy), pageOffset);

      srcOffset += toCopy;
      destPos += toCopy;
    }

    if (destPos > this.totalLength) {
      this.totalLength = destPos;
    }
  }

  get byteLength(): number {
    return this.totalLength;
  }

  toBlob(mimeType = 'video/mp4'): Blob {
    if (this.totalLength === 0 || this.pages.length === 0) {
      return new Blob([], { type: mimeType });
    }

    const lastPageIndex = Math.floor((this.totalLength - 1) / this.pageSize);
    const parts: Uint8Array<ArrayBuffer>[] = [];

    for (let i = 0; i <= lastPageIndex; i++) {
      const page = this.pages[i] ?? new Uint8Array(this.pageSize);
      const sliceEnd =
        i === lastPageIndex
          ? this.totalLength - lastPageIndex * this.pageSize
          : this.pageSize;
      parts.push(page.subarray(0, sliceEnd) as unknown as Uint8Array<ArrayBuffer>);
    }

    return new Blob(parts, { type: mimeType });
  }

  clear(): void {
    this.pages.length = 0;
    this.totalLength = 0;
  }
}

function getHardwarePreferenceList(mode: WebCodecsAcceleration): HardwareAcceleration[] {
  if (mode === 'gpu') return ['prefer-hardware'];
  if (mode === 'cpu') return ['prefer-software'];
  return ['prefer-hardware', 'no-preference', 'prefer-software'];
}

export async function resolveVideoEncoderConfig(
  width: number,
  height: number,
  fps: number,
  acceleration: WebCodecsAcceleration = 'auto',
  exportProfile: ExportProfile = 'youtube'
): Promise<{ config: VideoEncoderConfig; accelerationUsed: HardwareAcceleration } | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  const spec = getYouTubeEncodingSpec(width, height, fps, exportProfile);
  const prefs = getHardwarePreferenceList(acceleration);

  for (const hw of prefs) {
    for (const latencyMode of ['realtime', undefined] as const) {
      for (const codec of spec.codecs) {
        try {
          const candidate: VideoEncoderConfig = {
            codec,
            width,
            height,
            bitrate: spec.videoBitrateBps,
            framerate: fps,
            hardwareAcceleration: hw,
            ...(latencyMode ? { latencyMode } : {}),
          };
          const res = await VideoEncoder.isConfigSupported(candidate);
          if (res.supported) {
            return {
              config: res.config ?? candidate,
              accelerationUsed: hw,
            };
          }
        } catch {
          // try next codec / preference
        }
      }
    }
  }

  return null;
}

export async function resolveAudioEncoderConfig(
  preferredBitrateBps = 192_000
): Promise<AudioEncoderConfig | null> {
  if (typeof AudioEncoder === 'undefined') return null;

  for (const bitrate of [preferredBitrateBps, 128_000]) {
    try {
      const candidate: AudioEncoderConfig = {
        codec: 'mp4a.40.2',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate,
      };
      const aRes = await AudioEncoder.isConfigSupported(candidate);
      if (aRes.supported) {
        return aRes.config ?? candidate;
      }
    } catch {
      // try fallback bitrate
    }
  }

  return null;
}

export async function isWebCodecsMp4Supported(
  width: number,
  height: number,
  fps: number,
  acceleration: WebCodecsAcceleration = 'auto',
  exportProfile: ExportProfile = 'youtube'
): Promise<boolean> {
  const videoSupport = await resolveVideoEncoderConfig(
    width,
    height,
    fps,
    acceleration,
    exportProfile
  );
  if (!videoSupport) return false;

  if (typeof AudioEncoder !== 'undefined') {
    const audioSupport = await resolveAudioEncoderConfig(192_000);
    if (!audioSupport) return false;
  }

  return true;
}

async function waitForEncoderDrain(
  encoder: VideoEncoder | AudioEncoder,
  maxQueue: number,
  shouldCancel: () => boolean,
  getErr: () => Error | null
): Promise<void> {
  while (encoder.encodeQueueSize >= maxQueue) {
    if (shouldCancel()) throw new Error('Render cancelled.');
    const err = getErr();
    if (err) throw err;
    if (encoder.state === 'closed') {
      throw new Error('Media encoder closed unexpectedly.');
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        encoder.removeEventListener('dequeue', done);
        window.clearTimeout(timer);
        resolve();
      };
      encoder.addEventListener('dequeue', done, { once: true });
      const timer = window.setTimeout(done, 16);
    });
  }
}

async function mixAudioOffline(
  durationSec: number,
  audioInfo: AudioTrackInfo | null,
  audioFileBlob: Blob | null,
  bgmInfo: BgmTrackInfo | null,
  bgmFileBlob: Blob | null,
  cues: SubtitleCue[],
  windows: PageWindow[],
  settings: SpreadSettings
): Promise<AudioBuffer | null> {
  const sfxPreset = settings.pageTurnSfx ?? 'none';
  const hasSfx = sfxPreset !== 'none' && windows.length > 1;
  if (!audioInfo && !bgmInfo && !hasSfx) return null;

  const sampleRate = 48000;
  const length = Math.max(1, Math.ceil(durationSec * sampleRate));
  const offline = new OfflineAudioContext(2, length, sampleRate);

  const decodeSource = async (blob: Blob | null, url: string) => {
    const buf = blob ? await blob.arrayBuffer() : await (await fetch(url)).arrayBuffer();
    return offline.decodeAudioData(buf);
  };

  if (audioInfo) {
    const voBuf = await decodeSource(audioFileBlob, audioInfo.url);
    const voSrc = offline.createBufferSource();
    voSrc.buffer = voBuf;
    voSrc.connect(offline.destination);
    voSrc.start(0);
  }

  if (bgmInfo) {
    const bgmBuf = await decodeSource(bgmFileBlob, bgmInfo.url);
    const bgmSrc = offline.createBufferSource();
    bgmSrc.buffer = bgmBuf;
    bgmSrc.loop = true;

    const duckGain = offline.createGain();
    const baseVol = bgmInfo.volume;
    duckGain.gain.setValueAtTime(baseVol, 0);

    if (bgmInfo.autoDuck && cues.length > 0) {
      const duckedVol = Math.max(0.03, baseVol * 0.25);
      for (const cue of cues) {
        const tStart = Math.max(0, cue.startSec);
        const tEnd = Math.min(durationSec, cue.endSec);
        duckGain.gain.setTargetAtTime(duckedVol, tStart, 0.08);
        duckGain.gain.setTargetAtTime(baseVol, tEnd, 0.22);
      }
    }

    const fadeGain = offline.createGain();
    const fadeIn = Math.max(0, Math.min(durationSec * 0.45, settings.bgmFadeInSec ?? 0));
    const fadeOut = Math.max(0, Math.min(durationSec * 0.45, settings.bgmFadeOutSec ?? 0));
    if (fadeIn > 0.02) {
      fadeGain.gain.setValueAtTime(0.001, 0);
      fadeGain.gain.linearRampToValueAtTime(1, fadeIn);
    } else {
      fadeGain.gain.setValueAtTime(1, 0);
    }
    if (fadeOut > 0.02) {
      const fadeOutStart = Math.max(fadeIn, durationSec - fadeOut);
      fadeGain.gain.setValueAtTime(1, fadeOutStart);
      fadeGain.gain.linearRampToValueAtTime(0.001, durationSec);
    }

    bgmSrc.connect(duckGain);
    duckGain.connect(fadeGain);
    fadeGain.connect(offline.destination);
    bgmSrc.start(0);
  }

  if (hasSfx) {
    scheduleSfxInOfflineAudio(
      offline,
      sfxPreset,
      settings.pageTurnSfxVolume ?? 0.35,
      windows,
      durationSec
    );
  }

  return offline.startRendering();
}

export interface WebCodecsRenderOptions {
  width: number;
  height: number;
  fps: number;
  durationSec: number;
  pages: MangaPageItem[];
  windows: PageWindow[];
  cues: SubtitleCue[];
  settings: SpreadSettings;
  audioInfo: AudioTrackInfo | null;
  audioFileBlob: Blob | null;
  bgmInfo: BgmTrackInfo | null;
  bgmFileBlob: Blob | null;
  imageCache: Map<string, HTMLImageElement>;
  acceleration?: WebCodecsAcceleration;
  exportProfile?: ExportProfile;
  shouldCancel: () => boolean;
  onProgress: (frame: number, totalFrames: number) => void;
}

export async function renderWithWebCodecs(opts: WebCodecsRenderOptions): Promise<Blob> {
  const {
    width,
    height,
    fps,
    durationSec,
    pages,
    windows,
    cues,
    settings,
    audioInfo,
    audioFileBlob,
    bgmInfo,
    bgmFileBlob,
    imageCache,
    acceleration = 'auto',
    exportProfile = 'youtube',
    shouldCancel,
    onProgress,
  } = opts;

  const videoResolution = await resolveVideoEncoderConfig(
    width,
    height,
    fps,
    acceleration,
    exportProfile
  );
  if (!videoResolution) {
    throw new Error(`Requested WebCodecs H.264 (${acceleration}) mode is not supported on this browser.`);
  }

  let mixedAudio = await mixAudioOffline(
    durationSec,
    audioInfo,
    audioFileBlob,
    bgmInfo,
    bgmFileBlob,
    cues,
    windows,
    settings
  );

  const totalFrames = Math.max(1, Math.ceil(durationSec * fps));
  const audioEncoderConfig =
    mixedAudio && typeof AudioEncoder !== 'undefined'
      ? await resolveAudioEncoderConfig(192_000)
      : null;
  const hasMuxedAudio = Boolean(mixedAudio && audioEncoderConfig);

  const byteStore = new PagedByteStore(2 * 1024 * 1024);
  const muxer = new Muxer({
    target: new StreamTarget({
      onData: (data, position) => {
        byteStore.write(data, position);
      },
      chunked: false,
    }),
    video: {
      codec: 'avc',
      width,
      height,
      frameRate: fps,
    },
    audio: hasMuxedAudio
      ? {
          codec: 'aac',
          sampleRate: 48000,
          numberOfChannels: 2,
        }
      : undefined,
    fastStart: computeFastStartChunkBudgets(totalFrames, durationSec, hasMuxedAudio),
  });

  let encodeErr: Error | null = null;
  let videoEncoder: VideoEncoder | null = null;
  let audioEncoder: AudioEncoder | null = null;
  let canvas: HTMLCanvasElement | null = null;
  let bakedCache: Map<string, HTMLCanvasElement | HTMLImageElement> | null = null;

  try {
    // 1. Encode audio first and release the large PCM AudioBuffer before video frames begin
    if (mixedAudio && audioEncoderConfig && typeof AudioEncoder !== 'undefined') {
      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => muxer.addAudioChunk(chunk, meta),
        error: (e) => {
          encodeErr = e instanceof Error ? e : new Error(String(e));
        },
      });
      audioEncoder.configure(audioEncoderConfig);

      const ch0 = mixedAudio.getChannelData(0);
      const ch1 = mixedAudio.numberOfChannels > 1 ? mixedAudio.getChannelData(1) : ch0;
      const chunkSamples = 1024;
      for (let offset = 0; offset < mixedAudio.length; offset += chunkSamples) {
        if (shouldCancel()) throw new Error('Render cancelled.');
        if (encodeErr) throw encodeErr;

        if (audioEncoder.encodeQueueSize >= MAX_AUDIO_ENCODE_QUEUE) {
          await waitForEncoderDrain(
            audioEncoder,
            MAX_AUDIO_ENCODE_QUEUE,
            shouldCancel,
            () => encodeErr
          );
        }

        const count = Math.min(chunkSamples, mixedAudio.length - offset);
        const planar = new Float32Array(count * 2);
        planar.set(ch0.subarray(offset, offset + count), 0);
        planar.set(ch1.subarray(offset, offset + count), count);

        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate: 48000,
          numberOfFrames: count,
          numberOfChannels: 2,
          timestamp: Math.round((offset / 48000) * 1_000_000),
          data: planar,
        });
        audioEncoder.encode(audioData);
        audioData.close();
      }
      await audioEncoder.flush();
      if (audioEncoder.state !== 'closed') {
        audioEncoder.close();
      }
      audioEncoder = null;
    }
    mixedAudio = null;

    // 2. Configure VideoEncoder with GPU/CPU acceleration & strict frame queue backpressure
    videoEncoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => {
        encodeErr = e instanceof Error ? e : new Error(String(e));
      },
    });
    videoEncoder.configure(videoResolution.config);

    canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Unable to initialize WebCodecs canvas context.');

    const maxTextureWidth = Math.max(1920, Math.round(width * 1.25));
    bakedCache = buildBakedPageCache(pages, imageCache, maxTextureWidth);

    for (let i = 0; i < totalFrames; i++) {
      if (shouldCancel()) throw new Error('Render cancelled.');
      if (encodeErr) throw encodeErr;

      if (videoEncoder.encodeQueueSize >= MAX_VIDEO_ENCODE_QUEUE) {
        await waitForEncoderDrain(
          videoEncoder,
          MAX_VIDEO_ENCODE_QUEUE,
          shouldCancel,
          () => encodeErr
        );
      }

      const t = i / fps;
      renderStageFrame(
        ctx,
        width,
        height,
        t,
        pages,
        windows,
        cues,
        settings,
        imageCache,
        bakedCache,
        fps
      );

      const tsUs = Math.round((i * 1_000_000) / fps);
      const nextTsUs = Math.round(((i + 1) * 1_000_000) / fps);
      const frame = new VideoFrame(canvas, {
        timestamp: tsUs,
        duration: Math.max(1, nextTsUs - tsUs),
      });
      videoEncoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();

      if (i % 8 === 0 || i === totalFrames - 1) {
        onProgress(i + 1, totalFrames);
        await new Promise((r) => window.setTimeout(r, 0));
      }
    }

    await videoEncoder.flush();
    if (encodeErr) throw encodeErr;
    muxer.finalize();

    const outBlob = byteStore.toBlob('video/mp4');
    return outBlob;
  } finally {
    if (audioEncoder && audioEncoder.state !== 'closed') {
      try {
        audioEncoder.close();
      } catch {
        // ignore
      }
    }
    if (videoEncoder && videoEncoder.state !== 'closed') {
      try {
        videoEncoder.close();
      } catch {
        // ignore
      }
    }
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    releaseBakedPageCache(bakedCache);
    byteStore.clear();
  }
}
