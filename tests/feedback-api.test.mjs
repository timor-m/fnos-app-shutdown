import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';

await mkdir(new URL('../work/', import.meta.url), { recursive: true });

test('built API enforces login, origin, bounded bodies and server-owned identity', async () => {
  const dir = await mkdtemp(join(process.cwd(), 'work/api-'));
  process.env.STORAGE_DIR = dir; process.env.LOG_DIR = dir; process.env.NODE_ENV = 'development';
  const nativeFetch = globalThis.fetch; const upstream = [];
  const originalSocketPath = process.env.FNOS_SOCKET_PATH;
  delete process.env.FNOS_SOCKET_PATH;
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).startsWith('https://gateway.lby.link/apps/v1/'));
    upstream.push({ url, options });
    if (String(url).endsWith('/feedback-attachments/1')) return new Response(new Uint8Array([137,80,78,71]), {headers:{'content-type':'image/png'}});
    if (String(url).includes('q=missing-app')) return Response.json({ success: false, code: 'APP_NOT_FOUND' }, { status: 404 });
    return Response.json({ success: true, data: options.method === 'POST' ? { number: 'B0001', version: 1 } : { items: [], total: 0 } });
  };
  const { middleware } = await import('../.server-dist/server/index.mjs');
  const startupPath = '/feedbacks?page=1&pageSize=1';
  for (let i = 0; i < 50 && !upstream.some(call => String(call.url).endsWith(startupPath)); i++) await new Promise(resolve => setTimeout(resolve, 10));
  const startup = upstream.filter(call => String(call.url).endsWith(startupPath));
  assert.equal(startup.length, 1);
  assert.equal(startup[0].options.method, 'GET');
  assert.equal(startup[0].options.headers['x-app-id'], 'fnos-app-shutdown');
  assert.equal(startup[0].options.headers['x-debug'], '1');
  const server = createServer(middleware); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const base = origin + '/app/fnos-app-shutdown/api/feedback/';
  const post = (body, extra = {}) => nativeFetch(base + 'tickets', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'Idempotency-Key': 'repeatable-key', ...extra }, body: JSON.stringify(body) });
  try {
    let response = await nativeFetch(base + 'environment');
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
    const environment = (await response.json()).data;
    assert.deepEqual(Object.keys(environment).sort(), ['app', 'deployment', 'server']);
    response = await nativeFetch(base + 'tickets?page=1&pageSize=20'); assert.equal(response.status, 200);
    assert.equal(upstream.at(-1).options.headers['x-app-id'], 'fnos-app-shutdown');
    response = await post({ category: 'problem', title: 'test', description: 'test', attachmentIds: [] });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(upstream.at(-1).options.body).environment.app.version, environment.app.version);
    process.env.VITE_DEV_SERVER_URL = 'http://127.0.0.1:3334';
    response = await post({ title: 'dev proxy origin' }, { Origin: process.env.VITE_DEV_SERVER_URL });
    assert.equal(response.status, 200);
    response = await post({ title: 'foreign proxy origin' }, { Origin: 'http://127.0.0.1:3335' });
    assert.equal(response.status, 403);
    const upload = new FormData(); upload.set('file', new Blob(['test'], {type: 'image/png'}), 'screenshot.png');
    response = await nativeFetch(base + 'upload', {method:'POST',headers:{Origin:origin,'Idempotency-Key':'upload-retry-key'},body:upload});
    assert.equal(response.status, 200);
    assert.equal(upstream.at(-1).options.body.get('file').name, 'attachment.png');
    response = await nativeFetch(base + 'attachments/1'); assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png'); assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    response = await nativeFetch(base + 'tickets?number=B0021'); assert.equal(response.status, 200);
    assert.ok(upstream.at(-1).url.endsWith('/feedbacks?number=B0021'));
    const before = upstream.length;
    response = await post({ title: 'test' }, { Origin: 'https://other.example' }); assert.equal(response.status, 403);
    response = await post({ environment: { secret: true } }); assert.equal(response.status, 400);
    response = await post({ description: 'a'.repeat(70000) }); assert.equal(response.status, 413);
    response = await nativeFetch(base + 'tickets?x-client-id=spoof'); assert.equal(response.status, 400);
    response = await nativeFetch(base + 'tickets?page=0'); assert.equal(response.status, 400);
    response = await nativeFetch(base + 'arbitrary-upstream-path'); assert.equal(response.status, 404);
    assert.equal(upstream.length, before);
    response = await nativeFetch(base + 'tickets?q=missing-app'); assert.equal(response.status, 404);
    assert.match((await response.json()).error.message, /尚未登记/);
    process.env.NODE_ENV = 'production';
    response = await nativeFetch(base + 'tickets'); assert.equal(response.status, 401);
    process.env.FNOS_SOCKET_PATH = '/test-only-socket';
    response = await nativeFetch(base + 'tickets'); assert.equal(response.status, 401);
    response = await nativeFetch(base + 'tickets', {headers:{'x-trim-userid':'1'}}); assert.equal(response.status, 200);
    // Node fetch replaces Host with the TCP target; use HTTP to simulate a gateway virtual host.
    const gatewayStatus = await new Promise((resolve, reject) => {
      const request = httpRequest(base + 'tickets', { method: 'POST', headers: { Origin: 'https://nas.example', Host: 'nas.example', 'x-trim-userid': '1', 'Content-Type': 'application/json', 'Idempotency-Key': 'gateway-origin-key' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      request.on('error', reject); request.end(JSON.stringify({ title: 'gateway origin' }));
    });
    assert.equal(gatewayStatus, 200);
    response = await post({ title: 'production rejects dev origin' }, { Origin: process.env.VITE_DEV_SERVER_URL, 'x-trim-userid': '1' }); assert.equal(response.status, 403);
    delete process.env.FNOS_SOCKET_PATH;
    delete process.env.VITE_DEV_SERVER_URL;
    assert.equal(upstream.filter(call => String(call.url).endsWith(startupPath)).length, 1);
  } finally {
    globalThis.fetch = nativeFetch; await new Promise(resolve => server.close(resolve));
    if (originalSocketPath === undefined) delete process.env.FNOS_SOCKET_PATH;
    else process.env.FNOS_SOCKET_PATH = originalSocketPath;
    await rm(dir, { recursive: true, force: true });
  }
});
