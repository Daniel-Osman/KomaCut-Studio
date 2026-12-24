import test from 'node:test';
import assert from 'node:assert/strict';
import {
  exportToSrt,
  formatSrtTimestamp,
  hasUnappliedScriptChanges,
  matchFilesToOrderList,
  parseFileNameList,
  parseSubtitleScript,
} from './parsers';

test('parseFileNameList extracts bulleted filenames inside <files names /> preserving order', () => {
  const raw = `<files names
• Berserk - 001 (v01) - p010.jpg
• Berserk - 001 (v01) - p005.jpg
• Berserk - 001 (v01) - p008.jpg
• Berserk - 001 (v01) - p009.jpg
/>`;

  const parsed = parseFileNameList(raw);
  assert.deepEqual(parsed, [
    'Berserk - 001 (v01) - p010.jpg',
    'Berserk - 001 (v01) - p005.jpg',
    'Berserk - 001 (v01) - p008.jpg',
    'Berserk - 001 (v01) - p009.jpg',
  ]);
});

test('matchFilesToOrderList matches across extensions/tokens and keeps pasted order', () => {
  const uploaded = [
    { name: 'Berserk - 001 (v01) - p005.png' },
    { name: 'Berserk - 001 (v01) - p006.png' },
    { name: 'Berserk - 001 (v01) - p008.png' },
    { name: 'Berserk - 001 (v01) - p009.png' },
    { name: 'Berserk - 001 (v01) - p010.png' },
  ];

  const orderList = [
    'Berserk - 001 (v01) - p010.jpg',
    'Berserk - 001 (v01) - p005.jpg',
    'Berserk - 001 (v01) - p008.jpg',
    'Berserk - 001 (v01) - p009.jpg',
  ];

  const result = matchFilesToOrderList(uploaded, orderList);
  assert.deepEqual(
    result.ordered.map((f) => f.name),
    [
      'Berserk - 001 (v01) - p010.png',
      'Berserk - 001 (v01) - p005.png',
      'Berserk - 001 (v01) - p008.png',
      'Berserk - 001 (v01) - p009.png',
    ]
  );
  assert.equal(result.unmatchedNames.length, 0);
  assert.deepEqual(
    result.unusedFiles.map((f) => f.name),
    ['Berserk - 001 (v01) - p006.png']
  );
});

test('parseSubtitleScript parses <substitute> Arabic [Page XX] blocks into line cues', () => {
  const raw = `<substitute
[Page 01]
فِي ظُلْمَةِ اللَّيْلِ وَبِجِوَارِ نَارٍ مُشْتَعِلَةٍ.
يُطْبِقُ الْمَسْخُ أَطْرَافَهُ عَلَى جَسَدِهِ.
[Page 02]
يَصْرُخُ الْوَحْشُ بِأَنَّهُ قَدْ سَقَطَ فِي الْفَخِّ.
/>`;

  const pages = parseSubtitleScript(raw);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].pageNumber, 1);
  assert.equal(pages[0].isRtl, true);
  assert.equal(pages[0].lines.length, 2);
  assert.equal(pages[1].pageNumber, 2);
  assert.equal(pages[1].lines.length, 1);
});

test('parseSubtitleScript supports offset chapter page numbers and spread ranges like [Page 130-131]', () => {
  const raw = `[Page 099]
يَسِيرُ بَاكْ فِي مَمَرِّ الْغَابَةِ.

[Page 130-131]
يَمُدُّ الْقِسِّيسُ يَدَهُ صَارِخًا.
تَتَوَهَّجُ مَحَاجِرُ الْجُمْجُمَةِ.

[Page 132]
يُرَاقِبُ الْقِسِّيسُ زَحْفَ الْهَيَاكِلِ.`;

  const pages = parseSubtitleScript(raw);
  assert.equal(pages.length, 3);
  assert.equal(pages[0].pageNumber, 99);
  assert.equal(pages[1].pageNumber, 130);
  assert.equal(pages[1].lines.length, 2);
  assert.equal(pages[2].pageNumber, 132);
});

test('formatSrtTimestamp and exportToSrt produce valid YouTube SRT captions', () => {
  assert.equal(formatSrtTimestamp(0), '00:00:00,000');
  assert.equal(formatSrtTimestamp(65.432), '00:01:05,432');

  const srt = exportToSrt([
    {
      id: 'c1',
      pageNumber: 1,
      text: 'فِي ظُلْمَةِ اللَّيْلِ',
      isRtl: true,
      startSec: 0,
      endSec: 4.5,
    },
  ]);

  assert.ok(srt.includes('00:00:00,000 --> 00:00:04,500'));
  assert.ok(srt.includes('فِي ظُلْمَةِ اللَّيْلِ'));
});

test('hasUnappliedScriptChanges flags unparsed or stale narration scripts cleanly', () => {
  const script = `[Page 01]\nLine A\n[Page 02]\nLine B`;
  assert.equal(hasUnappliedScriptChanges('', []), false);
  assert.equal(hasUnappliedScriptChanges(script, []), true);
  assert.equal(
    hasUnappliedScriptChanges(script, [
      { id: 'c1', pageNumber: 1, text: 'Old demo cue', isRtl: false, startSec: 0, endSec: 3 },
    ]),
    true
  );
  assert.equal(
    hasUnappliedScriptChanges(script, [
      { id: 'c1', pageNumber: 1, text: 'Line A', isRtl: false, startSec: 0, endSec: 3 },
    ]),
    false
  );
});
