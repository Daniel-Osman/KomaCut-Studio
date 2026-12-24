import test from 'node:test';
import assert from 'node:assert/strict';
import { Muxer, StreamTarget } from 'mp4-muxer';
import { buildYouTubeFfmpegVideoArgs } from './headlessRenderer';
import {
  computeFastStartChunkBudgets,
  getYouTubeEncodingSpec,
  PagedByteStore,
} from './webcodecsRenderer';

test('getYouTubeEncodingSpec matches YouTube SDR bitrates and codec levels', () => {
  const yt1080 = getYouTubeEncodingSpec(1920, 1080, 30, 'youtube');
  assert.equal(yt1080.videoBitrateBps, 8_000_000);
  assert.equal(yt1080.audioBitrateBps, 192_000);
  assert.equal(yt1080.h264Level, '4.2');
  assert.ok(yt1080.codecs.includes('avc1.42002a'));

  const yt1080p60 = getYouTubeEncodingSpec(1920, 1080, 60, 'youtube');
  assert.equal(yt1080p60.videoBitrateBps, 12_000_000);

  const yt1440 = getYouTubeEncodingSpec(2560, 1440, 30, 'youtube');
  assert.equal(yt1440.videoBitrateBps, 16_000_000);
  assert.equal(yt1440.h264Level, '5.1');
  assert.ok(yt1440.codecs[0].startsWith('avc1.42003'));

  const master1080 = getYouTubeEncodingSpec(1920, 1080, 30, 'master');
  assert.ok(master1080.videoBitrateBps > yt1080.videoBitrateBps);
});

test('computeFastStartChunkBudgets omits expectedAudioChunks when audio is absent and muxes moov before mdat', async () => {
  const silentBudget = computeFastStartChunkBudgets(60, 2, false);
  assert.ok(silentBudget.expectedVideoChunks >= 60);
  assert.equal(silentBudget.expectedAudioChunks, undefined);

  const avBudget = computeFastStartChunkBudgets(90, 3, true);
  assert.ok(avBudget.expectedVideoChunks >= 90);
  assert.ok((avBudget.expectedAudioChunks ?? 0) > 100);

  const store = new PagedByteStore(64 * 1024);
  const muxer = new Muxer({
    target: new StreamTarget({
      onData: (data, pos) => store.write(data, pos),
      chunked: false,
    }),
    video: { codec: 'avc', width: 1920, height: 1080, frameRate: 30 },
    fastStart: silentBudget,
  });

  // Minimal Annex-B IDR slice-like payload + description for muxer placement check
  muxer.addVideoChunkRaw(new Uint8Array([0x00, 0x00, 0x00, 0x05, 0x65, 0x88, 0x84, 0x21]), 'key', 0, 33333, {
    decoderConfig: {
      codec: 'avc1.42002a',
      description: new Uint8Array([1, 0x42, 0x00, 0x2a, 0xff, 0xe1, 0, 4, 0x67, 0x42, 0, 0x2a, 1, 0, 2, 0x68, 0xce]),
    },
  });
  muxer.finalize();

  const bytes = new Uint8Array(await store.toBlob('video/mp4').arrayBuffer());
  const ascii = Buffer.from(bytes).toString('latin1');
  const moovIdx = ascii.indexOf('moov');
  const mdatIdx = ascii.indexOf('mdat');
  assert.ok(moovIdx > 0, 'moov atom should exist');
  assert.ok(mdatIdx > 0, 'mdat atom should exist');
  assert.ok(moovIdx < mdatIdx, 'moov atom must precede mdat (+faststart)');
});

test('buildYouTubeFfmpegVideoArgs configures High profile, 2 B-frames, closed GOP, BT.709, and faststart', () => {
  const args = buildYouTubeFfmpegVideoArgs(1920, 30, 'youtube');
  assert.ok(args.includes('-profile:v') && args.includes('high'));
  assert.ok(args.includes('-bf') && args.includes('2'));
  assert.ok(args.includes('+cgop'));
  assert.ok(args.includes('-colorspace') && args.includes('bt709'));
  assert.ok(args.includes('-movflags') && args.includes('+faststart'));
  assert.ok(args.includes('-crf') && args.includes('20'));

  const args1440 = buildYouTubeFfmpegVideoArgs(2560, 30, 'youtube');
  assert.equal(args1440[args1440.indexOf('-level:v') + 1], '5.1');
});
