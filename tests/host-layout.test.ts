import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasAndroidFnosTitlebar } from '../packages/ui/src/utils/host-layout.ts';

test('only the Android fnOS host owns the top inset', () => {
  for (const [ua, expected] of [
  ['Mozilla/5.0 (Linux; Android 15; Redmi) FNAppType/Android FNAppVer/1.2.3', true],
  ['Mozilla/5.0 (Linux; Android 14; wv) FNAppVer/1.0.0', true],
  ['Mozilla/5.0 (Linux; Android 15) FNAppType/Android', true],
  ['Mozilla/5.0 (Linux; Android 15) Chrome/140.0 Mobile Safari/537.36', false],
  ['Mozilla/5.0 (Linux; Android 14; wv)', false],
  ['Mozilla/5.0 (iPhone) FNAppType/iOS FNAppVer/1.0.0', false],
  ['Mozilla/5.0 (Windows NT 10.0) FNAppVer/1.0.0', false],
  ['', false],
] as const) {
    assert.equal(hasAndroidFnosTitlebar(ua), expected, ua);
  }
});
