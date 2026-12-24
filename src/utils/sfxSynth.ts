import type { PageTurnSfxPreset, PageWindow } from '../types/manga';

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates deterministic mono PCM samples [-1, 1] for subtle manga page-turn SFX.
 */
export function synthesizePageTurnPcm(
  preset: Exclude<PageTurnSfxPreset, 'none'>,
  sampleRate = 48000
): Float32Array {
  const rng = createSeededRandom(preset === 'paper' ? 198908 : 202604);
  const durationSec = preset === 'paper' ? 0.19 : 0.30;
  const length = Math.max(1, Math.round(durationSec * sampleRate));
  const out = new Float32Array(length);

  if (preset === 'paper') {
    // Crisp paper rustle: bandpass-filtered noise + gentle high-mid paper crease transient
    let lp1 = 0;
    let lp2 = 0;
    let prev = 0;
    for (let i = 0; i < length; i++) {
      const u = i / length;
      const white = rng() * 2 - 1;
      lp1 += 0.22 * (white - lp1);
      lp2 += 0.06 * (lp1 - lp2);
      const band = lp1 - lp2;
      const crisp = band - prev * 0.35;
      prev = band;

      // Envelope with quick attack + subtle double-flutter ripple (page lift & settle)
      const attack = Math.min(1, u / 0.08);
      const decay = Math.exp(-u * 4.2);
      const flutter = 0.72 + 0.28 * Math.sin(u * Math.PI * 3.0);
      out[i] = Math.max(-0.95, Math.min(0.95, crisp * attack * decay * flutter * 0.75));
    }
    return out;
  }

  // Smooth 'whoosh': low-pass air sweep + soft bass air glide
  let airLp = 0;
  let phase = 0;
  for (let i = 0; i < length; i++) {
    const t = i / sampleRate;
    const u = i / length;
    const white = rng() * 2 - 1;
    // Dynamic smoothing cutoff that sweeps darker over time
    const alpha = 0.04 + 0.12 * Math.sin(u * Math.PI);
    airLp += alpha * (white - airLp);

    const freq = 260 * Math.pow(0.38, u);
    phase += (2 * Math.PI * freq) / sampleRate;
    const body = Math.sin(phase) * 0.14;

    const env = Math.sin(u * Math.PI) * Math.exp(-Math.max(0, u - 0.35) * 2.2);
    out[i] = Math.max(-0.95, Math.min(0.95, (airLp * 0.7 + body) * env * 0.9));
  }
  return out;
}

/**
 * Encodes mono Float32Array PCM samples into a 16-bit PCM RIFF WAV Uint8Array.
 */
export function encodePcmToWavBytes(samples: Float32Array, sampleRate = 48000): Uint8Array {
  const numChannels = 1;
  const bitsPerSample = 16;
  const dataByteLength = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buf);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) {
      view.setUint8(offset + i, s.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numChannels * (bitsPerSample / 8), true);
  view.setUint16(32, numChannels * (bitsPerSample / 8), true);
  view.setUint16(34, bitsPerSample, true);
  writeStr(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }

  return new Uint8Array(buf);
}

/**
 * Extracts deduplicated transition trigger timestamps (in seconds) from PageWindows.
 * Triggers beyond t = 0.04s that are separated by at least 0.14s so twin spread columns
 * do not stack redundantly, while staggered left pages trigger cleanly.
 */
export function extractPageTurnTriggerTimes(windows: PageWindow[], maxDurationSec?: number): number[] {
  const raw = windows
    .map((w) => Number(w.enterStart.toFixed(3)))
    .filter((t) => t > 0.04 && (maxDurationSec === undefined || t < maxDurationSec - 0.15))
    .sort((a, b) => a - b);

  const deduped: number[] = [];
  for (const t of raw) {
    if (deduped.length === 0 || t - deduped[deduped.length - 1] >= 0.14) {
      deduped.push(t);
    }
  }
  return deduped;
}

export function playSfxInBrowser(
  audioCtx: AudioContext,
  preset: PageTurnSfxPreset,
  volume = 0.35
): void {
  if (preset === 'none' || volume <= 0) return;
  try {
    if (audioCtx.state === 'suspended') {
      void audioCtx.resume();
    }
    const pcm = synthesizePageTurnPcm(preset, audioCtx.sampleRate);
    const buffer = audioCtx.createBuffer(1, pcm.length, audioCtx.sampleRate);
    buffer.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);

    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    const gain = audioCtx.createGain();
    gain.gain.value = Math.max(0.02, Math.min(1, volume));
    src.connect(gain);
    gain.connect(audioCtx.destination);
    src.start();
  } catch {
    // ignore WebAudio autoplay blocks silently during preview
  }
}

export function scheduleSfxInOfflineAudio(
  offline: OfflineAudioContext,
  preset: PageTurnSfxPreset,
  volume: number,
  windows: PageWindow[],
  durationSec: number
): void {
  if (preset === 'none' || volume <= 0) return;
  const triggerTimes = extractPageTurnTriggerTimes(windows, durationSec);
  if (triggerTimes.length === 0) return;

  const pcm = synthesizePageTurnPcm(preset, offline.sampleRate);
  const buffer = offline.createBuffer(1, pcm.length, offline.sampleRate);
  buffer.copyToChannel(pcm as Float32Array<ArrayBuffer>, 0);

  const clampedVol = Math.max(0.02, Math.min(1, volume));
  for (const t of triggerTimes) {
    const src = offline.createBufferSource();
    src.buffer = buffer;
    const gain = offline.createGain();
    gain.gain.value = clampedVol;
    src.connect(gain);
    gain.connect(offline.destination);
    src.start(t);
  }
}

/**
 * Renders an entire episode-length mono 16-bit PCM WAV buffer with page-turn SFX
 * placed cleanly at each trigger timestamp so FFmpeg only needs a single audio input.
 */
export function buildMixedSfxTrackWavBytes(
  preset: PageTurnSfxPreset,
  volume: number,
  windows: PageWindow[],
  durationSec: number,
  sampleRate = 48000
): Uint8Array | null {
  if (preset === 'none' || volume <= 0) return null;
  const triggerTimes = extractPageTurnTriggerTimes(windows, durationSec);
  if (triggerTimes.length === 0) return null;

  const clip = synthesizePageTurnPcm(preset, sampleRate);
  const totalSamples = Math.max(1, Math.ceil(durationSec * sampleRate));
  const mix = new Float32Array(totalSamples);
  const clampedVol = Math.max(0.02, Math.min(1, volume));

  for (const t of triggerTimes) {
    const startSample = Math.max(0, Math.round(t * sampleRate));
    for (let j = 0; j < clip.length; j++) {
      const idx = startSample + j;
      if (idx >= totalSamples) break;
      mix[idx] = Math.max(-0.98, Math.min(0.98, mix[idx] + clip[j] * clampedVol));
    }
  }

  return encodePcmToWavBytes(mix, sampleRate);
}
