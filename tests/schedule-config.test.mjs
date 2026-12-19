import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateConfig, toStoredConfig, defaultConfig } from '../packages/server/services/config.service.ts';
import { isInSchedule, parseWindowTime } from '../packages/server/utils/local-time.ts';

function migrate(input, collect = false) {
  const errors = [];
  const config = validateConfig(input, (path, problem) => { if (collect) errors.push(`${path}: ${problem}`); });
  return { config, errors };
}

// 旧版判定：window（左闭右开、跨零点）+ calendar_rules（按当前日期/星期）。
function legacyIn(config, date) {
  const start = parseWindowTime(config.schedule.plans[0].start);
  const end = parseWindowTime(config.schedule.plans[0].end);
  const minutes = date.getHours() * 60 + date.getMinutes();
  const inWindow = start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  if (!inWindow) return false;
  const plan = config.schedule.plans[0];
  return plan.weekdays.includes(date.getDay()) && !config.schedule.skip_dates.includes(
    `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  );
}

test('legacy window and calendar rules migrate to one plan without changing semantics', () => {
  const { config } = migrate({
    enabled: true,
    window: { start: '22:00', end: '06:00' },
    checks: { calendar_rules: { enabled: true, skip_weekdays: [0, 6], skip_dates: ['01-01', '05-01'] } }
  });
  assert.deepEqual(config.schedule.plans[0].weekdays, [1, 2, 3, 4, 5]);
  assert.equal(config.schedule.plans[0].start, '22:00');
  assert.equal(config.schedule.plans[0].end, '06:00');
  assert.deepEqual(config.schedule.skip_dates, ['01-01', '05-01']);

  // 属性校验：随机时刻下旧规则与新排期逐分钟一致（含跨零点、例外日期、周末）。
  for (let i = 0; i < 500; i++) {
    const date = new Date(2026, i % 12, (i * 7) % 28 + 1, i % 24, (i * 13) % 60);
    const legacy = legacyIn(config, date);
    const current = isInSchedule(date, config.schedule);
    assert.equal(current, legacy, `mismatch at ${date.toString()}`);
  }
});

test('disabled calendar rules ignore skip arrays and all-skipped days disable the plan', () => {
  const { config } = migrate({ window: { start: '23:00', end: '08:00' }, checks: { calendar_rules: { enabled: false, skip_weekdays: [0, 1], skip_dates: ['01-01'] } } });
  assert.deepEqual(config.schedule.plans[0].weekdays, [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(config.schedule.skip_dates, []);

  const allSkipped = migrate({ window: { start: '23:00', end: '08:00' }, checks: { calendar_rules: { enabled: true, skip_weekdays: [0, 1, 2, 3, 4, 5, 6], skip_dates: [] } } }).config;
  assert.equal(allSkipped.schedule.plans[0].enabled, false);
  assert.deepEqual(allSkipped.schedule.plans[0].weekdays, []);
});

test('stored config keeps legacy mirror for old executors and exact single-plan mapping', () => {
  const { config } = migrate({
    window: { start: '21:30', end: '07:00' },
    checks: { calendar_rules: { enabled: true, skip_weekdays: [5, 6], skip_dates: ['12-25'] } }
  });
  const stored = toStoredConfig(config);
  assert.equal(stored.version, 2);
  assert.deepEqual(stored.window, { start: '21:30', end: '07:00' });
  assert.deepEqual(stored.checks.calendar_rules, { enabled: true, skip_weekdays: [5, 6], skip_dates: ['12-25'] });
  assert.deepEqual(stored.schedule_days['1'], ['21:30-07:00']);
  assert.deepEqual(stored.schedule_days['6'], []);
  assert.deepEqual(stored.schedule_skip_dates, ['12-25']);

  // 存回的文件再读取（含旧字段）仍按 v2 计划解析。
  const reread = migrate(JSON.parse(JSON.stringify(stored))).config;
  assert.deepEqual(reread.schedule, config.schedule);
});

test('multiple plans use a fail-safe legacy mirror so old executors never shut down', () => {
  const { config } = migrate({
    schedule: {
      plans: [
        { id: 'a', enabled: true, start: '23:00', end: '08:00', weekdays: [1], note: '' },
        { id: 'b', enabled: true, start: '12:00', end: '13:00', weekdays: [2], note: '' }
      ],
      skip_dates: []
    }
  });
  const stored = toStoredConfig(config);
  assert.deepEqual(stored.window, { start: '00:00', end: '00:01' });
  assert.deepEqual(stored.checks.calendar_rules.skip_weekdays, [0, 1, 2, 3, 4, 5, 6]);
});

test('overlap and invalid skip dates are reported for the write path', () => {
  const { errors } = migrate({
    schedule: {
      plans: [
        { id: 'a', enabled: true, start: '23:00', end: '08:00', weekdays: [1, 2], note: '' },
        { id: 'b', enabled: true, start: '07:00', end: '09:00', weekdays: [2], note: '' }
      ],
      skip_dates: ['02-30', '13-01']
    }
  }, true);
  assert.ok(errors.some((error) => error.includes('时间重叠')));
  assert.ok(errors.some((error) => error.includes('skip_dates')));
});

test('schedule defaults to a daily overnight plan', () => {
  const config = defaultConfig();
  assert.equal(config.version, 2);
  assert.deepEqual(config.schedule.plans[0], { id: 'default', enabled: true, start: '23:00', end: '08:00', weekdays: [0, 1, 2, 3, 4, 5, 6], note: '' });
  assert.deepEqual(config.schedule.skip_dates, []);
});