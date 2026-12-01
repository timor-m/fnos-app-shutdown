import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { feedbackIdentity, sendFeedback, FEEDBACK_BASE } from '../packages/server/services/feedback.service.ts';
import { classifyLogRun } from '../packages/shared/log-filter.ts';

await mkdir(new URL('../work/', import.meta.url), { recursive: true });

test('feedback identity is complete, private and stable across concurrent first requests', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'work/identity-'));
  try {
    const identities = await Promise.all(Array.from({ length: 16 }, () => feedbackIdentity(dir, '')));
    assert.equal(new Set(identities.map(x => x['x-client-id'])).size, 1);
    assert.match(identities[0]['x-client-id'], /^[A-Za-z0-9_-]{43}$/);
    assert.equal(identities[0]['x-app-id'], 'fnos-app-shutdown');
    assert.deepEqual(await feedbackIdentity(dir, 'actual-device-123'), { 'x-app-id': 'fnos-app-shutdown', 'x-device-id': 'actual-device-123' });
    assert.equal((await feedbackIdentity(dir, 'invalid'))['x-client-id'], identities[0]['x-client-id']);
    assert.equal((await feedbackIdentity(dir, ''))['x-client-id'], identities[0]['x-client-id']);
    await writeFile(join(dir, 'feedback-identity'), 'broken');
    assert.deepEqual(await feedbackIdentity(dir, 'actual-device-123'), { 'x-app-id': 'fnos-app-shutdown', 'x-device-id': 'actual-device-123' });
    await assert.rejects(feedbackIdentity(dir, ''), /损坏/);
    assert.equal(await readFile(join(dir, 'feedback-identity'), 'utf8'), 'broken');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('remote requests inject only server identity and enforce timeout, redirect and idempotency', async () => {
  let call;
  const result = await sendFeedback('/feedbacks', { method: 'POST', json: true, key: 'retry-key', body: '{}' }, {
    identity: async () => ({ 'x-app-id': 'fnos-app-shutdown', 'x-client-id': 'installation' }),
    fetch: async (url, options) => { call = { url, options }; return Response.json({ success: true, data: { number: 'B0001' } }); }
  });
  assert.deepEqual(result, { number: 'B0001' });
  assert.equal(call.url, FEEDBACK_BASE + '/feedbacks');
  assert.equal(call.options.redirect, 'error');
  assert.equal(call.options.headers['Idempotency-Key'], 'retry-key');
  assert.equal(call.options.headers.Cookie, undefined);
  assert.equal(call.options.headers.Authorization, undefined);
  assert.ok(call.options.signal);
});

test('remote failures are actionable and never reflect upstream secrets', async () => {
  for (const [status, body, expected] of [[404, { code: 'APP_NOT_FOUND', message: 'secret' }, /尚未登记/], [409, { code: 'DEVICE_ID_CONFLICT', message: 'secret' }, /其他设备/], [500, { message: 'secret' }, /暂不可用/]]) {
    await assert.rejects(sendFeedback('/feedbacks', {}, { identity: async () => ({}), fetch: async () => Response.json(body, { status }) }), error => expected.test(error.message) && !error.message.includes('secret'));
  }
});

test('attachments reject unsupported or oversized upstream content', async () => {
  for (const response of [new Response('<script>', { headers: { 'content-type': 'text/html' } }), new Response(new Uint8Array(10 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/png' } })]) {
    await assert.rejects(sendFeedback('/feedback-attachments/1', { attachment: true }, { identity: async () => ({}), fetch: async () => response }), /附件响应异常/);
  }
});

test('result classification relies on fixed markers, including partial and historical runs', () => {
  const marker = '[2026-12-01 01:00:00] === 触发执行（v1.0.6，run=sample）===';
  assert.equal(classifyLogRun([marker]), 'pending');
  assert.equal(classifyLogRun(['旧文案：执行成功']), 'unknown');
  assert.equal(classifyLogRun(['内容包含 [result=poweroff]']), 'unknown');
  assert.equal(classifyLogRun(['[result=max_rounds_reached] 未满足条件']), 'unmet');
  assert.equal(classifyLogRun([marker, '[event=warning] 测量失败']), 'warning');
  assert.equal(classifyLogRun([marker, '[result=poweroff] 发起', '[result=error] 失败']), 'error');
  assert.equal(classifyLogRun(['[result=skipped] 跳过']), 'skipped');
});
