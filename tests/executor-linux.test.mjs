import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile, chmod, chown, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Explicit opt-in inside a disposable container: never modify a developer or CI host's sudoers.
const isolated = process.env.FNOS_REVIEW_CONTAINER === '1' && existsSync('/.dockerenv') && process.platform === 'linux' && process.getuid() === 0;
test('Linux root upgrade installs exact sudo permission and clears only confirmed log lines', {skip: !isolated}, async () => {
  const dir=await mkdtemp('/tmp/fnos-review-'); await chmod(dir,0o755);
  const script='/usr/local/sbin/fnos-review-executor.sh', policy='/etc/sudoers.d/fnos-review', anchor=join(dir,'anchor');
  const invoke=(cmd,args,input)=>spawnSync(cmd,args,{encoding:'utf8',input});
  const setup=invoke('useradd',['--system','fnos-app-shutdown']);assert.equal(setup.status,0,setup.stderr);
  await mkdir(join(dir,'executor'));await chmod(join(dir,'executor'),0o755);
  const uid=Number(invoke('id',['-u','fnos-app-shutdown']).stdout.trim());
  const gid=Number(invoke('id',['-g','fnos-app-shutdown']).stdout.trim());
  await chown(join(dir,'executor'),uid,gid);
  const file=join(dir,'executor/2026-12.log'),raw='first\nsecond\nthird\n';await writeFile(file,raw);await chmod(file,0o644);
  await writeFile(anchor,dir+'\n');await chmod(anchor,0o600);
  const source=(await readFile(new URL('../packages/server/assets/fnos-shutdown-executor.sh',import.meta.url),'utf8')).split('case "${1:-}" in')[0];
  await writeFile(script,source+`\nINSTALLED_EXECUTOR="${script}"\nSUDOERS_FILE="${policy}"\nPRIVILEGED_DATA_DIR_FILE="${anchor}"\ncase "\${1:-}" in\n--migrate) migrate_privileged_permissions ;;\n--clear-logs) [ "$#" -eq 1 ] || exit 3; privileged_clear_logs ;;\n*) exit 3 ;;\nesac\n`);await chmod(script,0o700);
  const old=`fnos-app-shutdown ALL=(root) NOPASSWD: ${script} --privileged-dry-run\n`;await writeFile(policy,old);await chmod(policy,0o440);
  const hash=createHash('sha256').update(raw).digest('hex');const plan=`2026-12\n${hash}\n2\n`;
  const clear=(args=[],input=plan)=>invoke('runuser',['-u','fnos-app-shutdown','--','sudo','-n',script,'--clear-logs',...args],input);
  try {
    assert.equal(invoke('/usr/sbin/visudo',['-cf',policy]).status,0);
    assert.notEqual(clear().status,0);assert.equal(await readFile(file,'utf8'),raw);
    const migration=invoke(script,['--migrate']);assert.equal(migration.status,0,migration.stderr);
    assert.equal(invoke('/usr/sbin/visudo',['-cf',policy]).status,0);
    assert.equal(await readFile(policy,'utf8'),old.trimEnd()+`, ${script} --clear-logs\n`);
    const inode=(await stat(policy)).ino;assert.equal(invoke(script,['--migrate']).status,0);assert.equal((await stat(policy)).ino,inode);
    assert.notEqual(clear(['extra']).status,0);assert.equal(await readFile(file,'utf8'),raw);
    const stale=clear([],`2026-12\n${'0'.repeat(64)}\n2\n`);assert.equal(stale.status,4,stale.stderr);assert.equal(await readFile(file,'utf8'),raw);
    const blocked=invoke('flock',['/run/fnos-shutdown.lock','runuser','-u','fnos-app-shutdown','--','sudo','-n',script,'--clear-logs'],plan);assert.equal(blocked.status,2,blocked.stderr);
    const deleted=clear();assert.equal(deleted.status,0,deleted.stderr);assert.equal(await readFile(file,'utf8'),'first\nthird\n');
    const metadata=await stat(file);const directoryMetadata=await stat(join(dir,'executor'));assert.equal(directoryMetadata.uid,0);assert.equal(directoryMetadata.gid,0);assert.equal(directoryMetadata.mode & 0o777,0o755);
    assert.equal(metadata.uid,0);assert.equal(metadata.gid,0);assert.equal(metadata.mode & 0o777,0o644);
  } finally {await rm(policy,{force:true});await rm(script,{force:true});await rm(dir,{recursive:true,force:true});}
});
