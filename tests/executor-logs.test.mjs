import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const source = (await readFile(new URL('../packages/server/assets/fnos-shutdown-executor.sh', import.meta.url), 'utf8')).split('case "${1:-}" in')[0];

async function execute(config, overrides = '', skip, variant = source) {
  const dir = await mkdtemp(join(process.cwd(), 'work/executor-'));
  try {
    await writeFile(join(dir, 'config.json'), JSON.stringify(config));
    if (skip) await writeFile(join(dir, 'skip.json'), 'broken');
    const instrumented = variant.replace('write_status() { #', 'write_status() { printf x >> "$DATA_DIR/status-writes"; #');
    const harness = instrumented + `\nflock() { return 0; }\nsync() { :; }\nself_update() { :; }\nprune_logs() { :; }\nnow_iso() { printf '2026-12-01T12:00:00+08:00'; }\nin_window() { return 1; }\n${overrides}\nmain\n`;
    const script = join(dir, 'harness.sh'); await writeFile(script, harness);
    const result = spawnSync('bash', [script], { env: { ...process.env, FNOS_SHUTDOWN_DATA_DIR: dir, FNOS_SHUTDOWN_LOCK_FILE: join(dir, 'lock') }, encoding: 'utf8' });
    assert.ok(result.status === 0 || result.status === 1, result.stderr);
    const files = await readdir(join(dir, 'executor'));
    const logs = (await Promise.all(files.filter(x => x.endsWith('.log')).map(x => readFile(join(dir, 'executor', x), 'utf8')))).join('');
    return { logs, result, writes: (await readFile(join(dir, "status-writes"), "utf8")).length, status: JSON.parse(await readFile(join(dir, 'executor/status.json'), 'utf8')) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

await mkdir(new URL('../work/', import.meta.url), { recursive: true });

test('normal out-of-window and disabled invocations update heartbeat without any log file', async () => {
  for (const [config, expected] of [[{ enabled: true }, 'out_of_window'], [{ enabled: false }, 'disabled']]) {
    const { logs, result, status } = await execute(config);
    assert.equal(result.status, 0, result.stderr); assert.equal(logs, '');
    assert.equal(status.last_action, expected); assert.equal(status.last_trigger, '2026-12-01T12:00:00+08:00');
  }
});

test('active skip is silent while malformed skip remains visible', async () => {
  const silent = await execute({}, 'skip_active() { return 0; }');
  assert.equal(silent.logs, ''); assert.equal(silent.status.last_action, 'skipped');
  const warning = await execute({}, '', true);
  assert.match(warning.logs, /\[event=warning\]/); assert.equal(warning.status.last_action, 'skipped');
});

test('failed wake preparation prevents poweroff and is classified as an error', async () => {
  const { logs, result, status } = await execute({ max_checks: 1 }, 'touch "$DATA_DIR/wake.json"\nin_window() { return 0; }\nrun_all_checks() { return 0; }\nwake_runtime() { return 1; }');
  assert.equal(result.status, 1, result.stderr);
  assert.equal(status.last_action, 'wake_failed');
  assert.match(logs, /\[result=error\]/);
  assert.doesNotMatch(logs, /\[result=poweroff\]/);
});

test('subshell config warnings and monitor output share exactly one session marker', async () => {
  const { logs, result, status } = await execute({ check_interval_sec: 'invalid', max_checks: 1 }, 'in_window() { return 0; }\nrun_all_checks() { return 1; }\nsleep() { :; }');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(logs.split('\n').filter(x => x.includes('=== 触发执行')).length, 1);
  assert.match(logs, /\[event=warning\]/); assert.match(logs, /\[result=max_rounds_reached\]/);
  assert.equal(status.last_action, 'max_rounds_reached');
});

test('failed poweroff records an error rather than leaving success as the final result', async () => {
  // Substitute the command only inside the isolated test script; never invoke real poweroff.
  const dir = await mkdtemp(join(process.cwd(), 'work/poweroff-'));
  try {
    await writeFile(join(dir, 'config.json'), '{}');
    const script = join(dir, 'harness.sh');
    await writeFile(script, source.replace('exec /sbin/poweroff', 'exec /definitely-absent-test-command') + '\nflock() { :; }\nsync() { :; }\nself_update() { :; }\nprune_logs() { :; }\nin_window() { return 0; }\nrun_all_checks() { return 0; }\nmain\n');
    const result = spawnSync('bash', [script], { env: { ...process.env, FNOS_SHUTDOWN_DATA_DIR: dir, FNOS_SHUTDOWN_LOCK_FILE: join(dir, 'lock') }, encoding: 'utf8' });
    assert.equal(result.status, 1);
    const status = JSON.parse(await readFile(join(dir, 'executor/status.json'), 'utf8'));
    assert.equal(status.last_action, 'poweroff_failed');
    const filename = (await readdir(join(dir, 'executor'))).find(x => x.endsWith('.log'));
    assert.match(await readFile(join(dir, 'executor', filename), 'utf8'), /\[result=error\]/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('normal polling stays silent and the final summary retains only the last busy reason', async () => {
  const { logs, status } = await execute({ max_checks: 2 }, `in_window() { return 0; }\ncheck_enabled() { [ "$1" = cpu ]; }\ncheck_cpu() { R_STATUS=BUSY; R_DETAIL='cpu=50%（阈值 10%）'; return 1; }\nsleep() { :; }`);
  assert.equal(status.last_action, 'max_rounds_reached');
  assert.doesNotMatch(logs, /进入监控循环|检查未通过/);
  assert.equal(logs.split('\n').filter(x => x.includes('[result=max_rounds_reached]')).length, 1);
  assert.match(logs, /最后阻断: cpu — cpu=50%/);
  assert.equal(logs.trim().split('\n').length, 2);
});

test('calendar rule renders Sunday as 周日 while preserving numeric config semantics', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'work/calendar-'));
  try {
    await writeFile(join(dir, 'config.json'), JSON.stringify({ checks: { calendar_rules: { enabled: true, skip_weekdays: [0], skip_dates: [] } } }));
    const harness = source + `\ndate() { case "$1" in +%w) printf '0\\n' ;; +%m-%d) printf '12-06\\n' ;; *) command date "$@" ;; esac; }\ninit_data_paths\nread_config\ncheck_calendar_rules\nprintf '%s\\n' "$R_DETAIL"\n`;
    const script = join(dir, 'harness.sh'); await writeFile(script, harness);
    const result = spawnSync('bash', [script], { env: { ...process.env, FNOS_SHUTDOWN_DATA_DIR: dir }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /今天周日/);
    assert.doesNotMatch(result.stdout, /周0/);
    assert.match(result.stdout, /skip_weekdays=\[0\]/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('ablation: removing the preliminary status write halves quiet-path writes without changing heartbeat', async () => {
  const duplicate = source.replace('    read_config\n    if [ "$CFG_ENABLED"', '    read_config\n    write_status out_of_window false\n    if [ "$CFG_ENABLED"');
  const before = await execute({}, '', false, duplicate);
  const after = await execute({});
  assert.equal(before.writes, 2); assert.equal(after.writes, 1);
  assert.deepEqual(before.status, after.status); assert.equal(after.logs, '');
});
