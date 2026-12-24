import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildYouTubePackage,
  formatYouTubeTimestamp,
  generateYouTubeChapters,
} from './youtubePackager';
import { createDemoAlignedCues, createDemoPages } from './demoData';

test('formatYouTubeTimestamp formats MM:SS and HH:MM:SS cleanly', () => {
  assert.equal(formatYouTubeTimestamp(0), '00:00');
  assert.equal(formatYouTubeTimestamp(75.9), '01:15');
  assert.equal(formatYouTubeTimestamp(3661), '1:01:01');
});

test('generateYouTubeChapters groups cues by page starting at 00:00', () => {
  const pages = createDemoPages();
  const cues = createDemoAlignedCues();
  const chapters = generateYouTubeChapters(cues, pages);

  assert.equal(chapters.length, 4);
  assert.equal(chapters[0].timecode, '00:00');
  assert.equal(chapters[1].timecode, '00:16');
  assert.equal(chapters[2].timecode, '00:32');
  assert.equal(chapters[3].timecode, '00:46');
});

test('buildYouTubePackage creates description with Chapters block and tags', () => {
  const pages = createDemoPages();
  const pkg = buildYouTubePackage(pages, createDemoAlignedCues());
  assert.ok(pkg.chaptersText.includes('00:00'));
  assert.ok(pkg.description.includes('الفصول:'));
  assert.ok(pkg.tags.length > 0);

  const enPkg = buildYouTubePackage(pages, [
    { id: 'c1', pageNumber: 1, text: 'Guts faces the monster.', isRtl: false, startSec: 0, endSec: 5 },
  ]);
  assert.ok(enPkg.description.includes('Chapters:'));
});
