export interface DecodedAudioResult {
  durationSec: number;
  sampleRate: number;
  peaks: number[];
}

export async function decodeAudioPeaksFromUrl(
  url: string,
  bucketCount = 260
): Promise<DecodedAudioResult> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch audio (${response.status})`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return decodeAudioPeaksFromBuffer(arrayBuffer, bucketCount);
}

export async function decodeAudioPeaksFromBuffer(
  arrayBuffer: ArrayBuffer,
  bucketCount = 260
): Promise<DecodedAudioResult> {
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
    const channelData = decoded.getChannelData(0);
    const totalSamples = channelData.length;
    const samplesPerBucket = Math.max(1, Math.floor(totalSamples / bucketCount));
    const peaks: number[] = [];

    let globalMax = 0.001;
    for (let i = 0; i < bucketCount; i++) {
      const start = i * samplesPerBucket;
      const end = Math.min(totalSamples, start + samplesPerBucket);
      let max = 0;
      for (let j = start; j < end; j += Math.max(1, Math.floor((end - start) / 48))) {
        const val = Math.abs(channelData[j]);
        if (val > max) max = val;
      }
      if (max > globalMax) globalMax = max;
      peaks.push(max);
    }

    const normalized = peaks.map((p) => Number((p / globalMax).toFixed(3)));

    return {
      durationSec: decoded.duration,
      sampleRate: decoded.sampleRate,
      peaks: normalized,
    };
  } finally {
    await ctx.close();
  }
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = reader.result as string;
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read blob as base64'));
    reader.readAsDataURL(blob);
  });
}

export function getImageDimensions(url: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth || 960,
        height: img.naturalHeight || 1358,
      });
    };
    img.onerror = () => {
      resolve({ width: 960, height: 1358 });
    };
    img.src = url;
  });
}
