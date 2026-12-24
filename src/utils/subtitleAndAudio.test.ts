import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { PageWindow } from '../types/manga';
import {
  buildKaraokeLines,
  computeBgmFadeMultiplier,
  computeKaraokeWordIndex,
} from './subtitleHelper';
import {
  buildMixedSfxTrackWavBytes,
  encodePcmToWavBytes,
  extractPageTurnTriggerTimes,
  synthesizePageTurnPcm,
} from './sfxSynth';
import { buildFfmpegAudioMixArgs } from './headlessRenderer';

test('computeKaraokeWordIndex and buildKaraokeLines track spoken and active words deterministically', () => {
  assert.equal(computeKaraokeWordIndex(0, 0, 10, 5), -1);
  assert.equal(computeKaraokeWordIndex(4, 10, 14, 10.1), 0);
  assert.equal(computeKaraokeWordIndex(4, 10, 14, 12.5), 2);
  assert.equal(computeKaraokeWordIndex(4, 10, 14, 20), 3);

  const lines = buildKaraokeLines(['كلمة أولى', 'ثالثة رابعة'], 0, 4, 2.5);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].tokens[0].isSpoken, true);
  assert.equal(lines[0].tokens[1].isSpoken, true);
  assert.equal(lines[1].tokens[0].isActive, true);
  assert.equal(lines[1].tokens[1].isActive, false);
  assert.equal(lines[1].tokens[1].isSpoken, false);
});

test('computeBgmFadeMultiplier ramps cleanly at episode start and end', () => {
  assert.equal(computeBgmFadeMultiplier(0, 30, 2, 3), 0);
  assert.ok(Math.abs(computeBgmFadeMultiplier(1, 30, 2, 3) - 0.5) < 0.001);
  assert.equal(computeBgmFadeMultiplier(15, 30, 2, 3), 1);
  assert.ok(Math.abs(computeBgmFadeMultiplier(28.5, 30, 2, 3) - 0.5) < 0.001);
  assert.equal(computeBgmFadeMultiplier(30, 30, 2, 3), 0);
});

test('synthesizePageTurnPcm and encodePcmToWavBytes produce valid non-silent RIFF/WAVE bytes', () => {
  const paper = synthesizePageTurnPcm('paper', 48000);
  const whoosh = synthesizePageTurnPcm('whoosh', 48000);
  assert.ok(paper.length > 4000);
  assert.ok(whoosh.length > 8000);

  let maxAmp = 0;
  for (let i = 0; i < paper.length; i++) {
    maxAmp = Math.max(maxAmp, Math.abs(paper[i]));
  }
  assert.ok(maxAmp > 0.01 && maxAmp <= 1.0);

  const wav = encodePcmToWavBytes(paper, 48000);
  const headerStr = String.fromCharCode(...wav.slice(0, 4)) + String.fromCharCode(...wav.slice(8, 12));
  assert.equal(headerStr, 'RIFFWAVE');
  assert.equal(wav.length, 44 + paper.length * 2);
});

test('extractPageTurnTriggerTimes skips t=0, deduplicates close spreads, and builds mixed WAV track', () => {
  const mkWin = (idx: number, enterStart: number): PageWindow => ({
    pageIndex: idx,
    pageId: `p-${idx}`,
    slot: idx % 2 === 0 ? 'right' : 'left',
    pairIndex: Math.floor(idx / 2),
    enterStart,
    scrollStart: enterStart + 0.5,
    scrollEnd: enterStart + 4.5,
    exitEnd: enterStart + 5.0,
  });

  const windows = [
    mkWin(0, 0),
    mkWin(1, 0.03), // within opening <= 0.04s guard -> skipped
    mkWin(2, 5.0),
    mkWin(3, 5.05), // simultaneous left column within 0.14s -> deduped
    mkWin(4, 10.0),
    mkWin(5, 19.95), // too close to episode end (20s) -> skipped
  ];

  const triggers = extractPageTurnTriggerTimes(windows, 20);
  assert.deepEqual(triggers, [5, 10]);

  const mixed = buildMixedSfxTrackWavBytes('paper', 0.4, windows, 20, 16000);
  assert.ok(mixed !== null);
  assert.equal(mixed.length, 44 + 20 * 16000 * 2);
});

test('buildFfmpegAudioMixArgs wires BGM afade filters and single-input SFX amix cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'komacut_test_'));
  const voPath = path.join(tmpDir, 'vo.mp3');
  const bgmPath = path.join(tmpDir, 'bgm.mp3');
  const sfxPath = path.join(tmpDir, 'sfx.wav');
  fs.writeFileSync(voPath, 'dummy');
  fs.writeFileSync(bgmPath, 'dummy');
  fs.writeFileSync(sfxPath, 'dummy');

  try {
    const res = buildFfmpegAudioMixArgs({
      audioPath: voPath,
      bgmPath,
      bgmVolume: 0.35,
      autoDuck: true,
      bgmFadeInSec: 2.5,
      bgmFadeOutSec: 3.5,
      sfxPath,
      durationSec: 40,
    });

    const filterComplexIdx = res.outputArgs.indexOf('-filter_complex');
    assert.ok(filterComplexIdx >= 0);
    const fc = res.outputArgs[filterComplexIdx + 1];
    assert.ok(fc.includes('afade=t=in:st=0:d=2.50'));
    assert.ok(fc.includes('afade=t=out:st=36.50:d=3.50'));
    assert.ok(fc.includes('sidechaincompress'));
    assert.ok(fc.includes('amix=inputs=3'));
    assert.equal(res.inputArgs.filter((a) => a === '-i').length, 3);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
