import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mosaicPixels } from '../packages/ui/src/utils/mosaic.ts';

test('mask flattens blocks including partial edges without changing source pixels', () => {
  const source = new Uint8ClampedArray([
    0, 10, 20, 255, 100, 110, 120, 255, 230, 240, 250, 255,
    20, 30, 40, 255, 120, 130, 140, 255, 250, 240, 230, 255,
  ]);
  const original = source.slice();
  const masked = mosaicPixels(source, 3, 2, 2);
  assert.deepEqual(source, original);
  for (const pixel of [0, 1, 3, 4]) assert.deepEqual([...masked.slice(pixel * 4, pixel * 4 + 4)], [60, 70, 80, 255]);
  for (const pixel of [2, 5]) assert.deepEqual([...masked.slice(pixel * 4, pixel * 4 + 4)], [240, 240, 240, 255]);
  assert.notDeepEqual(masked, source);
});
