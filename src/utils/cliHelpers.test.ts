import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deriveDefaultSrtPath, parseCliArgs, resolveImagePaths } from './cliHelpers';

test('parseCliArgs parses multi-image args, AI flags, resolution, and JSON mode', () => {
  const opts = parseCliArgs([
    '--images',
    'p010.jpg',
    'p005.jpg',
    '--order',
    'order.txt',
    '--script',
    'subs.txt',
    '--audio',
    'vo.wav',
    '--resolution',
    '720p',
    '--fps',
    '24',
    '--duration',
    '10',
    '--auto-sync',
    '--auto-blur',
    '--no-subtitles',
    '--json',
    '--out',
    'dist/out.mp4',
  ]);

  assert.deepEqual(opts.images, ['p010.jpg', 'p005.jpg']);
  assert.equal(opts.orderPath, 'order.txt');
  assert.equal(opts.scriptPath, 'subs.txt');
  assert.equal(opts.audioPath, 'vo.wav');
  assert.equal(opts.resolution, '720p');
  assert.equal(opts.fps, 24);
  assert.equal(opts.maxDurationSec, 10);
  assert.equal(opts.autoSync, true);
  assert.equal(opts.autoBlur, true);
  assert.equal(opts.burnSubtitles, false);
  assert.equal(opts.json, true);
  assert.equal(opts.outPath, 'dist/out.mp4');
});

test('parseCliArgs parses BGM, parallel workers, and YouTube packaging flags', () => {
  const opts = parseCliArgs([
    '--demo',
    '--bgm',
    'dark-theme.mp3',
    '--bgm-volume',
    '0.42',
    '--no-duck',
    '--workers',
    '4',
    '--youtube',
    '--thumb-page',
    '2',
    '--title',
    'Berserk Chapter 1',
  ]);

  assert.equal(opts.demo, true);
  assert.equal(opts.bgmPath, 'dark-theme.mp3');
  assert.equal(opts.bgmVolume, 0.42);
  assert.equal(opts.autoDuck, false);
  assert.equal(opts.workers, 4);
  assert.equal(opts.youtube, true);
  assert.equal(opts.thumbPage, 2);
  assert.equal(opts.title, 'Berserk Chapter 1');
});

test('parseCliArgs parses --watch and --auto-fix self-correction flags', () => {
  const opts = parseCliArgs([
    '--demo',
    '--auto-fix',
    '--fix-rounds',
    '3',
    '--target-score',
    '90',
    '--watch',
    'prev.mp4',
  ]);
  assert.equal(opts.autoFix, true);
  assert.equal(opts.watch, true);
  assert.equal(opts.watchPath, 'prev.mp4');
  assert.equal(opts.fixRounds, 3);
  assert.equal(opts.targetScore, 90);
});

test('parseCliArgs rejects invalid resolution, workers, bgm-volume, fix-rounds, target-score, and unknown flags', () => {
  assert.throws(() => parseCliArgs(['--resolution', '4k']), /Invalid --resolution/);
  assert.throws(() => parseCliArgs(['--workers', '12']), /Invalid --workers/);
  assert.throws(() => parseCliArgs(['--bgm-volume', '1.5']), /Invalid --bgm-volume/);
  assert.throws(() => parseCliArgs(['--fix-rounds', '5']), /Invalid --fix-rounds/);
  assert.throws(() => parseCliArgs(['--target-score', '120']), /Invalid --target-score/);
  assert.throws(() => parseCliArgs(['--bogus']), /Unknown CLI flag/);
});

test('resolveImagePaths expands directories in natural numeric order and filters images', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'komacut-cli-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'p010.jpg'), 'a');
    fs.writeFileSync(path.join(tmpDir, 'p002.png'), 'b');
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'ignore');

    const resolved = resolveImagePaths([tmpDir]);
    assert.deepEqual(
      resolved.map((p) => path.basename(p)),
      ['p002.png', 'p010.jpg']
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deriveDefaultSrtPath pairs .srt beside output .mp4 unless overridden', () => {
  assert.equal(
    path.basename(deriveDefaultSrtPath('/tmp/berserk_ep1.mp4')),
    'berserk_ep1.srt'
  );
  assert.equal(
    path.basename(deriveDefaultSrtPath('/tmp/berserk_ep1.mp4', '/tmp/custom.srt')),
    'custom.srt'
  );
});
