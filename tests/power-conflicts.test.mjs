import assert from 'node:assert/strict';
import { test } from 'node:test';
import { conflictGroups, powerConflicts } from '../packages/ui/src/utils/power-conflicts.ts';

const now = '2026-12-31T22:00:00-08:00'; // Thursday on the NAS, Friday in UTC
const timed = (time, weekdays = [5]) => ({
  enabled: true, plans: [{ id: 'p', enabled: true, time, weekdays, note: '' }]
});
function shutdown(days = [5], skip_dates = []) {
  const window = { id: 's', enabled: true, weekdays: days, start: '23:00', end: '08:00', note: '' };
  return { enabled: true, schedule: { plans: [window], skip_dates } };
}

test('wake and restart must coincide in weekday and minute, independent of shutdown exceptions', () => {
  const plans = { shutdown: shutdown([5], ['01-01']), wake: timed('07:00'), restart: timed('07:00') };
  for (const page of ['wake', 'restart']) {
    const warnings = powerConflicts(page, plans, now);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /01\/01 周五 07:00 .*开机和重启/);
  }
  assert.deepEqual(powerConflicts('shutdown', plans, now), []);
  plans.restart = timed('07:01');
  assert.deepEqual(powerConflicts('wake', plans, now), []);
  plans.restart = timed('07:00', [6]);
  assert.deepEqual(powerConflicts('wake', plans, now), []);
});

test('shutdown uses the NAS calendar weekday, inclusive start and exclusive end', () => {
  for (const [time, expected] of [['00:00',1], ['07:59',1], ['08:00',0], ['22:59',0], ['23:00',1]]) {
    for (const page of ['wake', 'restart']) {
      const plans = { shutdown: shutdown(), [page]: timed(time) };
      assert.equal(powerConflicts(page, plans, now).length, expected);
      assert.equal(powerConflicts('shutdown', plans, now).length, expected);
      plans.shutdown = shutdown([4]);
      assert.deepEqual(powerConflicts(page, plans, now), []);
    }
  }
});

test('ordinary windows, disabled switches and empty schedules', () => {
  const plans = { shutdown: shutdown(), wake: timed('12:00') };
  Object.assign(plans.shutdown.schedule.plans[0], { start: '11:00', end: '13:00' });
  assert.equal(powerConflicts('wake', plans, now).length, 1);
  for (const item of [plans.shutdown, plans.shutdown.schedule.plans[0], plans.wake, plans.wake.plans[0]]) {
    item.enabled = false;
    assert.deepEqual(powerConflicts('wake', plans, now), []);
    item.enabled = true;
  }
  plans.shutdown.schedule.plans = [];
  assert.deepEqual(powerConflicts('wake', plans, now), []);
});

test('rolling week includes each slot once and ignores unrelated overlaps', () => {
  const plans = { shutdown: shutdown([4]), wake: timed('07:00', [4]), restart: timed('23:00', [4]) };
  const warnings = powerConflicts('shutdown', plans, now);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /12\/31 周四 23:00 重启/);
  assert.match(warnings[1], /01\/07 周四 07:00 开机/);
  assert.equal(powerConflicts('restart', plans, now).length, 1);
  plans.shutdown.schedule.skip_dates = ['01-07'];
  assert.deepEqual(powerConflicts('wake', plans, now), []);
});

test('disabled masters skip detection until both are enabled', () => {
  const plans = { wake: timed('04:00'), restart: timed('04:00') };
  const before = structuredClone(plans);
  assert.equal(conflictGroups('wake', plans, now).length, 1);
  assert.deepEqual(plans, before);
  plans.restart.enabled = false;
  assert.deepEqual(conflictGroups('wake', plans, now), []);
  assert.deepEqual(conflictGroups('restart', plans, now), []);
  plans.wake.enabled = false;
  assert.deepEqual(conflictGroups('wake', plans, now), []);
  plans.restart.enabled = plans.wake.enabled = true;
  assert.equal(conflictGroups('wake', plans, now).length, 1);
  plans.restart.plans[0].enabled = false;
  assert.deepEqual(conflictGroups('wake', plans, now), []);
});
