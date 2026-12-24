import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultProjectUiState,
  generateNextProjectName,
  mergeUiStatePatch,
  sanitizeProjectName,
  sortProjectsByUpdated,
} from './projectHelpers';

test('sanitizeProjectName trims whitespace, caps length, and handles empty fallback', () => {
  assert.equal(sanitizeProjectName('   Berserk   Ch 01  '), 'Berserk Ch 01');
  assert.equal(sanitizeProjectName('   ', 'Fallback Name'), 'Fallback Name');
  assert.equal(sanitizeProjectName('A'.repeat(100)).length, 64);
});

test('generateNextProjectName picks sequential non-colliding project names', () => {
  assert.equal(generateNextProjectName([]), 'Manga Project');
  assert.equal(generateNextProjectName(['Manga Project', 'manga project 2']), 'Manga Project 3');
});

test('mergeUiStatePatch preserves nested scrollYByTab and import inspection state', () => {
  const initial = createDefaultProjectUiState('page-1');
  const step1 = mergeUiStatePatch(initial, {
    activeTab: 'sync',
    scrollYByTab: { ...initial.scrollYByTab, sync: 420 },
    syncZoomLevel: 4,
    importPagesExpanded: true,
    importInspectedPageIndex: 3,
    importListScrollTop: 260,
  });
  const step2 = mergeUiStatePatch(step1, {
    activeTab: 'blur',
    scrollYByTab: { ...step1.scrollYByTab, blur: 180 },
  });

  assert.equal(step2.activeTab, 'blur');
  assert.equal(step2.scrollYByTab.sync, 420);
  assert.equal(step2.scrollYByTab.blur, 180);
  assert.equal(step2.syncZoomLevel, 4);
  assert.equal(step2.importPagesExpanded, true);
  assert.equal(step2.importInspectedPageIndex, 3);
  assert.equal(step2.importListScrollTop, 260);
});

test('sortProjectsByUpdated orders newest modified project first', () => {
  const sorted = sortProjectsByUpdated([
    { id: 'a', updatedAt: 100 },
    { id: 'b', updatedAt: 500 },
    { id: 'c', updatedAt: 250 },
  ]);
  assert.deepEqual(
    sorted.map((s) => s.id),
    ['b', 'c', 'a']
  );
});
