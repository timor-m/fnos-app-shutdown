import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, writeFile, rm, stat, symlink, unlink, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const source=(await readFile('packages/server/assets/fnos-shutdown-executor.sh','utf8')).split('case "${1:-}" in')[0].replaceAll('/usr/sbin/visudo','test_visudo');
await mkdir(new URL('../work/', import.meta.url), {recursive:true});

test('installed executor migrates the exact previous permission rule atomically and only once', async () => {
  const dir=await mkdtemp(join(process.cwd(),'work/permission-upgrade-'));
  const script=join(dir,'installed.sh'),rules=join(dir,'sudoers'),anchor=join(dir,'anchor');
  const old=`fnos-app-shutdown ALL=(root) NOPASSWD: ${script} --privileged-dry-run`;
  const expected=old+`, ${script} --clear-logs\n`;
  const harness=source+`
INSTALLED_EXECUTOR="$TEST_DIR/installed.sh"
SUDOERS_FILE="$TEST_DIR/sudoers"
PRIVILEGED_DATA_DIR_FILE="$TEST_DIR/anchor"
id() { printf '%s' "$TEST_UID"; }
stat() {
  [ "$TEST_BAD_META" != 1 ] || { printf '1000:1000:777'; return; }
  case "$3" in "$INSTALLED_EXECUTOR") printf '0:0:700';; "$SUDOERS_FILE") printf '0:0:440';; *) printf '0:0:600';; esac
}
chown() { :; }
sync() { :; }
test_visudo() { printf x >> "$TEST_DIR/validated"; [ "$TEST_BAD_SYNTAX" != 1 ]; }
migrate_privileged_permissions
`;
  await writeFile(script,harness);await writeFile(anchor,dir);
  const run=(extra={},path=script)=>spawnSync('bash',[path],{encoding:'utf8',env:{...process.env,TEST_DIR:dir,TEST_UID:'0',TEST_BAD_META:'0',TEST_BAD_SYNTAX:'0',...extra}});
  try {
    await writeFile(rules,old+'\n');assert.equal(run().status,0);assert.equal(await readFile(rules,'utf8'),expected);assert.equal((await stat(rules)).mode & 0o777,0o440);
    const inode=(await stat(rules)).ino;assert.equal(run().status,0);assert.equal((await stat(rules)).ino,inode);assert.equal(await readFile(join(dir,'validated'),'utf8'),'x');
    await chmod(rules,0o600); // Reset a test fixture after checking its installed read-only mode.
    await writeFile(rules,old+'\n');assert.equal(run({TEST_BAD_SYNTAX:'1'}).status,1);assert.equal(await readFile(rules,'utf8'),old+'\n');
    assert.equal(run({TEST_BAD_META:'1'}).status,1);assert.equal(await readFile(rules,'utf8'),old+'\n');
    assert.equal(run({TEST_UID:'1000'}).status,0);assert.equal(await readFile(rules,'utf8'),old+'\n');
    const untrusted=join(dir,'package-copy.sh');await writeFile(untrusted,harness);assert.equal(run({},untrusted).status,0);assert.equal(await readFile(rules,'utf8'),old+'\n');
    await writeFile(rules,'# administrator custom rule\n');assert.equal(run().status,0);assert.equal(await readFile(rules,'utf8'),'# administrator custom rule\n');
    await unlink(rules);assert.equal(run().status,0);await assert.rejects(stat(rules),/ENOENT/);
    const outside=join(dir,'outside');await writeFile(outside,old+'\n');await symlink(outside,rules);assert.equal(run().status,1);assert.equal(await readFile(outside,'utf8'),old+'\n');
  } finally {await rm(dir,{recursive:true,force:true});}
});
