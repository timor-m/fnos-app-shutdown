import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, unlink, symlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { matchingLogLines } from '../packages/shared/log-filter.ts';
import { planLogClear, clearLogSelection } from '../packages/server/services/log-clear.service.ts';

const run = (date, id, result, text = 'sample') => [`[${date} 01:00:00] === 触发执行（v1.0.7，run=${id}）===`, `[${date} 01:00:01] ${text}`, `[${date} 01:00:02] [result=${result}] done`];
const filter = { date: '2026-12-01', result: 'unmet', keyword: '' };
await mkdir(new URL('../work/', import.meta.url), {recursive:true});

test('clear matches the full month beyond loaded pages while preserving other dates/results and headers', () => {
  const first = run('2026-12-01', 'old-unloaded', 'max_rounds_reached', 'TARGET');
  const otherDay = run('2026-12-02', 'other-day', 'max_rounds_reached');
  const tail = Array.from({length: 200}, (_, i) => run('2026-12-01', 'keep-'+i, 'poweroff')).flat();
  const lines = [...first, ...otherDay, ...tail];
  assert.ok(lines.length > 500);
  assert.deepEqual(matchingLogLines(lines, filter), [0,1,2]);
  assert.deepEqual(matchingLogLines(lines, {...filter, keyword:'target'}), [1]);
  assert.deepEqual(matchingLogLines(lines, {...filter, keyword:'触发执行'}), []);
  assert.deepEqual(matchingLogLines(lines, {...filter, keyword:'missing'}), []);
  assert.deepEqual(matchingLogLines([first[0]],{...filter,result:'',keyword:'missing'}),[]);
  const midnight = ['[2026-11-30 23:59:00] === 触发执行（v1.0.7，run=midnight）===', '[2026-12-01 00:00:00] [result=error] failed'];
  assert.deepEqual(matchingLogLines(midnight,{...filter,result:'error'}),[1]);
});

test('restart sessions use the fixed result marker without changing shutdown classification', () => {
  const restarted = run('2026-12-01', 'restart-run', 'restart');
  assert.deepEqual(matchingLogLines(restarted, {...filter, result: 'restart'}), [0,1,2]);
  assert.deepEqual(matchingLogLines(restarted, {...filter, result: 'poweroff'}), []);
});

test('preview is read-only, clear checks snapshot, preserves unrelated bytes and never touches status/config', async () => {
  const dir = await mkdtemp(join(process.cwd(),'work/clear-'));
  process.env.STORAGE_DIR=dir; process.env.NODE_ENV='development'; delete process.env.FNOS_SOCKET_PATH;
  await mkdir(join(dir,'executor'));
  const file=join(dir,'executor/2026-12.log');
  const original=[...run('2026-12-01','remove','max_rounds_reached'),...run('2026-12-02','keep','poweroff')].join('\n')+'\n';
  await writeFile(file,original); await writeFile(join(dir,'executor/status.json'),'untouched');
  try {
    const plan=await planLogClear(filter);assert.equal(plan.indices.length,3);assert.equal(await readFile(file,'utf8'),original);
    await writeFile(file,original+'[2026-12-02 01:01:00] appended\n');
    await assert.rejects(clearLogSelection(filter,plan.snapshot),/日志已变化/);
    assert.equal(await readFile(file,'utf8'),original+'[2026-12-02 01:01:00] appended\n');
    const fresh=await planLogClear(filter);assert.equal(await clearLogSelection(filter,fresh.snapshot),3);
    assert.equal(await readFile(file,'utf8'),run('2026-12-02','keep','poweroff').join('\n')+'\n'+'[2026-12-02 01:01:00] appended\n');
    assert.equal(await readFile(join(dir,'executor/status.json'),'utf8'),'untouched');
    assert.equal((await planLogClear(filter)).indices.length,0);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('privileged clearer validates snapshot and line plan under executor lock; symlinks are rejected', async () => {
  const dir=await mkdtemp(join(process.cwd(),'work/root-clear-'));await mkdir(join(dir,'executor'));
  const file=join(dir,'executor/2026-12.log');const raw='first\nsecond\nthird\n';const hash=createHash('sha256').update(raw).digest('hex');
  let source=(await readFile('packages/server/assets/fnos-shutdown-executor.sh','utf8')).split('case "${1:-}" in')[0];
  source=source.replace('exec 9>/run/fnos-shutdown.lock','exec 9>"$DATA_DIR/test.lock"');
  const harness=source+'\nload_privileged_data_dir() { DATA_DIR="$TEST_DIR"; }\nstat() { printf "0:0:755"; }\nflock() { [ "$TEST_BUSY" != 1 ]; }\nprivileged_clear_logs\n';
  await writeFile(join(dir,'harness.sh'),harness);
  const exec=(input,busy='0')=>spawnSync('bash',[join(dir,'harness.sh')],{input,encoding:'utf8',env:{...process.env,TEST_DIR:dir,TEST_BUSY:busy}});
  try {
    await writeFile(file,raw);
    assert.equal(exec(`2026-12\n${'0'.repeat(64)}\n2\n`).status,4);assert.equal(await readFile(file,'utf8'),raw);
    assert.equal(exec(`../../etc\n${hash}\n2\n`).status,3);
    assert.equal(exec(`2026-12\n${hash}\n2\n2\n`).status,3);
    assert.equal(exec(`2026-12\n${hash}\n2\n`,'1').status,2);
    const result=exec(`2026-12\n${hash}\n2\n`);assert.equal(result.status,0,result.stderr);assert.equal(await readFile(file,'utf8'),'first\nthird\n');
    const outside=join(dir,'outside.log');await writeFile(outside,raw);await unlink(file);await symlink(outside,file);
    assert.equal(exec(`2026-12\n${hash}\n2\n`).status,3);assert.equal(await readFile(outside,'utf8'),raw);
  } finally {await rm(dir,{recursive:true,force:true});}
});

test('clear API requires same origin and login, validates filters and returns full preview counts', async () => {
  const { createServer } = await import('node:http');
  const dir=await mkdtemp(join(process.cwd(),'work/clear-api-'));process.env.STORAGE_DIR=dir;process.env.NODE_ENV='development';delete process.env.FNOS_SOCKET_PATH;
  await mkdir(join(dir,'executor'));const file=join(dir,'executor/2026-12.log');await writeFile(file,run('2026-12-01','api','max_rounds_reached').join('\n')+'\n');
  const { middleware }=await import('../.server-dist/server/index.mjs');const server=createServer(middleware);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const send=(body,from=origin)=>fetch(origin+'/app/fnos-app-shutdown/api/logs/clear',{method:'POST',headers:{Origin:from,'Content-Type':'application/json'},body:JSON.stringify(body)});
  try {
    assert.equal((await send({action:'preview',filter},'https://other.example')).status,403);
    assert.equal((await send({action:'preview',filter:{...filter,date:'../../etc'}})).status,400);
    const response=await send({action:'preview',filter});assert.equal(response.status,200);const preview=(await response.json()).data;assert.equal(preview.count,3);
    assert.equal((await send({action:'clear',filter,snapshot:'0'.repeat(64)})).status,409);
    const result=await send({action:'clear',filter,snapshot:preview.snapshot});assert.equal(result.status,200);assert.equal((await result.json()).data.deleted,3);assert.equal(await readFile(file,'utf8'),'');
    process.env.NODE_ENV='production';assert.equal((await send({action:'preview',filter})).status,401);
  } finally {await new Promise(resolve=>server.close(resolve));await rm(dir,{recursive:true,force:true});}
});


test('production clear reports authorization, old executor and directory failures without exposing stderr', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'work/clear-production-'));
  const saved = {PATH: process.env.PATH, STORAGE_DIR: process.env.STORAGE_DIR, NODE_ENV: process.env.NODE_ENV};
  try {
    await mkdir(join(dir, 'executor'));await mkdir(join(dir, 'bin'));
    process.env.STORAGE_DIR = dir;process.env.NODE_ENV = 'production';process.env.PATH = join(dir, 'bin') + ':' + saved.PATH;
    const file = join(dir, 'executor/2026-12.log');
    const raw = run('2026-12-01', 'production', 'max_rounds_reached').join('\n') + '\n';
    await writeFile(file, raw);
    const snapshot = (await planLogClear(filter)).snapshot;
    for (const [stderr, code, message, status] of [
      ['sudo: a password is required', 1, '日志清理授权不可用', 503],
      ['用法: fnos-shutdown-executor.sh --install <数据目录>', 3, '已部署执行器不支持日志清理', 503],
      ['日志目录权限异常，未清理', 1, '日志目录权限异常', 503],
      ['缺少 /etc/fnos-shutdown-data-dir', 1, '执行器数据目录配置异常', 503],
      ['private diagnostic', 1, '日志清理失败', 503],
      ['private diagnostic', 4, '日志已变化', 409],
      ['private diagnostic', 2, '执行器正在运行', 409],
    ]) {
      await writeFile(join(dir, 'bin/sudo'), `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '${stderr}' >&2\nexit ${code}\n`);
      await chmod(join(dir, 'bin/sudo'), 0o755);
      await assert.rejects(clearLogSelection(filter, snapshot), error => error.statusCode === status && error.message.includes(message) && !error.message.includes('private diagnostic'));
      assert.equal(await readFile(file, 'utf8'), raw);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, {recursive: true, force: true});
  }
});
