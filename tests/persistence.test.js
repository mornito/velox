'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');

const root = path.resolve(__dirname, '..');
const password = 'persistent-test-password-2026';
const secret = 'persist-test-secret-'.padEnd(64, 'x');
let tmp, dataDir, backupDir, markerFile, port;
let child;
function encrypt(value, secretValue) {
  const key = crypto.createHash('sha256').update(secretValue).digest();
  const iv = crypto.randomBytes(12); const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
}
async function freePort() {
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const value = server.address().port; await new Promise(resolve => server.close(resolve)); return value;
}
function start(secretValue = secret) {
  child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir,
    BACKUP_DIR: backupDir, STORAGE_ID_FILE: markerFile,
    ADMIN_PASSWORD: password, GATEWAY_SECRET: secretValue, NODE_ENV: 'production'
  }});
  return child;
}
async function waitReady(proc, expected = true) {
  const base = `http://127.0.0.1:${port}`; let logs = '';
  proc.stdout.on('data', x => { logs += x.toString(); }); proc.stderr.on('data', x => { logs += x.toString(); });
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    if (proc.exitCode !== null) { if (expected) throw new Error(`Velox exited: ${logs}`); return logs; }
    try { const response = await fetch(base + '/health'); if (response.ok) { if (!expected) throw new Error('Velox unexpectedly started'); return logs; } } catch (e) { if (e.message === 'Velox unexpectedly started') throw e; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  if (expected) throw new Error(`Velox did not start: ${logs}`);
  proc.kill('SIGTERM'); return logs;
}
async function stop() {
  if (child && child.exitCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
}

test.before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'velox-persist-'));
  dataDir = path.join(tmp, 'state', 'data'); backupDir = path.join(tmp, 'state', 'backups');
  markerFile = path.join(tmp, 'etc', 'velox', 'storage.id');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(backupDir, { recursive: true }); fs.mkdirSync(path.dirname(markerFile), { recursive: true });
  const db = { providers: [{ id: 'persisted-provider', name: 'Persisted', apiKeyEnc: encrypt('sk-test-persisted-key', secret), models: ['test-model'] }], clients: [], combos: [], settings: { appName: 'Velox' } };
  fs.writeFileSync(path.join(dataDir, 'gateway.json'), JSON.stringify(db), { mode: 0o600 });
  port = await freePort();
});

test.after(async () => { await stop(); if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); });

test('persists encrypted credentials across process restart and rejects a changed encryption secret', async () => {
  const originalEnc = JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway.json'), 'utf8')).providers[0].apiKeyEnc;
  try {
    start(); await waitReady(child);
    assert.ok(fs.existsSync(path.join(dataDir, 'storage-meta.json')));
    assert.ok(fs.existsSync(markerFile));
    const base = `http://127.0.0.1:${port}`;
    const login = await fetch(base + '/api/admin/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ password }) });
    assert.equal(login.status, 200);
    const setCookies = login.headers.getSetCookie ? login.headers.getSetCookie() : [login.headers.get('set-cookie') || ''];
    const cookies = setCookies.map(value => value.split(';')[0]).filter(Boolean);
    const storage = await fetch(base + '/api/admin/storage', { headers: { cookie: cookies.join('; ') } });
    assert.equal(storage.status, 200);
    assert.equal((await storage.json()).configPresent, true);
    await stop();
    start('a-different-secret-that-must-not-be-used-for-this-installation');
    const logs = await waitReady(child, false);
    assert.match(logs, /GATEWAY_SECRET does not match/);
    await stop();
    start(); await waitReady(child);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway.json'), 'utf8'));
    assert.equal(saved.providers[0].apiKeyEnc, originalEnc);
  } finally { await stop(); }
});

test('restores a corrupt configuration from the newest valid backup', async () => {
  const current = fs.readFileSync(path.join(dataDir, 'gateway.json'));
  fs.writeFileSync(path.join(backupDir, `gateway-${new Date().toISOString().replace(/[:.]/g, '-')}-test.json`), current, { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'gateway.json'), '{broken json');
  try {
    start(); await waitReady(child);
    const recovered = JSON.parse(fs.readFileSync(path.join(dataDir, 'gateway.json'), 'utf8'));
    assert.equal(recovered.providers[0].id, 'persisted-provider');
  } finally { await stop(); }
});

test('refuses to initialize an empty data directory when the external storage marker remains', async () => {
  fs.unlinkSync(path.join(dataDir, 'gateway.json'));
  fs.rmSync(path.join(dataDir, 'storage-meta.json'), { force: true });
  fs.rmSync(backupDir, { recursive: true, force: true }); fs.mkdirSync(backupDir, { recursive: true });
  start();
  const logs = await waitReady(child, false);
  assert.match(logs, /data volume may have been detached, replaced or erased|Expected gateway database is missing/);
});

test('completes first systemd initialization from the installer PENDING marker', async () => {
  const oldData = dataDir, oldBackup = backupDir, oldMarker = markerFile;
  dataDir = path.join(tmp, 'fresh-state', 'data'); backupDir = path.join(tmp, 'fresh-state', 'backups');
  markerFile = path.join(tmp, 'fresh-etc', 'velox', 'storage.id');
  fs.mkdirSync(dataDir, { recursive: true }); fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(path.dirname(markerFile), { recursive: true }); fs.writeFileSync(markerFile, 'PENDING\n', { mode: 0o600 });
  try {
    start(); await waitReady(child);
    assert.ok(fs.existsSync(path.join(dataDir, 'gateway.json')));
    assert.ok(fs.existsSync(path.join(dataDir, 'storage-meta.json')));
    assert.notEqual(fs.readFileSync(markerFile, 'utf8').trim(), 'PENDING');
  } finally {
    await stop(); dataDir = oldData; backupDir = oldBackup; markerFile = oldMarker;
  }
});
