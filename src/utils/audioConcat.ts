import type { SerializedAudioRecord } from './projectHelpers';
import type { EpisodeAudioPlacement } from './projectMerge';
import { encodePcmToWavBytes } from './sfxSynth';

function computePeaksFromMono(samples: Float32Array, bucketCount = 260): number[] {
  const totalSamples = samples.length;
  if (totalSamples === 0) return [];
  const samplesPerBucket = Math.max(1, Math.floor(totalSamples / bucketCount));
  const rawPeaks: number[] = [];
  let globalMax = 0.001;

  for (let i = 0; i < bucketCount; i++) {
    const start = i * samplesPerBucket;
    const end = Math.min(totalSamples, start + samplesPerBucket);
    const step = Math.max(1, Math.floor((end - start) / 48));
    let max = 0;
    for (let j = start; j < end; j += step) {
      const val = Math.abs(samples[j]);
      if (val > max) max = val;
    }
    if (max > globalMax) globalMax = max;
    rawPeaks.push(max);
  }

  return rawPeaks.map((p) => Number((p / globalMax).toFixed(3)));
}

function downmixToMono(buffer: AudioBuffer): Float32Array {
  const numChannels = buffer.numberOfChannels;
  const len = buffer.length;
  if (numChannels <= 1) {
    return new Float32Array(buffer.getChannelData(0));
  }
  const out = new Float32Array(len);
  const scale = 1 / numChannels;
  for (let ch = 0; ch < numChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < len; i++) {
      out[i] += data[i] * scale;
    }
  }
  return out;
}

function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || input.length === 0) return input;
  const ratio = fromRate / toRate;
  const targetLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(targetLen);
  const lastIdx = input.length - 1;
  for (let i = 0; i < targetLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(lastIdx, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

/**
 * Decodes and stitches voice-over audio tracks from multiple episodes into a single
 * mono 16-bit PCM WAV Blob aligned to each episode's exact timeline startOffsetSec.
 * Returns null if none of the episodes contain usable audio.
 */
export async function concatEpisodeVoiceOvers(
  placements: EpisodeAudioPlacement[],
  totalDurationSec: number,
  mergedName: string,
  onProgress?: (label: string) => void
): Promise<{ audioRecord: SerializedAudioRecord; audioBlob: Blob } | null> {
  const hasAnyAudio = placements.some(
    (p) => Boolean(p.audio && (p.audioBlob || p.audio.url))
  );
  if (!hasAnyAudio || totalDurationSec <= 0) {
    return null;
  }

  // Keep long compilations lightweight & fast: 24 kHz mono is crisp for narration and half the WAV size
  const sampleRate = totalDurationSec > 12 * 60 ? 24000 : 44100;
  const totalSamples = Math.max(1, Math.ceil(totalDurationSec * sampleRate));
  const mix = new Float32Array(totalSamples);

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  let decodedCount = 0;

  try {
    for (let i = 0; i < placements.length; i++) {
      const placement = placements[i];
      if (!placement.audio) continue;

      onProgress?.(`Merging voice-over track ${i + 1} of ${placements.length}...`);

      let arrayBuffer: ArrayBuffer | null = null;
      if (placement.audioBlob) {
        arrayBuffer = await placement.audioBlob.arrayBuffer();
      } else if (placement.audio.url) {
        const resp = await fetch(placement.audio.url);
        if (resp.ok) {
          arrayBuffer = await resp.arrayBuffer();
        }
      }
      if (!arrayBuffer || arrayBuffer.byteLength === 0) continue;

      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const mono = downmixToMono(decoded);
      const resampled = resampleLinear(mono, decoded.sampleRate, sampleRate);

      const startSample = Math.max(0, Math.round(placement.startOffsetSec * sampleRate));
      for (let j = 0; j < resampled.length; j++) {
        const idx = startSample + j;
        if (idx >= totalSamples) break;
        const val = resampled[j];
        mix[idx] = val > 0.98 ? 0.98 : val < -0.98 ? -0.98 : val;
      }
      decodedCount++;
    }
  } finally {
    await ctx.close();
  }

  if (decodedCount === 0) return null;

  onProgress?.('Encoding combined narration audio...');
  const wavBytes = encodePcmToWavBytes(mix, sampleRate);
  const safeBase = mergedName
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'merged_compilation';

  const audioBlob = new Blob([wavBytes as Uint8Array<ArrayBuffer>], { type: 'audio/wav' });
  const peaks = computePeaksFromMono(mix, 260);

  return {
    audioRecord: {
      name: `${safeBase}_voiceover.wav`,
      url: '',
      mimeType: 'audio/wav',
      durationSec: Number((totalSamples / sampleRate).toFixed(2)),
      sampleRate,
      peaks,
    },
    audioBlob,
  };
}
