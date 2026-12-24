import test from 'node:test';
import assert from 'node:assert/strict';
import { PagedByteStore } from './webcodecsRenderer';

test('PagedByteStore handles cross-page writes and random-offset header patches accurately', async () => {
  const store = new PagedByteStore(1024);

  const first = new Uint8Array(1500);
  for (let i = 0; i < first.length; i++) first[i] = i % 251;
  store.write(first, 0);

  const patch = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
  store.write(patch, 16);

  const tail = new Uint8Array(700).fill(0xab);
  store.write(tail, 1500);

  assert.equal(store.byteLength, 2200);

  const blob = store.toBlob('video/mp4');
  assert.equal(blob.size, 2200);
  assert.equal(blob.type, 'video/mp4');

  const out = new Uint8Array(await blob.arrayBuffer());
  assert.deepEqual(Array.from(out.slice(16, 24)), [10, 20, 30, 40, 50, 60, 70, 80]);
  assert.equal(out[1024], 1024 % 251);
  assert.equal(out[1499], 1499 % 251);
  assert.equal(out[1500], 0xab);
  assert.equal(out[2199], 0xab);

  store.clear();
  assert.equal(store.byteLength, 0);
});
