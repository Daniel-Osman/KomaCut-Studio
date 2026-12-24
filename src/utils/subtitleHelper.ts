export interface KaraokeWordToken {
  word: string;
  globalIndex: number;
  isActive: boolean;
  isSpoken: boolean;
}

export interface KaraokeLine {
  text: string;
  tokens: KaraokeWordToken[];
}

export function computeKaraokeWordIndex(
  totalWords: number,
  startSec: number,
  endSec: number,
  currentTimeSec: number
): number {
  if (totalWords <= 0) return -1;
  const duration = Math.max(0.05, endSec - startSec);
  const progress = Math.max(0, Math.min(0.9999, (currentTimeSec - startSec) / duration));
  return Math.min(totalWords - 1, Math.floor(progress * totalWords));
}

export function buildKaraokeLines(
  lines: string[],
  startSec: number,
  endSec: number,
  currentTimeSec: number
): KaraokeLine[] {
  const splitLines = lines.map((line) =>
    line
      .trim()
      .split(/\s+/)
      .filter(Boolean)
  );
  const totalWords = splitLines.reduce((sum, words) => sum + words.length, 0);
  const activeIdx = computeKaraokeWordIndex(totalWords, startSec, endSec, currentTimeSec);

  let cursor = 0;
  return lines.map((line, lineIdx) => {
    const words = splitLines[lineIdx];
    const tokens: KaraokeWordToken[] = words.map((word) => {
      const globalIndex = cursor++;
      return {
        word,
        globalIndex,
        isActive: globalIndex === activeIdx,
        isSpoken: globalIndex < activeIdx,
      };
    });
    return {
      text: line,
      tokens,
    };
  });
}

/**
 * Computes BGM fade-in / fade-out envelope multiplier in [0, 1].
 */
export function computeBgmFadeMultiplier(
  timeSec: number,
  totalDurationSec: number,
  fadeInSec: number,
  fadeOutSec: number
): number {
  const safeDur = Math.max(0.1, totalDurationSec);
  const fIn = Math.max(0, Math.min(safeDur * 0.45, fadeInSec));
  const fOut = Math.max(0, Math.min(safeDur * 0.45, fadeOutSec));

  let mult = 1;
  if (fIn > 0.01 && timeSec < fIn) {
    mult *= Math.max(0, Math.min(1, timeSec / fIn));
  }
  if (fOut > 0.01 && timeSec > safeDur - fOut) {
    mult *= Math.max(0, Math.min(1, (safeDur - timeSec) / fOut));
  }
  return mult;
}
