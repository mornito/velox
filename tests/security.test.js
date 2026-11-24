'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let child, base, port, dataDir;
const password = 'test-password-strong-2026';
const origin = () => base;
function cookieParts(response) { const values = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || '']; return values.map(x => x.split(';')[0]).filter(Boolean); }
async function freePort() {
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port; await new Promise(r => s.close(r)); return p;
}
async function request(route, options = {}) {
  return fetch(base + route, { ...options, headers: { ...(options.headers || {}) } });
}

test.before(async () => {
  port = await freePort(); base = `http://127.0.0.1:${port}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'velox-phase1-'));
  child = spawn(process.execPath, ['server.js'], { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir,
    ADMIN_PASSWORD: password, GATEWAY_SECRET: 'a'.repeat(64), NODE_ENV: 'production',
    TRUST_PROXY: 'true', MAX_INFLIGHT_REQUESTS: '4', MAX_PROVIDER_INFLIGHT: '2'
  }});
  let logs = '';
  child.stdout.on('data', x => { logs += x.toString(); });
  child.stderr.on('data', x => { logs += x.toString(); });
  const until = Date.now() + 7000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`Velox exited during startup: ${logs}`);
    try { const r = await fetch(base + '/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Velox did not start: ${logs}`);
});

test.after(async () => {
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

test('health endpoint and baseline security headers', async () => {
  const r = await request('/health');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
});

test('rejects cross-origin admin login', async () => {
  const r = await request('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://attacker.invalid' }, body: JSON.stringify({ password }) });
  assert.equal(r.status, 403);
});

test('throttles repeated failed admin logins by trusted client IP', async () => {
  for (let i = 0; i < 5; i++) {
    const r = await request('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: origin(), 'x-forwarded-for': '198.51.100.10' }, body: JSON.stringify({ password: 'wrong-password' }) });
    assert.equal(r.status, 401);
  }
  const blocked = await request('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: origin(), 'x-forwarded-for': '198.51.100.10' }, body: JSON.stringify({ password }) });
  assert.equal(blocked.status, 429);
});

test('sets hardened admin session cookie and rejects cross-origin mutation', async () => {
  const r = await request('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: origin(), 'x-forwarded-for': '198.51.100.11' }, body: JSON.stringify({ password }) });
  assert.equal(r.status, 200);
  const setCookies = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || ''];
  const parts = cookieParts(r); const session = parts.find(x => x.startsWith('cg_session=')); const csrfToken = parts.find(x => x.startsWith('cg_csrf='))?.split('=')[1];
  assert.ok(session); assert.ok(csrfToken);
  assert.match(setCookies.find(x => x.startsWith('cg_session=')), /HttpOnly/);
  assert.match(setCookies.find(x => x.startsWith('cg_session=')), /SameSite=Strict/);
  assert.match(setCookies.find(x => x.startsWith('cg_session=')), /Secure/);
  assert.match(setCookies.find(x => x.startsWith('cg_csrf=')), /SameSite=Strict/);
  assert.doesNotMatch(setCookies.find(x => x.startsWith('cg_csrf=')), /HttpOnly/);
  const csrf = await request('/api/admin/providers', { method: 'POST', headers: { 'content-type': 'application/json', cookie: parts.join('; '), origin: 'https://attacker.invalid', 'x-csrf-token': csrfToken }, body: JSON.stringify({}) });
  assert.equal(csrf.status, 403);
  const missing = await request('/api/admin/providers', { method: 'POST', headers: { 'content-type': 'application/json', cookie: parts.join('; '), origin: origin() }, body: JSON.stringify({}) });
  assert.equal(missing.status, 403);
});

test('remember-device option issues a signed 30-day admin cookie', async () => {
  const r = await request('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: origin(), 'x-forwarded-for': '198.51.100.13' }, body: JSON.stringify({ password, remember: true }) });
  assert.equal(r.status, 200);
  const setCookies = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie') || ''];
  const sessionCookie = setCookies.find(x => x.startsWith('cg_session='));
  const csrfCookie = setCookies.find(x => x.startsWith('cg_csrf='));
  assert.match(sessionCookie, /Max-Age=2592000/);
  assert.match(csrfCookie, /Max-Age=2592000/);
  const parts = cookieParts(r); const csrfToken = parts.find(x => x.startsWith('cg_csrf=')).split('=')[1];
  const authorized = await request('/api/admin/providers', { headers: { cookie: parts.join('; ') } });
  assert.equal(authorized.status, 200);
  const deniedMutation = await request('/api/admin/providers', { method: 'POST', headers: { 'content-type': 'application/json', cookie: parts.join('; '), origin: origin() }, body: JSON.stringify({}) });
  assert.equal(deniedMutation.status, 403);
  assert.ok(csrfToken);
});

test('rejects private and loopback provider targets before saving', async () => {
  const r = await request('/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: origin(), 'x-forwarded-for': '198.51.100.12' }, body: JSON.stringify({ password }) });
  const parts = cookieParts(r); const token = parts.join('; '); const csrfToken = parts.find(x => x.startsWith('cg_csrf=')).split('=')[1];
  for (const baseUrl of ['http://127.0.0.1:11434', 'http://10.1.2.3:8080', 'http://169.254.169.254/latest/meta-data']) {
    const denied = await request('/api/admin/providers', { method: 'POST', headers: { 'content-type': 'application/json', cookie: token, origin: origin(), 'x-csrf-token': csrfToken }, body: JSON.stringify({ name: 'Unsafe', type: 'openai', baseUrl, apiKey: 'secret', models: ['test'] }) });
    assert.equal(denied.status, 400, `${baseUrl} should be rejected`);
  }
});
