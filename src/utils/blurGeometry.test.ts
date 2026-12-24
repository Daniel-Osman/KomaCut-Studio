import assert from 'node:assert/strict';
import test from 'node:test';
import type { BlurRegion } from '../types/manga';
import {
  duplicateBlurRegion,
  hitTestBlurRegions,
  moveBlurRegion,
  resizeBlurRegion,
  updateBlurCoordinates,
} from './blurGeometry.ts';

function makeRectBlur(overrides: Partial<BlurRegion> = {}): BlurRegion {
  return {
    id: 'b1',
    x: 0.2,
    y: 0.3,
    w: 0.3,
    h: 0.2,
    style: 'gaussian',
    shape: 'rect',
    intensity: 18,
    feather: 10,
    ...overrides,
  };
}

test('hitTestBlurRegions prioritizes selected resize handles over body drag', () => {
  const b1 = makeRectBlur({ id: 'b1' });
  const b2 = makeRectBlur({ id: 'b2', x: 0.45, y: 0.45, w: 0.2, h: 0.2 });

  // Point right on the SE corner of selected b1 (0.5, 0.5), which also overlaps b2
  const hit = hitTestBlurRegions({ x: 0.5, y: 0.5 }, [b1, b2], 'b1', 0.025, 0.02);
  assert.ok(hit);
  assert.equal(hit.type, 'handle');
  if (hit.type === 'handle') {
    assert.equal(hit.handle, 'se');
    assert.equal(hit.blur.id, 'b1');
  }
});

test('moveBlurRegion clamps to page edges and shifts brush points accurately', () => {
  const brush = makeRectBlur({
    shape: 'brush',
    x: 0.7,
    y: 0.7,
    w: 0.2,
    h: 0.2,
    points: [
      { x: 0.75, y: 0.75 },
      { x: 0.85, y: 0.85 },
    ],
  });

  // Attempt to move past right/bottom edge (dx=+0.5, dy=+0.5 -> clamped to dx=+0.1, dy=+0.1)
  const moved = moveBlurRegion(brush, 0.5, 0.5);
  assert.equal(moved.x, 0.8);
  assert.equal(moved.y, 0.8);
  assert.equal(moved.w, 0.2);
  assert.equal(moved.h, 0.2);
  assert.deepEqual(moved.points, [
    { x: 0.85, y: 0.85 },
    { x: 0.95, y: 0.95 },
  ]);
});

test('resizeBlurRegion adjusts box from nw and se handles and remaps brush points', () => {
  const brush = makeRectBlur({
    shape: 'brush',
    x: 0.2,
    y: 0.2,
    w: 0.2,
    h: 0.2,
    points: [
      { x: 0.2, y: 0.2 },
      { x: 0.4, y: 0.4 },
    ],
  });

  const resizedSe = resizeBlurRegion(brush, 'se', 0.2, 0.2);
  assert.equal(resizedSe.x, 0.2);
  assert.equal(resizedSe.y, 0.2);
  assert.equal(resizedSe.w, 0.4);
  assert.equal(resizedSe.h, 0.4);
  assert.deepEqual(resizedSe.points, [
    { x: 0.2, y: 0.2 },
    { x: 0.6, y: 0.6 },
  ]);

  const resizedNw = resizeBlurRegion(makeRectBlur({ x: 0.3, y: 0.3, w: 0.2, h: 0.2 }), 'nw', -0.1, 0.05);
  assert.equal(resizedNw.x, 0.2);
  assert.equal(resizedNw.y, 0.35);
  assert.equal(resizedNw.w, 0.3);
  assert.equal(resizedNw.h, 0.15);
});

test('updateBlurCoordinates clamps numeric sliders/inputs within [0, 1]', () => {
  const b = makeRectBlur({ x: 0.5, y: 0.5, w: 0.2, h: 0.2 });
  const updated = updateBlurCoordinates(b, { x: 0.95, w: 0.3 });
  assert.equal(updated.w, 0.3);
  assert.equal(updated.x, 0.7);
});

test('duplicateBlurRegion creates new ID and offset copy inside page bounds', () => {
  const b = makeRectBlur({ id: 'orig', label: 'Panel Mask' });
  const copy = duplicateBlurRegion(b, 0.04);
  assert.notEqual(copy.id, 'orig');
  assert.equal(copy.x, 0.24);
  assert.equal(copy.y, 0.34);
  assert.equal(copy.label, 'Panel Mask Copy');
});
