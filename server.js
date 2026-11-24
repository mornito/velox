'use strict';
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const dns = require('node:dns').promises;
const net = require('node:net');

function loadEnv(file = process.env.VELOX_ENV_FILE || path.join(__dirname, '.env')) {
  try { for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) { const m = line.match(/^\s*([A-Za-z_][\w]*)\s*=\s*(.*)\s*$/); if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2'); } } catch {}
}
loadEnv();
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || path.join(DATA_DIR, 'backups'));
const STORAGE_ID_FILE = path.resolve(process.env.STORAGE_ID_FILE || path.join(DATA_DIR, 'instance.id'));
const envInt = (name, fallback, min, max) => { const n = Number(process.env[name]); return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : fallback; };
const BACKUP_RETENTION = envInt('BACKUP_RETENTION', 10, 2, 100);
const MAX_BODY = envInt('MAX_BODY_BYTES', 2 * 1024 * 1024, 1024, 64 * 1024 * 1024);
const MAX_UPSTREAM_RESPONSE = envInt('MAX_UPSTREAM_RESPONSE_BYTES', 16 * 1024 * 1024, 1024 * 1024, 256 * 1024 * 1024);
const MAX_STREAM_BYTES = envInt('MAX_STREAM_BYTES', 64 * 1024 * 1024, MAX_UPSTREAM_RESPONSE, 1024 * 1024 * 1024);
const MAX_SSE_EVENT_BYTES = envInt('MAX_SSE_EVENT_BYTES', 1024 * 1024, 16 * 1024, 16 * 1024 * 1024);
const MAX_INFLIGHT = envInt('MAX_INFLIGHT_REQUESTS', 48, 1, 1024);
const MAX_PROVIDER_INFLIGHT = envInt('MAX_PROVIDER_INFLIGHT', 12, 1, 256);
const MAX_SOCKET_CONNECTIONS = envInt('MAX_SOCKET_CONNECTIONS', 512, 32, 10000);
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MINUTE || 120);
const TIMEOUT = Number(process.env.REQUEST_TIMEOUT_MS || 120000);
const COMBO_CONNECT_TIMEOUT = Number(process.env.COMBO_CONNECT_TIMEOUT_MS || 12000);
const COMBO_FIRST_BYTE_TIMEOUT = Number(process.env.COMBO_FIRST_BYTE_TIMEOUT_MS || 15000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.GATEWAY_SECRET || '';
const PUBLIC = path.join(__dirname, 'public');
const TYPES = ['openai', 'anthropic', 'gemini', 'custom'];
if (ADMIN_PASSWORD.length < 12 || SECRET.length < 32) {
  console.error('FATAL: Set ADMIN_PASSWORD (12+ chars) and GATEWAY_SECRET (32+ chars) in .env'); process.exit(1);
}
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
try { fs.chmodSync(DATA_DIR, 0o700); fs.chmodSync(BACKUP_DIR, 0o700); } catch {}
const DB_FILE = path.join(DATA_DIR, 'gateway.json');
const USAGE_FILE = path.join(DATA_DIR, 'usage.json');
const STORAGE_META_FILE = path.join(DATA_DIR, 'storage-meta.json');
const now = () => new Date().toISOString();
const random = n => crypto.randomBytes(n).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const safeEqual = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const key = crypto.createHash('sha256').update(SECRET).digest();
const keyFingerprint = crypto.createHmac('sha256', key).update('velox-storage-key-check-v1').digest('hex');
function encrypt(value) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([c.update(String(value), 'utf8'), c.final()]); return [iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join('.'); }
function decrypt(value) { if (!value) return ''; const parts = String(value).split('.'); if (parts.length !== 3) throw new Error('Invalid encrypted credential format'); const [iv, tag, body] = parts; const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64')); d.setAuthTag(Buffer.from(tag, 'base64')); return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8'); }

/* ---------- durable local storage ---------- */
function fsyncDir(dir) { let fd; try { fd = fs.openSync(dir, 'r'); fs.fsyncSync(fd); } catch {} finally { if (fd !== undefined) fs.closeSync(fd); } }
function atomicWrite(file, contents, mode = 0o600, durable = true) {
  const dir = path.dirname(file); const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  let fd;
  try { fd = fs.openSync(tmp, 'wx', mode); fs.writeFileSync(fd, contents); if (durable) fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined; fs.renameSync(tmp, file); try { fs.chmodSync(file, mode); } catch {} if (durable) fsyncDir(dir); }
  catch (e) { if (fd !== undefined) try { fs.closeSync(fd); } catch {} try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function backupExisting(file, label) {
  if (!fs.existsSync(file)) return;
  fs.mkdirSync(BACKUP_DIR, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(BACKUP_DIR, `${label}-${stamp}-${process.pid}-${random(3)}.json`);
  fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL); try { fs.chmodSync(target, 0o600); } catch {}
  const files = fs.readdirSync(BACKUP_DIR).filter(x => x.startsWith(label + '-') && x.endsWith('.json')).sort().reverse();
  for (const old of files.slice(BACKUP_RETENTION)) try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch {}
  fsyncDir(BACKUP_DIR);
}
function validDB(value) { return value && typeof value === 'object' && Array.isArray(value.providers) && Array.isArray(value.clients); }
function validateStoredCredentials(value) { for (const provider of value.providers || []) if (provider?.apiKeyEnc) decrypt(provider.apiKeyEnc); }
function restoreLatestBackup() {
  let candidates = [];
  try { candidates = fs.readdirSync(BACKUP_DIR).filter(x => x.startsWith('gateway-') && x.endsWith('.json')).sort().reverse(); } catch {}
  for (const name of candidates) {
    const candidate = path.join(BACKUP_DIR, name);
    try { const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')); if (!validDB(parsed)) continue; validateStoredCredentials(parsed); atomicWrite(DB_FILE, JSON.stringify(parsed, null, 2), 0o600, true); console.warn(`Recovered Velox configuration from backup: ${name}`); return parsed; } catch (e) { console.error(`Skipping invalid Velox backup ${name}: ${e.message}`); }
  }
  return null;
}
function storageFatal(message) { console.error(`FATAL STORAGE ERROR: ${message}`); console.error('Velox stopped to protect encrypted credentials. Restore the original data directory and GATEWAY_SECRET; do not initialize an empty database over the existing installation.'); process.exit(1); }
try {
  fs.accessSync(DATA_DIR, fs.constants.R_OK | fs.constants.W_OK);
  const probe = path.join(DATA_DIR, `.write-test-${process.pid}`); fs.writeFileSync(probe, 'ok', { flag: 'wx', mode: 0o600 }); fs.unlinkSync(probe);
} catch (e) { storageFatal(`DATA_DIR is not writable (${DATA_DIR}): ${e.message}`); }
const hasExternalStorageMarker = fs.existsSync(STORAGE_ID_FILE);
const hasStorageMeta = fs.existsSync(STORAGE_META_FILE);
let storageMarkerValue = '';
if (hasExternalStorageMarker) { try { storageMarkerValue = fs.readFileSync(STORAGE_ID_FILE, 'utf8').trim(); } catch (e) { storageFatal(`Cannot read storage marker ${STORAGE_ID_FILE}: ${e.message}`); } }
if (hasExternalStorageMarker && !hasStorageMeta && !fs.existsSync(DB_FILE) && storageMarkerValue !== 'PENDING') storageFatal(`Storage marker exists at ${STORAGE_ID_FILE}, but both storage metadata and the gateway database are missing from ${DATA_DIR}. The data volume may have been detached, replaced or erased.`);
if (hasStorageMeta) {
  try { const meta = JSON.parse(fs.readFileSync(STORAGE_META_FILE, 'utf8')); if (meta.version !== 1 || !safeEqual(meta.keyFingerprint, keyFingerprint)) storageFatal('GATEWAY_SECRET does not match the secret used to encrypt this installation.'); }
  catch (e) { if (e.message?.startsWith('FATAL STORAGE ERROR')) throw e; storageFatal(`Cannot validate storage metadata: ${e.message}`); }
}
const defaultDB = () => ({ providers: [], clients: [], combos: [], settings: { appName: 'Velox' } });
let db;
if (fs.existsSync(DB_FILE)) {
  try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); if (!validDB(db)) throw new Error('Invalid database structure'); validateStoredCredentials(db); }
  catch (e) { console.error(`Cannot safely read gateway database: ${e.message}`); db = restoreLatestBackup(); if (!db) storageFatal('The gateway database is corrupt or its credentials cannot be decrypted, and no valid backup is available.'); }
} else {
  if ((hasExternalStorageMarker && storageMarkerValue !== 'PENDING') || hasStorageMeta) storageFatal(`Expected gateway database is missing from ${DATA_DIR}. Refusing to start with empty credentials.`);
  db = restoreLatestBackup() || defaultDB();
}
function save() {
  backupExisting(DB_FILE, 'gateway');
  atomicWrite(DB_FILE, JSON.stringify(db, null, 2), 0o600, true);
}
if (!Array.isArray(db.combos)) db.combos = [];
if (!fs.existsSync(DB_FILE)) atomicWrite(DB_FILE, JSON.stringify(db, null, 2), 0o600, true);
if (!fs.existsSync(STORAGE_META_FILE)) atomicWrite(STORAGE_META_FILE, JSON.stringify({ version: 1, keyFingerprint, createdAt: now() }, null, 2), 0o600, true);
if (!fs.existsSync(STORAGE_ID_FILE)) atomicWrite(STORAGE_ID_FILE, `${crypto.randomUUID()}\n`, 0o600, true);
else if (storageMarkerValue === 'PENDING') { const fd = fs.openSync(STORAGE_ID_FILE, 'w'); try { fs.writeFileSync(fd, `${crypto.randomUUID()}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }

/* Usage counters live in memory (Map => safe for arbitrary model names) and are flushed to disk every 5s, so requests never wait on disk. */
const usage = new Map();
let usageDirty = false;
// In-memory endpoint telemetry: deliberately no disk/database I/O on the request path.
const endpointStats = new Map();
const BREAKER_THRESHOLD = Math.max(1, Number(process.env.CIRCUIT_BREAKER_FAILURES || 3));
const BREAKER_COOLDOWN = Math.max(5000, Number(process.env.CIRCUIT_BREAKER_COOLDOWN_MS || 30000));
const roundRobinCursor = new Map();
const endpointKey = (pid, model) => `${pid}/${model}`;
function endpointState(pid, model) { const k = endpointKey(pid, model); let v = endpointStats.get(k); if (!v) { v = { requests: 0, successes: 0, failures: 0, latencyMs: 0, consecutiveFailures: 0, openUntil: 0, lastAt: null, lastError: '' }; endpointStats.set(k, v); } return v; }
function endpointHealth(pid, model) { const v = endpointState(pid, model); return { providerId: pid, model, requests: v.requests, successes: v.successes, failures: v.failures, successRate: v.requests ? Math.round(v.successes / v.requests * 100) : null, avgLatencyMs: v.requests ? Math.round(v.latencyMs) : null, status: v.openUntil > Date.now() ? 'circuit-open' : v.consecutiveFailures ? 'degraded' : v.requests ? 'healthy' : 'unknown', openUntil: v.openUntil || null, lastAt: v.lastAt, lastError: v.lastError }; }
function markEndpoint(pid, model, ok, elapsed, error = '') { const v = endpointState(pid, model); v.requests++; if (ok) { v.successes++; v.consecutiveFailures = 0; v.openUntil = 0; v.lastError = ''; v.latencyMs += (elapsed - v.latencyMs) / v.successes; } else { v.failures++; v.consecutiveFailures++; v.lastError = String(error).slice(0, 240); if (v.consecutiveFailures >= BREAKER_THRESHOLD) v.openUntil = Date.now() + BREAKER_COOLDOWN; } v.lastAt = now(); }
async function trackedCall(p, model, body, res, timeout) { const started = Date.now(); try { const result = await callUpstream(p, model, body, res, timeout); markEndpoint(p.id, model, true, Date.now() - started); return result; } catch (e) { if (!e.clientCancelled && !(e.status === 503 && /capacity/i.test(e.message))) markEndpoint(p.id, model, false, Date.now() - started, e.message); throw e; } }
const zeroC = () => ({ prompt: 0, completion: 0, total: 0, requests: 0, errors: 0, lastAt: null });
function cleanCounter(c) { const n = v => Math.max(0, Math.round(Number(v) || 0)); return { prompt: n(c?.prompt), completion: n(c?.completion), total: n(c?.total), requests: n(c?.requests), errors: n(c?.errors), lastAt: typeof c?.lastAt === 'string' ? c.lastAt.slice(0, 40) : null }; }
function loadUsageObj(o, target) { if (!o || typeof o !== 'object') return; for (const [pid, models] of Object.entries(o)) { if (!models || typeof models !== 'object') continue; const m = new Map(); for (const [name, c] of Object.entries(models).slice(0, 500)) m.set(String(name).slice(0, 200), cleanCounter(c)); target.set(String(pid).slice(0, 64), m); } }
try { loadUsageObj(JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')), usage); } catch {}
function usageObj() { const o = {}; for (const [pid, m] of usage) { o[pid] = {}; for (const [n, c] of m) o[pid][n] = c; } return o; }
function flushUsage() { if (!usageDirty) return; usageDirty = false; try { atomicWrite(USAGE_FILE, JSON.stringify(usageObj()), 0o600, false); } catch (e) { usageDirty = true; console.error('usage save failed:', e.message); } }
setInterval(flushUsage, 5000).unref();

function pinnedLookup(hostname, options, callback) {
  const entry = dnsSafetyCache.get(String(hostname).toLowerCase());
  if (!entry || !entry.safe || entry.until <= Date.now() || !entry.rows?.length) return callback(new Error('Provider DNS validation expired; retry request'));
  if (options && options.all) return callback(null, entry.rows);
  const row = entry.rows.find(x => options?.family ? x.family === options.family : x.family === 4) || entry.rows[0]; callback(null, row.address, row.family);
}
const outboundHttpAgent = new http.Agent({ keepAlive: true, maxSockets: MAX_INFLIGHT, maxFreeSockets: 16 });
const outboundHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: MAX_INFLIGHT, maxFreeSockets: 16 });
async function safeFetch(rawUrl, options = {}) {
  await assertSafeProviderUrl(rawUrl);
  const u = new URL(rawUrl); const transport = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...(options.headers || {}) }; if (options.body !== undefined && options.body !== null && !Object.keys(requestHeaders).some(k => k.toLowerCase() === 'content-length')) requestHeaders['content-length'] = Buffer.byteLength(String(options.body));
    const req = transport.request(u, { method: options.method || 'GET', headers: requestHeaders, agent: u.protocol === 'https:' ? outboundHttpsAgent : outboundHttpAgent, lookup: pinnedLookup, signal: options.signal }, response => {
      if (options.redirect === 'error' && response.statusCode >= 300 && response.statusCode < 400) { response.destroy(); reject(new Error('Provider redirects are not allowed')); return; }
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) { if (Array.isArray(value)) for (const v of value) headers.append(name, v); else if (value !== undefined) headers.set(name, String(value)); }
      const status = response.statusCode || 502; resolve(new Response(status === 204 || status === 304 ? null : Readable.toWeb(response), { status, statusText: response.statusMessage || '', headers }));
    });
    req.once('error', reject);
    if (options.body !== undefined && options.body !== null) req.write(options.body);
    req.end();
  });
}

const tok = v => Math.max(0, Math.round(Number(v) || 0));
const estimateTokens = s => Math.ceil(String(s).length / 4);
function record(pid, model, prompt, completion, ok = true) {
  let m = usage.get(pid); if (!m) { m = new Map(); usage.set(pid, m); }
  let name = String(model).slice(0, 200); if (!m.has(name) && m.size >= 500) name = '(other)';
  let c = m.get(name); if (!c) { c = zeroC(); m.set(name, c); }
  if (ok) { const p = tok(prompt), q = tok(completion); c.prompt += p; c.completion += q; c.total += p + q; c.requests++; } else c.errors++;
  c.lastAt = now(); usageDirty = true;
}
function renameUsage(a, b) { if (usage.has(a)) { usage.set(b, usage.get(a)); usage.delete(a); usageDirty = true; } }

/* ---------- static assets: loaded once, served from memory (gzip + ETag) ---------- */
const mime = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
const assets = new Map();
for (const f of fs.readdirSync(PUBLIC)) {
  const full = path.join(PUBLIC, f); if (!fs.statSync(full).isFile()) continue;
  const buf = fs.readFileSync(full);
  assets.set('/' + f, { buf, gz: zlib.gzipSync(buf, { level: 9 }), type: mime[path.extname(f)] || 'application/octet-stream', etag: '"' + crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20) + '"' });
}
if (assets.has('/index.html')) assets.set('/', assets.get('/index.html'));
function serveAsset(req, res, a) {
  const h = { 'content-type': a.type, 'cache-control': 'no-cache', etag: a.etag, 'x-content-type-options': 'nosniff', vary: 'accept-encoding' };
  if (a.type.startsWith('text/html')) h['content-security-policy'] = "default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self'; connect-src 'self'";
  if (req.headers['if-none-match'] === a.etag) { res.writeHead(304, h); return res.end(); }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''); const body = gz ? a.gz : a.buf;
  if (gz) h['content-encoding'] = 'gzip'; h['content-length'] = body.length;
  res.writeHead(200, h); res.end(req.method === 'HEAD' ? undefined : body);
}

/* ---------- http helpers ---------- */
const send = (res, status, data, headers = {}) => { const body = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)); res.writeHead(status, { 'content-type': typeof data === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers }); res.end(body); };
const json = (res, status, obj, headers) => send(res, status, obj, headers);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });
async function readBody(req, max = MAX_BODY) { const chunks = []; let size = 0; for await (const chunk of req) { size += chunk.length; if (size > max) throw bad('Request body too large', 413); chunks.push(chunk); } const raw = Buffer.concat(chunks).toString('utf8'); if (!raw) return {}; try { return JSON.parse(raw); } catch { throw bad('Invalid JSON body'); } }
async function readResponseText(response, max = MAX_UPSTREAM_RESPONSE) { if (!response.body) return ''; const reader = response.body.getReader(); const chunks = []; let size = 0; try { while (true) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; if (size > max) { await reader.cancel().catch(() => {}); throw bad('Upstream response too large', 502); } chunks.push(Buffer.from(value)); } } finally { try { reader.releaseLock(); } catch {} } return Buffer.concat(chunks, size).toString('utf8'); }
async function readResponseBuffer(response, max = 10 * 1024 * 1024) { if (!response.body) return Buffer.alloc(0); const reader=response.body.getReader(), chunks=[]; let size=0; try { while(true) { const {done,value}=await reader.read(); if(done) break; size+=value.byteLength; if(size>max){await reader.cancel().catch(()=>{});throw bad('Remote image exceeds 10 MB limit',413);} chunks.push(Buffer.from(value)); } } finally { try{reader.releaseLock();}catch{} } return Buffer.concat(chunks,size); }
const providerInflight = new Map(); let globalInflight = 0;
function acquireSlot(providerId) { const n = providerInflight.get(providerId) || 0; if (globalInflight >= MAX_INFLIGHT || n >= MAX_PROVIDER_INFLIGHT) throw bad('Gateway is at capacity; retry shortly', 503); globalInflight++; providerInflight.set(providerId, n + 1); let released = false; return () => { if (released) return; released = true; globalInflight = Math.max(0, globalInflight - 1); const left = (providerInflight.get(providerId) || 1) - 1; if (left) providerInflight.set(providerId, left); else providerInflight.delete(providerId); }; }
const cookieParse = s => Object.fromEntries((s || '').split(';').map(x => x.trim().split('=').map(decodeURIComponent)).filter(x => x.length === 2));
function sign(value) { return crypto.createHmac('sha256', SECRET).update(value).digest('base64url'); }
function setSession(res, remember = false) { const ttl = remember ? 30 * 24 * 60 * 60 : 8 * 60 * 60; const value = `${Date.now()}.${random(16)}.${ttl}`; const token = `${value}.${sign(value)}`; const csrf = sign(`csrf:${value}`); const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''; res.setHeader('set-cookie', [`cg_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${ttl}${secure}`, `cg_csrf=${csrf}; SameSite=Strict; Path=/; Max-Age=${ttl}${secure}`]); }
function isAdmin(req) { let token; try { token = cookieParse(req.headers.cookie).cg_session; } catch { return false; } if (!token) return false; const parts = token.split('.'); if (parts.length !== 4) return false; const value = parts.slice(0, 3).join('.'); const issued = Number(parts[0]), ttl = Number(parts[2]); const age = Date.now() - issued; return Number.isFinite(age) && Number.isInteger(ttl) && (ttl === 8 * 60 * 60 || ttl === 30 * 24 * 60 * 60) && age >= 0 && age < ttl * 1000 && safeEqual(parts[3], sign(value)); }
function adminOnly(req, res) { if (!isAdmin(req)) { json(res, 401, { error: { message: 'Admin login required' } }); return false; } return true; }
const loginAttempts = new Map();
function clientAddress(req) { if (process.env.TRUST_PROXY === 'true') { const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim(); if (net.isIP(forwarded)) return forwarded; } return String(req.socket.remoteAddress || 'unknown').slice(0, 80); }
function loginAllowed(req) { const ip = clientAddress(req); const t = Date.now(); let v = loginAttempts.get(ip); if (!v || t - v.start >= 15 * 60 * 1000) { v = { start: t, count: 0, blockedUntil: 0 }; loginAttempts.set(ip, v); } if (v.blockedUntil > t) return false; return true; }
function noteLoginFailure(req) { const ip = clientAddress(req); const t = Date.now(); let v = loginAttempts.get(ip); if (!v || t - v.start >= 15 * 60 * 1000) v = { start: t, count: 0, blockedUntil: 0 }; v.count++; if (v.count >= 5) v.blockedUntil = t + Math.min(30 * 60 * 1000, 60 * 1000 * (2 ** Math.min(4, v.count - 5))); loginAttempts.set(ip, v); if (loginAttempts.size > 10000) { for (const [k, x] of loginAttempts) if (t - x.start > 15 * 60 * 1000 || x.blockedUntil < t) loginAttempts.delete(k); if (loginAttempts.size > 10000) loginAttempts.clear(); } }
function clearLoginFailures(req) { loginAttempts.delete(clientAddress(req)); }
function checkAdminOrigin(req) { const origin = req.headers.origin; if (!origin) return true; try { return new URL(origin).host === req.headers.host; } catch { return false; } }
function checkCsrf(req) { let cookies; try { cookies = cookieParse(req.headers.cookie); } catch { return false; } const parts = String(cookies.cg_session || '').split('.'); if (parts.length !== 4) return false; const value = parts.slice(0, 3).join('.'); const expected = sign(`csrf:${value}`); const cookie = cookies.cg_csrf || ''; const header = String(req.headers['x-csrf-token'] || ''); return safeEqual(cookie, expected) && safeEqual(header, expected); }
function clientAuth(req) { const h = req.headers.authorization || ''; const token = h.startsWith('Bearer ') ? h.slice(7) : ''; if (!token) return null; const hash = sha(token); return db.clients.find(c => c.enabled && safeEqual(c.hash, hash)) || null; }
const rate = new Map();
function rateOK(id) { const t = Date.now(), entry = rate.get(id); if (!entry || t - entry.start >= 60000) { rate.set(id, { start: t, count: 1 }); return true; } entry.count++; return entry.count <= RATE_LIMIT; }

/* ---------- providers ---------- */
const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
const metaOf = (p, m) => (hasOwn(p.modelMeta, m) ? p.modelMeta[m] : {});
const badKey = k => k === '__proto__' || k === 'constructor' || k === 'prototype';
const idOk = s => /^[a-z0-9][a-z0-9_-]{0,31}$/.test(s);
const uniqueId = list => { let id; do { id = random(5); } while (list.some(x => x.id === id)); return id; };
const cleanModels = x => (Array.isArray(x) ? [...new Set(x.map(m => String(m).trim()).filter(Boolean))].slice(0, 300) : []);
function cleanMeta(meta, models) {
  const out = {}; if (!meta || typeof meta !== 'object') return out; const allow = new Set(models || []);
  for (const [k, v] of Object.entries(meta)) {
    if (badKey(k) || !allow.has(k) || !v || typeof v !== 'object') continue;
    const e = {}; const name = String(v.name || '').trim().slice(0, 80); if (name) e.name = name;
    const b = Math.round(Number(v.budget)); if (Number.isFinite(b) && b > 0) e.budget = Math.min(b, 1e15);
    if (v.free === true) e.free = true;
    const context = Math.round(Number(v.context)); if (Number.isFinite(context) && context > 0) e.context = Math.min(context, 10_000_000);
    if (Array.isArray(v.capabilities)) e.capabilities = [...new Set(v.capabilities.map(x => String(x).toLowerCase()).filter(x => ['tools','vision','json','reasoning','embeddings','long-context'].includes(x)))].slice(0, 6);
    if (Object.keys(e).length) out[k] = e;
  }
  return out;
}
function cleanProvider(p) { return { id: p.id, name: p.name, type: p.type, baseUrl: p.baseUrl, models: p.models || [], modelMeta: p.modelMeta || {}, enabled: !!p.enabled, enforceBudget: !!p.enforceBudget, createdAt: p.createdAt, hasKey: !!p.apiKeyEnc, chatPath: p.chatPath || '', authHeader: p.authHeader || '', authPrefix: p.authPrefix ?? 'Bearer ', responseFormat: p.responseFormat || 'openai' }; }
function validUrl(s) { try { const u = new URL(s); return ['https:', 'http:'].includes(u.protocol) && !!u.hostname && !u.username && !u.password && !u.hash; } catch { return false; } }
function validBaseUrl(s) { try { return validUrl(s) && !new URL(s).search; } catch { return false; } }
function isPublicIPv4(ip) { const a = ip.split('.').map(Number); if (a.length !== 4 || a.some(x => !Number.isInteger(x) || x < 0 || x > 255)) return false; const [x,y] = a; return !(x === 0 || x === 10 || x === 127 || x >= 224 || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && (y === 0 || y === 168)) || (x === 192 && y === 88 && a[2] === 99) || (x === 198 && (y === 18 || y === 19 || (y === 51 && a[2] === 100))) || (x === 203 && y === 0)); }
function isPublicIP(ip) { if (net.isIPv4(ip)) return isPublicIPv4(ip); if (!net.isIPv6(ip)) return false; const v = ip.toLowerCase().split('%')[0]; if (v.startsWith('::ffff:')) { const tail = v.slice(7); return net.isIPv4(tail) ? isPublicIPv4(tail) : false; } return /^[23][0-9a-f]{3}:/.test(v) && !v.startsWith('2001:0') && !v.startsWith('2001:db8:') && !v.startsWith('2002:') && !v.startsWith('3fff:'); }
const dnsSafetyCache = new Map();
async function assertSafeProviderUrl(raw) { if (!validUrl(raw)) throw bad('Provider URL must be a valid HTTP(S) URL without credentials or fragments'); const u = new URL(raw); const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase(); const allowPrivate = process.env.ALLOW_PRIVATE_PROVIDER_URLS === 'true'; if (net.isIP(host)) { if (!allowPrivate && !isPublicIP(host)) throw bad('Provider URL resolves to a private or reserved address'); return; } const cached = dnsSafetyCache.get(host); if (cached && cached.until > Date.now()) { if (!cached.safe) throw bad('Provider hostname resolves to a private or reserved address'); return; } let rows; try { rows = await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error('DNS lookup timeout')), 3000); dns.lookup(host, { all: true, verbatim: true }).then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); }); }); } catch { throw bad('Provider hostname could not be resolved safely'); } const safe = rows.length > 0 && (allowPrivate || rows.every(x => isPublicIP(x.address))); if (dnsSafetyCache.size > 512) dnsSafetyCache.clear(); dnsSafetyCache.set(host, { safe, rows, until: Date.now() + 60_000 }); if (!safe) throw bad('Provider hostname resolves to a private or reserved address'); }
function normalizeBase(s) { return String(s || '').trim().replace(/\/+$/, ''); }
function cleanHeaders(h) { const out = {}; if (h && typeof h === 'object' && !Array.isArray(h)) for (const [k, v] of Object.entries(h)) if (/^[A-Za-z0-9-]{1,64}$/.test(k) && typeof v === 'string') out[k] = v.slice(0, 1000); return out; }
function cleanCombo(c, providers = db.providers) {
  const id = String(c?.id || '').trim().toLowerCase();
  if (!idOk(id)) throw bad('Combo ID must be 1-32 characters: a-z, 0-9, _ or -');
  const targets = Array.isArray(c.targets) ? c.targets.slice(0, 20).map(t => ({ providerId: String(t?.providerId || ''), model: String(t?.model || '') })) : [];
  if (targets.length < 2) throw bad('A combo needs at least two model endpoints');
  const seen = new Set();
  for (const t of targets) {
    const p = providers.find(x => x.id === t.providerId && x.enabled && x.apiKeyEnc);
    if (!p || !(p.models || []).includes(t.model)) throw bad(`Invalid or unavailable target: ${t.providerId}/${t.model}`);
    const key = `${t.providerId}/${t.model}`; if (seen.has(key)) throw bad(`Duplicate target: ${key}`); seen.add(key);
  }
  const strategy = ['priority','round-robin','fastest','reliable'].includes(c.strategy) ? c.strategy : 'priority';
  return { id, name: String(c.name || id).trim().slice(0, 80) || id, enabled: c.enabled !== false, strategy, targets };
}
function publicCombo(c) { return { id: c.id, name: c.name, enabled: !!c.enabled, strategy: c.strategy || 'priority', targets: c.targets || [] }; }
function resolveCombo(model) {
  const id = String(model).slice('combo/'.length);
  const c = db.combos.find(x => x.id === id && x.enabled);
  if (!c) throw bad(`Unknown or disabled combo '${id}'`);
  return c;
}
function resolveProvider(model) {
  const [providerId, ...rest] = String(model || '').split('/');
  let p = db.providers.find(x => x.enabled && x.id === providerId);
  let actual = rest.join('/');
  if (!p) { const matches = db.providers.filter(x => x.enabled && (x.models || []).includes(model)); if (matches.length === 1) { p = matches[0]; actual = model; } }
  if (!p) throw bad(`Unknown or disabled model '${model}'. Use provider-id/model-name.`);
  if (!actual) actual = (p.models || [])[0];
  if (!actual) throw bad('No upstream model configured for this provider');
  return { p, model: actual };
}
const joinUrl = (base, p) => { base = normalizeBase(base); if (/\/(v\d+(beta)?|openai)$/.test(base)) p = p.replace(/^\/v\d+(beta)?(?=\/)/, ''); return base + p; };
function endpoint(p, kind) {
  if (p.type === 'anthropic') return joinUrl(p.baseUrl, '/v1/messages');
  if (p.type === 'gemini') return joinUrl(p.baseUrl, `/v1beta/models/${encodeURIComponent(kind.model)}:${kind.stream ? 'streamGenerateContent' : 'generateContent'}`) + `?key=${encodeURIComponent(kind.apiKey)}${kind.stream ? '&alt=sse' : ''}`;
  return joinUrl(p.baseUrl, p.chatPath || '/v1/chat/completions');
}
function parseToolArgs(value) { if (value && typeof value === 'object') return value; try { const parsed = JSON.parse(String(value || '{}')); return parsed && typeof parsed === 'object' ? parsed : {}; } catch { return {}; } }
function dataImage(url) { const m = String(url || '').match(/^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i); return m ? { mimeType: m[1], data: m[2] } : null; }
function anthropicContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.map(part => {
    if (part?.type === 'text') return { type: 'text', text: String(part.text || '') };
    if (part?.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const image = dataImage(url);
      if (image) return { type: 'image', source: { type: 'base64', media_type: image.mimeType, data: image.data } };
      if (/^https:\/\//i.test(String(url || ''))) return { type: 'image', source: { type: 'url', url } };
      throw bad('Anthropic vision requires an HTTPS image URL or base64 image data URL');
    }
    return part;
  });
}
function toAnthropic(body, model, stream) {
  const msgs = []; let system = '';
  const toolNames = new Map();
  for (const m of (body.messages || [])) for (const call of (m.tool_calls || [])) if (call.id && call.function?.name) toolNames.set(call.id, call.function.name);
  for (const m of (body.messages || [])) {
    if (m.role === 'system' || m.role === 'developer') { const text = typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter(x => x.type === 'text').map(x => x.text).join('\n') : String(m.content || '')); system += (system ? '\n' : '') + text; continue; }
    if (m.role === 'tool' || m.role === 'function') { msgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: String(m.tool_call_id || m.id || ''), content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '') }] }); continue; }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const content = []; if (m.content) content.push({ type: 'text', text: String(m.content) });
      for (const call of m.tool_calls) content.push({ type: 'tool_use', id: String(call.id || `toolu_${random(6)}`), name: String(call.function?.name || 'unknown'), input: parseToolArgs(call.function?.arguments) });
      msgs.push({ role: 'assistant', content }); continue;
    }
    msgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: anthropicContent(m.content) });
  }
  const out = { model, max_tokens: body.max_tokens || body.max_completion_tokens || 1024, messages: msgs, stream };
  if (system) out.system = system;
  for (const [src, dst] of [['temperature','temperature'],['top_p','top_p'],['stop','stop_sequences']]) if (body[src] !== undefined) out[dst] = body[src];
  if (Array.isArray(body.tools)) out.tools = body.tools.filter(t => t?.type === 'function' && t.function?.name).map(t => ({ name: t.function.name, description: t.function.description || '', input_schema: t.function.parameters || { type: 'object', properties: {} } }));
  if (body.tool_choice) {
    if (body.tool_choice === 'auto') out.tool_choice = { type: 'auto' };
    else if (body.tool_choice === 'required') out.tool_choice = { type: 'any' };
    else if (body.tool_choice === 'none') out.tool_choice = { type: 'none' };
    else if (body.tool_choice?.function?.name) out.tool_choice = { type: 'tool', name: body.tool_choice.function.name };
  }
  if (body.parallel_tool_calls !== undefined) out.disable_parallel_tool_use = !body.parallel_tool_calls;
  return out;
}
async function geminiParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) return content == null ? [{ text: '' }] : [{ text: String(content) }];
  const parts = [];
  for (const part of content) {
    if (part?.type === 'text') { parts.push({ text: String(part.text || '') }); continue; }
    if (part?.type === 'image_url') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const image = dataImage(url);
      if (image) { parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } }); continue; }
      if (/^gs:\/\//i.test(String(url || ''))) { parts.push({ fileData: { mimeType: 'image/jpeg', fileUri: url } }); continue; }
      if (!/^https:\/\//i.test(String(url || ''))) throw bad('Gemini vision requires an HTTPS image URL, gs:// URI or base64 image data URL');
      const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await safeFetch(url, { method: 'GET', signal: controller.signal, redirect: 'error' });
        if (!response.ok) { await response.body?.cancel().catch(() => {}); throw bad(`Could not fetch remote image (HTTP ${response.status})`, 400); }
        const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (!mime.startsWith('image/')) { await response.body?.cancel().catch(() => {}); throw bad('Remote vision URL did not return an image content type', 400); }
        if (Number(response.headers.get('content-length')) > 10 * 1024 * 1024) { await response.body?.cancel().catch(() => {}); throw bad('Remote image exceeds 10 MB limit', 413); }
        const bytes = await readResponseBuffer(response, 10 * 1024 * 1024);
        parts.push({ inlineData: { mimeType: mime, data: bytes.toString('base64') } });
      } finally { clearTimeout(timer); }
      continue;
    }
    parts.push(part);
  }
  return parts;
}
function geminiSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'OBJECT', properties: {} };
  const out = { ...schema };
  if (typeof out.type === 'string') out.type = out.type.toUpperCase();
  if (out.properties && typeof out.properties === 'object') { const props = {}; for (const [k,v] of Object.entries(out.properties)) props[k] = geminiSchema(v); out.properties = props; }
  if (out.items) out.items = geminiSchema(out.items);
  return out;
}
async function toGemini(body) {
  const systemParts = []; const contents = []; const toolNames = new Map();
  for (const m of (body.messages || [])) for (const call of (m.tool_calls || [])) if (call.id && call.function?.name) toolNames.set(call.id, call.function.name);
  for (const m of (body.messages || [])) {
    if (m.role === 'system' || m.role === 'developer') { systemParts.push(...await geminiParts(m.content)); continue; }
    if (m.role === 'tool' || m.role === 'function') {
      const name = m.name || toolNames.get(m.tool_call_id) || 'tool';
      let response = m.content; try { response = JSON.parse(String(m.content)); } catch {}
      contents.push({ role: 'user', parts: [{ functionResponse: { name, response: { result: response } } }] }); continue;
    }
    const parts = await geminiParts(m.content);
    if (m.role === 'assistant' && Array.isArray(m.tool_calls)) for (const call of m.tool_calls) parts.push({ functionCall: { name: call.function?.name || 'unknown', args: parseToolArgs(call.function?.arguments) } });
    contents.push({ role: m.role === 'assistant' ? 'model' : 'user', parts });
  }
  const generationConfig = {};
  for (const [a, b] of [['temperature','temperature'],['top_p','topP'],['max_tokens','maxOutputTokens'],['stop','stopSequences']]) if (body[a] !== undefined) generationConfig[b] = body[a];
  const declarations = (body.tools || []).filter(t => t?.type === 'function' && t.function?.name).map(t => ({ name: t.function.name, description: t.function.description || '', parameters: geminiSchema(t.function.parameters || { type: 'object', properties: {} }) }));
  const tools = declarations.length ? [{ functionDeclarations: declarations }] : [];
  let toolConfig;
  if (body.tool_choice === 'none') toolConfig = { functionCallingConfig: { mode: 'NONE' } };
  else if (body.tool_choice === 'required') toolConfig = { functionCallingConfig: { mode: 'ANY' } };
  else if (body.tool_choice?.function?.name) toolConfig = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [body.tool_choice.function.name] } };
  else if (body.tool_choice === 'auto') toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
  return { contents, ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}), ...(Object.keys(generationConfig).length ? { generationConfig } : {}), ...(tools.length ? { tools } : {}), ...(toolConfig ? { toolConfig } : {}) };
}
function mapAnthropicFinish(reason) { return ({ end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', tool_use: 'tool_calls' })[reason] || reason || 'stop'; }
function mapGeminiFinish(reason) { return ({ STOP: 'stop', MAX_TOKENS: 'length', SAFETY: 'content_filter', RECITATION: 'content_filter' })[reason] || reason || 'stop'; }
function openAIFromAnthropic(data, model) {
  const content = []; const toolCalls = [];
  for (const block of (data.content || [])) { if (block.type === 'text') content.push(block.text || ''); else if (block.type === 'tool_use') toolCalls.push({ id: block.id || `call_${random(6)}`, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input || {}) } }); }
  const message = { role: 'assistant', content: content.join('') || null }; if (toolCalls.length) message.tool_calls = toolCalls;
  const input = data.usage?.input_tokens || 0, output = data.usage?.output_tokens || 0;
  return { id: data.id || 'chatcmpl-' + random(8), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: mapAnthropicFinish(data.stop_reason) }], usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output } };
}
function openAIFromGemini(data, model) {
  const c = data.candidates?.[0] || {}; const parts = c.content?.parts || []; const text = parts.map(p => p.text || '').join('');
  const toolCalls = parts.filter(p => p.functionCall).map((p, i) => ({ id: p.functionCall.id || `call_${random(6)}_${i}`, type: 'function', function: { name: p.functionCall.name, arguments: JSON.stringify(p.functionCall.args || {}) } }));
  const message = { role: 'assistant', content: text || null }; if (toolCalls.length) message.tool_calls = toolCalls;
  const u = data.usageMetadata || {};
  return { id: 'chatcmpl-' + random(8), object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: mapGeminiFinish(c.finishReason) }], usage: { prompt_tokens: u.promptTokenCount || 0, completion_tokens: u.candidatesTokenCount || 0, total_tokens: u.totalTokenCount || 0 } };
}
function sse(res, obj) { res.write(`data: ${JSON.stringify(obj)}\n\n`); }
function chatChunk(model, content, finish = null, id = 'chatcmpl-' + random(8)) { return { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: content === null ? {} : { content }, finish_reason: finish }] }; }
function authHeaders(p, apiKey) {
  const h = {};
  if (p.type === 'anthropic') { h['x-api-key'] = apiKey; h['anthropic-version'] = p.anthropicVersion || '2023-06-01'; }
  else if (p.type === 'gemini') { /* key goes in the URL */ }
  else if (p.type === 'custom' && p.authHeader) { h[p.authHeader] = p.authPrefix === undefined ? apiKey : (p.authPrefix + apiKey); }
  else h.authorization = `Bearer ${apiKey}`;
  if (p.extraHeaders) Object.assign(h, p.extraHeaders);
  return h;
}
async function prepare(p, model, body, stream, apiKey) {
  const headers = { 'content-type': 'application/json', ...authHeaders(p, apiKey) };
  if (p.type === 'anthropic') return { url: endpoint(p, { model }), headers, payload: toAnthropic(body, model, stream) };
  if (p.type === 'gemini') return { url: endpoint(p, { model, stream, apiKey }), headers, payload: await toGemini(body) };
  return { url: endpoint(p, { model }), headers, payload: { ...body, model, stream } };
}
const redact = (s, k) => (k ? String(s).split(k).join('***') : String(s));
async function timedFetch(url, opts, ms) {
  const c = new AbortController(); const t = setTimeout(() => c.abort(), ms); const started = Date.now();
  try { const r = await safeFetch(url, { ...opts, signal: c.signal, redirect: 'error' }); const text = await readResponseText(r); return { r, text, ms: Date.now() - started }; }
  catch (e) { throw Object.assign(new Error(e.name === 'AbortError' ? 'Timeout after ' + ms + ' ms' : (e.cause?.code || e.message)), { ms: Date.now() - started }); }
  finally { clearTimeout(t); }
}
function normalizeModels(p, data) {
  let out = [];
  if (p.type === 'gemini') out = (data.models || []).filter(m => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent')).map(m => ({ id: String(m.name || '').replace(/^models\//, ''), name: m.displayName, context: m.inputTokenLimit }));
  else { const arr = Array.isArray(data) ? data : (data.data || data.models || []); out = arr.map(m => (typeof m === 'string' ? { id: m } : { id: m.id || m.name || m.model, name: m.display_name || m.name, context: m.context_length || m.context_window || m.max_context_length, pricing: m.pricing })); }
  let pricingKnown = false;
  const models = out.filter(m => m.id).slice(0, 3000).map(m => {
    let free = false; const pr = m.pricing;
    if (/:free$/i.test(m.id)) { free = true; pricingKnown = true; }
    if (pr && typeof pr === 'object') { pricingKnown = true; const v = [pr.prompt ?? pr.input, pr.completion ?? pr.output].map(Number); if (v.every(x => Number.isFinite(x) && x === 0)) free = true; }
    return { id: String(m.id), name: m.name && m.name !== m.id ? String(m.name) : undefined, context: Number(m.context) || undefined, free };
  });
  return { models, pricingKnown };
}
async function listModels(p, apiKey) {
  const headers = authHeaders(p, apiKey); let url;
  if (p.type === 'anthropic') url = joinUrl(p.baseUrl, '/v1/models') + '?limit=1000';
  else if (p.type === 'gemini') url = joinUrl(p.baseUrl, '/v1beta/models') + `?pageSize=1000&key=${encodeURIComponent(apiKey)}`;
  else url = joinUrl(p.baseUrl, '/v1/models');
  try {
    const { r, text, ms } = await timedFetch(url, { method: 'GET', headers }, 15000);
    if (!r.ok) return { ok: false, status: r.status, latencyMs: ms, error: `HTTP ${r.status}: ${redact(text.slice(0, 300), apiKey)}` };
    let data; try { data = JSON.parse(text); } catch { return { ok: false, status: r.status, latencyMs: ms, error: 'Models endpoint did not return JSON' }; }
    return { ok: true, status: r.status, latencyMs: ms, ...normalizeModels(p, data) };
  } catch (e) { return { ok: false, latencyMs: e.ms, error: redact(e.message, apiKey) }; }
}
async function testModel(p, model, apiKey, options = {}) {
  const timeoutMs = Math.min(60000, Math.max(3000, Number(options.timeoutMs) || 25000));
  const attempt = async tokenField => {
    const requestBody = { messages: [{ role: 'user', content: options.prompt || 'Reply with OK' }], temperature: 0, ...(tokenField ? { [tokenField]: 16 } : {}) };
    const { url, headers, payload } = await prepare(p, model, requestBody, false, apiKey);
    return timedFetch(url, { method: 'POST', headers, body: JSON.stringify(payload) }, timeoutMs);
  };
  try {
    let x = await attempt(p.type === 'anthropic' || p.type === 'gemini' ? 'max_tokens' : 'max_tokens');
    // Provider implementations differ: retry only for recognizable token-parameter incompatibility.
    if (!x.r.ok && x.r.status === 400 && p.type !== 'anthropic' && p.type !== 'gemini' && /max_tokens.{0,80}(not supported|unsupported|unknown|deprecated)|use max_completion_tokens|unsupported_parameter/i.test(x.text)) {
      x = await attempt('max_completion_tokens');
    }
    if (!x.r.ok && x.r.status === 400 && /max_(completion_)?tokens|unknown parameter|unsupported parameter/i.test(x.text)) x = await attempt(null);
    if (!x.r.ok) return { ok: false, model, status: x.r.status, latencyMs: x.ms, error: `HTTP ${x.r.status}: ${redact(x.text.slice(0, 400), apiKey)}` };
    let reply = ''; let parsed = null;
    try { parsed = JSON.parse(x.text); reply = parsed.choices?.[0]?.message?.content || parsed.content?.find?.(v => v.type === 'text')?.text || parsed.candidates?.[0]?.content?.parts?.find?.(v => v.text)?.text || ''; }
    catch { return { ok: false, model, status: x.r.status, latencyMs: x.ms, error: 'Provider returned HTTP success but response was not valid JSON' }; }
    if (options.recordUsage !== false) {
      const u = parsed.usage || {}, g = parsed.usageMetadata || {};
      if (p.id) record(p.id, model, u.prompt_tokens ?? u.input_tokens ?? g.promptTokenCount ?? 0, u.completion_tokens ?? u.output_tokens ?? g.candidatesTokenCount ?? 0);
    }
    return { ok: true, model, status: x.r.status, latencyMs: x.ms, reply: String(reply || '').trim().slice(0, 80) };
  } catch (e) { return { ok: false, model, latencyMs: e.ms, error: redact(e.message, apiKey) }; }
}
async function checkHealth(p, apiKey) {
  const r = await listModels(p, apiKey);
  if (r.ok) return { ok: true, via: 'models', status: r.status, latencyMs: r.latencyMs, modelCount: r.models.length, detail: `${r.models.length} models listed` };
  const first = (p.models || [])[0];
  if ((r.status === 404 || r.status === 405) && first) { const t = await testModel(p, first, apiKey); return { ok: t.ok, via: 'chat', status: t.status, latencyMs: t.latencyMs, detail: t.ok ? `Chat OK with ${first} (provider has no model list)` : t.error }; }
  return { ok: false, via: 'models', status: r.status, latencyMs: r.latencyMs, detail: r.error };
}
function providerFromRequest(b) {
  let p, apiKey = String(b.apiKey || '');
  if (b.providerId) { const s = db.providers.find(x => x.id === b.providerId); if (!s) throw bad('Provider not found', 404); p = { ...s }; if (!apiKey) apiKey = decrypt(s.apiKeyEnc); }
  else p = { models: [], extraHeaders: {}, anthropicVersion: '2023-06-01' };
  for (const k of ['type', 'baseUrl', 'chatPath', 'anthropicVersion']) if (b[k]) p[k] = b[k];
  for (const k of ['authHeader', 'authPrefix']) if (typeof b[k] === 'string') p[k] = b[k];
  if (!TYPES.includes(p.type)) throw bad('Choose a provider type');
  p.baseUrl = normalizeBase(p.baseUrl); if (!validBaseUrl(p.baseUrl)) throw bad('A valid base URL without query parameters is required');
  if (!apiKey) throw bad('API key is required');
  return { p, apiKey };
}

/* ---------- chat proxy ---------- */
async function callUpstream(p, model, body, res, connectTimeout = TIMEOUT) {
  const releaseSlot = acquireSlot(p.id); let timer, controller, onClientClose, clientCancelled = false;
  try {
    const apiKey = decrypt(p.apiKeyEnc); const stream = !!body.stream; controller = new AbortController(); onClientClose = () => { if (!res.writableEnded) { clientCancelled = true; controller.abort(); } }; res.once('close', onClientClose); timer = setTimeout(() => controller.abort(), Math.min(TIMEOUT, connectTimeout)); const started = Date.now();
    const { url, headers, payload } = await prepare(p, model, body, stream, apiKey);
    const injected = stream && p.type === 'openai' && body.stream_options === undefined; if (injected) payload.stream_options = { include_usage: true };
    const promptEst = () => estimateTokens(JSON.stringify(body.messages || '')); 
    const upstream = await safeFetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal, redirect: 'error' });
    clearTimeout(timer); timer = setTimeout(() => controller.abort(), TIMEOUT);
    if (!upstream.ok) {
      const t = (await readResponseText(upstream, Math.min(MAX_UPSTREAM_RESPONSE, 1024 * 1024))).slice(0, 5000); let detail = t; try { detail = JSON.parse(t); } catch {}
      throw Object.assign(bad(`Upstream returned ${upstream.status}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`, 502), { upstreamStatus: upstream.status });
    }
    if (!stream) {
      const responseText = await readResponseText(upstream); let data; try { data = JSON.parse(responseText); } catch { throw bad('Upstream returned invalid JSON', 502); } let out = p.type === 'anthropic' ? openAIFromAnthropic(data, model) : p.type === 'gemini' ? openAIFromGemini(data, model) : data;
      if (p.type === 'custom' && p.responseFormat === 'passthrough') out = data;
      const u = (out && out.usage) || {};
      record(p.id, model, u.prompt_tokens ?? promptEst(), u.completion_tokens ?? estimateTokens(out?.choices?.[0]?.message?.content || ''));
      res.setHeader('x-gateway-upstream-ms', String(Date.now() - started)); return json(res, 200, out);
    }
    const startStreamResponse = () => { if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' }); };
    const reader = upstream.body.getReader(); let firstByteTimer = setTimeout(() => controller.abort(), COMBO_FIRST_BYTE_TIMEOUT); const decoder = new TextDecoder(); let buffer = ''; const id = 'chatcmpl-' + random(8);
    let pu = 0, cu = 0, seen = false, textLen = 0, streamBytes = 0, eventData = [], finishSent = false;
    const writeSafe = async chunk => {
      if (res.destroyed || res.writableEnded) { controller.abort(); return false; }
      if (!res.write(chunk)) { if (controller.signal.aborted) throw Object.assign(new Error('Upstream request aborted'), { name: 'AbortError' }); await new Promise((resolve, reject) => {
        const cleanup = () => { res.off('drain', onDrain); res.off('close', onClose); controller.signal.removeEventListener('abort', onAbort); };
        const onDrain = () => { cleanup(); resolve(); };
        const onClose = () => { cleanup(); controller.abort(); resolve(); };
        const onAbort = () => { cleanup(); reject(Object.assign(new Error('Upstream request aborted'), { name: 'AbortError' })); };
        res.once('drain', onDrain); res.once('close', onClose); controller.signal.addEventListener('abort', onAbort, { once: true });
      }); }
      return !res.destroyed && !res.writableEnded;
    };
    const anthropicBlocks = new Map(); const geminiCalls = new Map(); let toolIndex = 0;
    const emitTool = async (index, idValue, name, args) => {
      startStreamResponse(); const delta = { tool_calls: [{ index, ...(idValue ? { id: idValue, type: 'function' } : {}), function: { ...(name ? { name } : {}), ...(args !== undefined ? { arguments: args } : {}) } }] };
      await writeSafe(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now()/1000), model, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    };
    const emitData = async raw => {
      if (!raw || raw === '[DONE]') return;
      let d; try { d = JSON.parse(raw); } catch { return; }
      if (p.type === 'anthropic') {
        if (d.type === 'message_start' && d.message?.usage) { pu = d.message.usage.input_tokens || 0; seen = true; }
        if (d.type === 'content_block_start' && d.content_block?.type === 'tool_use') {
          const idx = toolIndex++; anthropicBlocks.set(d.index, idx);
          await emitTool(idx, d.content_block.id, d.content_block.name, '');
        }
        if (d.type === 'content_block_delta' && d.delta?.type === 'input_json_delta') { const idx = anthropicBlocks.get(d.index); if (idx !== undefined) await emitTool(idx, null, null, d.delta.partial_json || ''); }
        if (d.type === 'content_block_delta' && d.delta?.text) { textLen += d.delta.text.length; startStreamResponse(); await writeSafe(`data: ${JSON.stringify(chatChunk(model, d.delta.text, null, id))}\n\n`); }
        if (d.type === 'message_delta') { if (d.usage?.output_tokens != null) { cu = d.usage.output_tokens; seen = true; } startStreamResponse(); await writeSafe(`data: ${JSON.stringify(chatChunk(model, null, mapAnthropicFinish(d.delta?.stop_reason), id))}\n\n`); finishSent = true; }
      } else if (p.type === 'gemini') {
        const candidate = d.candidates?.[0] || {}; const parts = candidate.content?.parts || [];
        for (let pi = 0; pi < parts.length; pi++) {
          const part = parts[pi];
          if (part.text) { textLen += part.text.length; startStreamResponse(); await writeSafe(`data: ${JSON.stringify(chatChunk(model, part.text, null, id))}\n\n`); }
          if (part.functionCall) {
            const key = `${candidate.index || 0}:${pi}:${part.functionCall.name}`; let idx = geminiCalls.get(key);
            if (idx === undefined) { idx = toolIndex++; geminiCalls.set(key, idx); await emitTool(idx, part.functionCall.id || `call_${random(6)}`, part.functionCall.name, JSON.stringify(part.functionCall.args || {})); }
          }
        }
        if (d.usageMetadata) { pu = d.usageMetadata.promptTokenCount || 0; cu = d.usageMetadata.candidatesTokenCount || 0; seen = true; }
        const finish = candidate.finishReason; if (finish) { startStreamResponse(); await writeSafe(`data: ${JSON.stringify(chatChunk(model, null, mapGeminiFinish(finish), id))}\n\n`); finishSent = true; }
      } else {
        if (d.usage) { pu = d.usage.prompt_tokens || 0; cu = d.usage.completion_tokens || 0; seen = true; }
        const t = d.choices?.[0]?.delta?.content; if (typeof t === 'string') textLen += t.length;
        if (injected && d.usage && !(d.choices && d.choices.length)) return;
        startStreamResponse(); await writeSafe(`data: ${raw}\n\n`);
      }
    };
    try {
      while (true) {
        const { done, value } = await reader.read(); clearTimeout(firstByteTimer); if (done) break;
        streamBytes += value.byteLength; if (streamBytes > MAX_STREAM_BYTES) throw bad('Upstream stream exceeded the configured size limit', 502);
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r\n|\r|\n/); buffer = lines.pop() || ''; if (Buffer.byteLength(buffer) > MAX_SSE_EVENT_BYTES) throw bad('Upstream SSE event exceeded the configured size limit', 502);
        for (const line of lines) {
          if (Buffer.byteLength(line) > MAX_SSE_EVENT_BYTES) throw bad('Upstream SSE event exceeded the configured size limit', 502);
          if (line === '') { if (eventData.length) { await emitData(eventData.join('\n')); eventData = []; } }
          else if (line.startsWith('data:')) eventData.push(line.slice(5).replace(/^ /, ''));
        }
        if (res.destroyed || res.writableEnded) { controller.abort(); break; }
      }
      buffer += decoder.decode(); if (buffer) { if (buffer.startsWith('data:')) eventData.push(buffer.slice(5).replace(/^ /, '')); }
      if (eventData.length) await emitData(eventData.join('\n'));
      if (!res.destroyed && !res.writableEnded) { startStreamResponse(); if ((p.type === 'anthropic' || p.type === 'gemini') && !finishSent) await writeSafe(`data: ${JSON.stringify(chatChunk(model, null, 'stop', id))}\n\n`); await writeSafe('data: [DONE]\n\n'); res.end(); }
      if (!clientCancelled && !res.destroyed) record(p.id, model, seen ? pu : promptEst(), seen ? cu : Math.ceil(textLen / 4));
    } catch (e) {
      if (clientCancelled || res.destroyed) e.clientCancelled = true; else record(p.id, model, 0, 0, false);
      if (!clientCancelled && res.headersSent && !res.destroyed && !res.writableEnded) { await writeSafe(`data: ${JSON.stringify({ error: { message: e.name === 'AbortError' ? 'Upstream timeout' : e.message } })}\n\n`).catch(() => {}); res.end(); }
      throw e;
    } finally { clearTimeout(firstByteTimer); res.off('close', onClientClose); try { await reader.cancel(); } catch {} try { reader.releaseLock(); } catch {} }

  } catch (e) {
    if (res.headersSent) { if (!res.destroyed && !res.writableEnded) { try { sse(res, { error: { message: e.name === 'AbortError' ? 'Upstream timeout' : e.message } }); res.end(); } catch {} } throw e; }
    throw e;
  } finally { clearTimeout(timer); if (onClientClose) res.off('close', onClientClose); releaseSlot(); }
}


function targetAvailable(target) { const p = db.providers.find(x => x.id === target.providerId && x.enabled && x.apiKeyEnc); if (!p || !(p.models || []).includes(target.model)) return false; const st = endpointState(p.id, target.model); return st.openUntil <= Date.now(); }
function orderedTargets(combo) {
  const list = combo.targets.slice(); const strategy = combo.strategy || 'priority';
  if (strategy === 'round-robin') { const n=(roundRobinCursor.get(combo.id)||0)%Math.max(1,list.length); roundRobinCursor.set(combo.id,(n+1)%Math.max(1,list.length)); return list.slice(n).concat(list.slice(0,n)); }
  if (strategy === 'fastest') return list.sort((a,b) => (endpointState(a.providerId,a.model).latencyMs || Infinity) - (endpointState(b.providerId,b.model).latencyMs || Infinity));
  if (strategy === 'reliable') return list.sort((a,b) => { const x=endpointState(a.providerId,a.model), y=endpointState(b.providerId,b.model); const xr=x.requests?x.successes/x.requests:0.5, yr=y.requests?y.successes/y.requests:0.5; return yr-xr; });
  return list;
}
function autoTarget(alias) {
  const candidates = [];
  for (const p of db.providers) if (p.enabled && p.apiKeyEnc) for (const model of p.models || []) {
    const meta = metaOf(p, model), st = endpointState(p.id, model);
    if (st.openUntil > Date.now()) continue;
    if (p.enforceBudget && meta.budget && (usage.get(p.id)?.get(model)?.total || 0) >= meta.budget) continue;
    if (alias === 'free' && !meta.free) continue;
    const caps = meta.capabilities || [];
    if (alias === 'vision' && !caps.includes('vision')) continue;
    if (alias === 'tool-calling' && !caps.includes('tools')) continue;
    const latency = st.requests ? st.latencyMs : 10000;
    const reliability = st.requests ? st.successes / st.requests : 0.8;
    const score = alias === 'fast' ? latency : alias === 'reliable' ? (1-reliability)*100000 + latency : alias === 'free' ? latency : (latency*0.65 + (1-reliability)*30000);
    candidates.push({ p, model, score });
  }
  candidates.sort((a,b)=>a.score-b.score); return candidates[0] || null;
}
async function callCombo(combo, body, res) {
  const failures = [];
  const targets = orderedTargets(combo);
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const p = db.providers.find(x => x.id === target.providerId && x.enabled && x.apiKeyEnc);
    if (!p || !(p.models || []).includes(target.model)) { failures.push({ target: `${target.providerId}/${target.model}`, error: 'Provider or model unavailable' }); continue; }
    const health = endpointState(p.id, target.model); if (health.openUntil > Date.now()) { failures.push({ target: `${p.id}/${target.model}`, error: `Circuit open until ${new Date(health.openUntil).toISOString()}` }); continue; }
    if (p.enforceBudget) { const budget = metaOf(p, target.model).budget; if (budget && (usage.get(p.id)?.get(target.model)?.total || 0) >= budget) { failures.push({ target: `${p.id}/${target.model}`, error: 'Token budget exhausted' }); continue; } }
    try { return await trackedCall(p, target.model, body, res, COMBO_CONNECT_TIMEOUT); }
    catch (e) { failures.push({ target: `${p.id}/${target.model}`, error: e.message, status: e.upstreamStatus || e.status || 502 }); if (res.headersSent || e.clientCancelled) throw e; }
  }
  throw Object.assign(bad('All models in this combo failed', 502), { failures });
}

/* ---------- reports, export, import ---------- */
function usageReport() {
  const zero = () => ({ budget: 0, remaining: 0, used: 0, prompt: 0, completion: 0, requests: 0, errors: 0 });
  const total = zero();
  const providers = db.providers.map(p => {
    const t = zero(); const u = usage.get(p.id); const seen = new Set(); const rows = [];
    const add = m => {
      const c = u?.get(m) || zeroC(); const meta = metaOf(p, m); const budget = meta.budget || 0;
      const row = { id: m, name: meta.name || '', budget, used: c.total, prompt: c.prompt, completion: c.completion, requests: c.requests, errors: c.errors, lastAt: c.lastAt, remaining: budget ? Math.max(0, budget - c.total) : 0 };
      rows.push(row); t.budget += budget; t.remaining += row.remaining; t.used += c.total; t.prompt += c.prompt; t.completion += c.completion; t.requests += c.requests; t.errors += c.errors;
    };
    for (const m of p.models || []) { seen.add(m); add(m); }
    if (u) for (const m of u.keys()) if (!seen.has(m)) add(m);
    for (const k of Object.keys(total)) total[k] += t[k];
    return { id: p.id, name: p.name, enabled: !!p.enabled, enforceBudget: !!p.enforceBudget, totals: t, models: rows };
  });
  return { totals: total, providers };
}
function exportData(withKeys, withUsage) {
  const providers = db.providers.map(p => {
    const o = { id: p.id, name: p.name, type: p.type, baseUrl: p.baseUrl, enabled: !!p.enabled, models: p.models || [], modelMeta: p.modelMeta || {}, enforceBudget: !!p.enforceBudget, chatPath: p.chatPath, anthropicVersion: p.anthropicVersion, authHeader: p.authHeader || '', authPrefix: p.authPrefix ?? 'Bearer ', responseFormat: p.responseFormat || 'openai', createdAt: p.createdAt };
    if (withKeys) { o.extraHeaders = p.extraHeaders || {}; try { o.apiKey = decrypt(p.apiKeyEnc); } catch {} }
    return o;
  });
  const out = { app: 'velox', version: 2, exportedAt: now(), includesKeys: !!withKeys, providers, combos: (db.combos || []).map(publicCombo), clients: db.clients.map(c => ({ id: c.id, name: c.name, hash: c.hash, enabled: c.enabled, createdAt: c.createdAt })) };
  if (withUsage) out.usage = usageObj();
  return out;
}
async function importData(b) {
  const data = b.data; if (!data || typeof data !== 'object' || !Array.isArray(data.providers)) throw bad('This is not a Velox export file');
  const replace = b.mode === 'replace'; const incoming = [];
  for (const x of data.providers.slice(0, 500)) {
    if (!x || typeof x !== 'object') continue;
    const baseUrl = normalizeBase(x.baseUrl); if (!TYPES.includes(x.type) || !validBaseUrl(baseUrl)) continue; await assertSafeProviderUrl(baseUrl);
    let id = String(x.id || '').trim().toLowerCase(); if (!idOk(id)) id = '';
    const models = cleanModels(x.models);
    const p = { id, name: String(x.name || id || 'Provider').slice(0, 80), type: x.type, baseUrl, apiKeyEnc: '', models, modelMeta: cleanMeta(x.modelMeta, models), enabled: x.enabled !== false, enforceBudget: !!x.enforceBudget, chatPath: String(x.chatPath || '/v1/chat/completions'), anthropicVersion: String(x.anthropicVersion || '2023-06-01'), authHeader: String(x.authHeader || ''), authPrefix: typeof x.authPrefix === 'string' ? x.authPrefix : 'Bearer ', responseFormat: x.responseFormat === 'passthrough' ? 'passthrough' : 'openai', extraHeaders: cleanHeaders(x.extraHeaders), createdAt: typeof x.createdAt === 'string' ? x.createdAt : now() };
    if (typeof x.apiKey === 'string' && x.apiKey) p.apiKeyEnc = encrypt(x.apiKey);
    incoming.push(p);
  }
  const next = replace ? [] : db.providers.slice();
  for (const p of incoming) {
    const idx = p.id ? next.findIndex(e => e.id === p.id) : -1;
    if (idx >= 0) { if (!p.apiKeyEnc) p.apiKeyEnc = next[idx].apiKeyEnc; next[idx] = p; }
    else { if (!p.id || next.some(e => e.id === p.id)) p.id = uniqueId(next); next.push(p); }
  }
  let clients = replace ? [] : db.clients.slice(); let clientCount = 0;
  if (Array.isArray(data.clients)) for (const c of data.clients.slice(0, 1000)) {
    if (!c || !/^[a-f0-9]{64}$/.test(String(c.hash))) continue;
    const e = { id: /^[a-f0-9]{4,32}$/.test(String(c.id)) ? String(c.id) : random(5), name: String(c.name || 'API client').slice(0, 80), hash: String(c.hash), enabled: c.enabled !== false, createdAt: typeof c.createdAt === 'string' ? c.createdAt : now() };
    const i = clients.findIndex(x => x.hash === e.hash); if (i >= 0) clients[i] = { ...clients[i], name: e.name, enabled: e.enabled }; else { while (clients.some(x => x.id === e.id)) e.id = random(5); clients.push(e); } clientCount++;
  }
  let usageImported = false;
  if (data.usage && typeof data.usage === 'object') { if (replace) usage.clear(); loadUsageObj(data.usage, usage); usageDirty = true; usageImported = true; }
  db.providers = next; db.clients = clients; if (Array.isArray(data.combos)) { db.combos = data.combos.slice(0, 200).map(c => { try { return cleanCombo(c, next); } catch { return null; } }).filter(Boolean); } else if (replace) db.combos = []; save();
  return { ok: true, providers: incoming.length, clients: clientCount, usage: usageImported, keysMissing: next.filter(p => !p.apiKeyEnc).length };
}

/* ---------- router ---------- */
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost'); const pathname = url.pathname;
  if (req.method === 'GET' && pathname === '/health') return json(res, 200, { status: 'ok', service: 'velox', time: now() });
  if ((req.method === 'GET' || req.method === 'HEAD') && assets.has(pathname)) return serveAsset(req, res, assets.get(pathname));
  if (pathname.startsWith('/api/admin/')) {
    if (pathname === '/api/admin/login' && req.method === 'POST') { if (!checkAdminOrigin(req)) return json(res, 403, { error: 'Cross-origin request rejected' }); if (!loginAllowed(req)) return json(res, 429, { error: 'Too many login attempts; try again later' }, { 'retry-after': '60' }); const b = await readBody(req); if (!safeEqual(b.password || '', ADMIN_PASSWORD)) { noteLoginFailure(req); return json(res, 401, { error: 'Invalid password' }); } clearLoginFailures(req); setSession(res, b.remember === true); return json(res, 200, { ok: true }); }
    if (!adminOnly(req, res)) return;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) { if (!checkAdminOrigin(req)) return json(res, 403, { error: 'Cross-origin request rejected' }); if (!checkCsrf(req)) return json(res, 403, { error: 'CSRF token missing or invalid' }); }
    if (pathname === '/api/admin/logout' && req.method === 'POST') { const secure = process.env.NODE_ENV === 'production' ? '; Secure' : ''; res.setHeader('set-cookie', [`cg_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`, `cg_csrf=; SameSite=Strict; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`]); return json(res, 200, { ok: true }); }
    if (pathname === '/api/admin/storage' && req.method === 'GET') { let backups = []; try { backups = fs.readdirSync(BACKUP_DIR).filter(x => x.startsWith('gateway-') && x.endsWith('.json')).sort().reverse(); } catch {} let disk = null; try { const st = fs.statfsSync(DATA_DIR); disk = { totalBytes: st.blocks * st.bsize, availableBytes: st.bavail * st.bsize }; } catch {} let configUpdatedAt = null; try { configUpdatedAt = fs.statSync(DB_FILE).mtime.toISOString(); } catch {} return json(res, 200, { ok: true, dataDirectory: DATA_DIR, backupDirectory: BACKUP_DIR, storageMarkerPresent: fs.existsSync(STORAGE_ID_FILE), metadataPresent: fs.existsSync(STORAGE_META_FILE), configPresent: fs.existsSync(DB_FILE), configUpdatedAt, backupCount: backups.length, latestBackup: backups[0] || null, disk }); }
    if (pathname === '/api/admin/providers' && req.method === 'GET') return json(res, 200, { providers: db.providers.map(cleanProvider) });
    if (pathname === '/api/admin/providers' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.name || !TYPES.includes(b.type) || !validBaseUrl(b.baseUrl) || !b.apiKey) return json(res, 400, { error: 'Name, valid base URL, supported type and API key are required' });
      await assertSafeProviderUrl(normalizeBase(b.baseUrl));
      let id = String(b.id || '').trim().toLowerCase();
      if (id) { if (!idOk(id)) return json(res, 400, { error: 'Provider ID: 1-32 chars, a-z 0-9 _ -, starting with a letter or digit' }); if (db.providers.some(x => x.id === id)) return json(res, 409, { error: `ID "${id}" is already used` }); } else id = uniqueId(db.providers);
      const models = cleanModels(b.models);
      const p = { id, name: String(b.name).trim().slice(0, 80), type: b.type, baseUrl: normalizeBase(b.baseUrl), apiKeyEnc: encrypt(b.apiKey), models, modelMeta: cleanMeta(b.modelMeta, models), enabled: b.enabled !== false, enforceBudget: !!b.enforceBudget, chatPath: b.chatPath || '/v1/chat/completions', anthropicVersion: b.anthropicVersion || '2023-06-01', authHeader: b.authHeader || '', authPrefix: b.authPrefix ?? 'Bearer ', responseFormat: b.responseFormat || 'openai', extraHeaders: cleanHeaders(b.extraHeaders), createdAt: now() };
      db.providers.push(p); save(); return json(res, 201, { provider: cleanProvider(p) });
    }
    const pm = pathname.match(/^\/api\/admin\/providers\/([A-Za-z0-9_-]+)$/);
    if (pm && req.method === 'PUT') {
      const idx = db.providers.findIndex(x => x.id === pm[1]); if (idx < 0) return json(res, 404, { error: 'Provider not found' });
      const b = await readBody(req); const np = { ...db.providers[idx] };
      for (const k of ['name', 'type', 'baseUrl', 'enabled', 'chatPath', 'anthropicVersion', 'authHeader', 'authPrefix', 'responseFormat']) if (b[k] !== undefined) np[k] = b[k];
      if (b.extraHeaders !== undefined) np.extraHeaders = cleanHeaders(b.extraHeaders);
      if (b.enforceBudget !== undefined) np.enforceBudget = !!b.enforceBudget;
      if (b.models !== undefined) np.models = cleanModels(b.models);
      if (b.apiKey) np.apiKeyEnc = encrypt(b.apiKey);
      np.name = String(np.name || '').trim().slice(0, 80) || np.id; np.baseUrl = normalizeBase(np.baseUrl);
      if (!validBaseUrl(np.baseUrl)) return json(res, 400, { error: 'Invalid base URL' });
      await assertSafeProviderUrl(np.baseUrl);
      if (!TYPES.includes(np.type)) return json(res, 400, { error: 'Invalid provider type' });
      let renameTo = '';
      if (b.id !== undefined) { const nid = String(b.id).trim().toLowerCase(); if (nid && nid !== np.id) { if (!idOk(nid)) return json(res, 400, { error: 'Provider ID: 1-32 chars, a-z 0-9 _ -, starting with a letter or digit' }); if (db.providers.some(x => x.id === nid)) return json(res, 409, { error: `ID "${nid}" is already used` }); renameTo = nid; } }
      np.modelMeta = cleanMeta(b.modelMeta !== undefined ? b.modelMeta : np.modelMeta, np.models);
      if (renameTo) { renameUsage(np.id, renameTo); np.id = renameTo; }
      db.providers[idx] = np; save(); return json(res, 200, { provider: cleanProvider(np) });
    }
    if (pm && req.method === 'DELETE') { db.providers = db.providers.filter(x => x.id !== pm[1]); usage.delete(pm[1]); usageDirty = true; save(); return json(res, 200, { ok: true }); }
    if (pathname === '/api/admin/health' && req.method === 'GET') { const rows = []; for (const p of db.providers) for (const m of p.models || []) rows.push({ ...endpointHealth(p.id, m), providerName: p.name, enabled: !!p.enabled && !!p.apiKeyEnc }); return json(res, 200, { endpoints: rows, breaker: { failures: BREAKER_THRESHOLD, cooldownMs: BREAKER_COOLDOWN } }); }
    if (pathname === '/api/admin/combos' && req.method === 'GET') return json(res, 200, { combos: (db.combos || []).map(publicCombo) });
    if (pathname === '/api/admin/combos' && req.method === 'POST') {
      const b = await readBody(req); const c = cleanCombo(b);
      if (db.combos.some(x => x.id === c.id)) return json(res, 409, { error: `Combo ID '${c.id}' already exists` });
      db.combos.push(c); save(); return json(res, 201, { combo: publicCombo(c) });
    }
    const cmbo = pathname.match(/^\/api\/admin\/combos\/([a-z0-9_-]+)$/);
    if (cmbo && req.method === 'PUT') { const i = db.combos.findIndex(x => x.id === cmbo[1]); if (i < 0) return json(res, 404, { error: 'Combo not found' }); const b = await readBody(req); const c = cleanCombo({ ...db.combos[i], ...b, id: b.id || cmbo[1] }); if (c.id !== cmbo[1] && db.combos.some((x,j) => j !== i && x.id === c.id)) return json(res, 409, { error: `Combo ID '${c.id}' already exists` }); db.combos[i] = c; save(); return json(res, 200, { combo: publicCombo(c) }); }
    if (cmbo && req.method === 'DELETE') { db.combos = db.combos.filter(x => x.id !== cmbo[1]); save(); return json(res, 200, { ok: true }); }
    if (pathname === '/api/admin/clients' && req.method === 'GET') return json(res, 200, { clients: db.clients.map(({ hash, ...c }) => c) });
    if (pathname === '/api/admin/clients' && req.method === 'POST') { const b = await readBody(req); const token = 'cg-' + random(24); const c = { id: random(5), name: String(b.name || 'API client').slice(0, 80), hash: sha(token), enabled: true, createdAt: now() }; db.clients.push(c); save(); return json(res, 201, { client: { id: c.id, name: c.name, enabled: true, createdAt: c.createdAt, apiKey: token } }); }
    const cm = pathname.match(/^\/api\/admin\/clients\/([a-f0-9]+)$/);
    if (cm && req.method === 'PATCH') { const c = db.clients.find(x => x.id === cm[1]); if (!c) return json(res, 404, { error: 'Client not found' }); const b = await readBody(req); if (typeof b.enabled === 'boolean') c.enabled = b.enabled; save(); return json(res, 200, { ok: true }); }
    if (cm && req.method === 'DELETE') { db.clients = db.clients.filter(x => x.id !== cm[1]); save(); return json(res, 200, { ok: true }); }
    if (pathname === '/api/admin/usage' && req.method === 'GET') return json(res, 200, usageReport());
    if (pathname === '/api/admin/usage/reset' && req.method === 'POST') {
      const b = await readBody(req);
      if (!b.providerId) usage.clear(); else if (!b.model) usage.delete(String(b.providerId)); else usage.get(String(b.providerId))?.delete(String(b.model));
      usageDirty = true; return json(res, 200, { ok: true });
    }
    if (pathname === '/api/admin/export' && req.method === 'GET') {
      const out = exportData(url.searchParams.get('keys') === '1', url.searchParams.get('usage') === '1');
      return json(res, 200, out, { 'content-disposition': `attachment; filename="velox-export-${now().slice(0, 10)}.json"` });
    }
    if (pathname === '/api/admin/import' && req.method === 'POST') return json(res, 200, await importData(await readBody(req, 8 * 1024 * 1024)));
    if (pathname === '/api/admin/recommendations/benchmark' && req.method === 'POST') {
      const b = await readBody(req);
      const limit = Math.min(40, Math.max(1, Number(b.limit) || 24));
      const samples = Math.min(5, Math.max(1, Number(b.samples) || 3));
      const concurrency = Math.min(3, Math.max(1, Number(b.concurrency) || 2));
      const targets = [];
      for (const p of db.providers) {
        if (!p.enabled || !p.apiKeyEnc) continue;
        for (const model of (p.models || [])) { targets.push({ p, model }); if (targets.length >= limit) break; }
        if (targets.length >= limit) break;
      }
      const results = new Array(targets.length); let cursor = 0;
      const worker = async () => {
        while (true) {
          const index = cursor++; if (index >= targets.length) return;
          const { p, model } = targets[index]; const times = []; const errors = [];
          for (let sample = 0; sample < samples; sample++) {
            let result, release;
            try { release = acquireSlot(p.id); result = await testModel(p, model, decrypt(p.apiKeyEnc), { recordUsage: false, timeoutMs: 25000, prompt: 'Reply with exactly: OK' }); }
            catch (e) { result = { ok: false, status: e.status || 502, error: redact(e.message, '') }; }
            finally { if (release) release(); }
            if (result.ok && Number.isFinite(result.latencyMs)) times.push(result.latencyMs);
            else errors.push({ status: result.status || 502, message: String(result.error || 'Probe failed').slice(0, 300) });
          }
          const sorted = times.slice().sort((a,b) => a-b); const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
          const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * .95) - 1)] : null;
          results[index] = { providerId: p.id, providerName: p.name, providerType: p.type, model, ok: times.length > 0,
            latencyMs: median, medianLatencyMs: median, p95LatencyMs: p95, minLatencyMs: sorted[0] ?? null,
            successfulSamples: times.length, sampleCount: samples, error: errors.length ? errors[0].message : null,
            errors, free: !!p.modelMeta?.[model]?.free, budget: Number(p.modelMeta?.[model]?.budget) || 0,
            capabilities: p.modelMeta?.[model]?.capabilities || [], health: endpointHealth(p.id, model) };
        }
      };
      try { await Promise.allSettled(Array.from({ length: Math.min(concurrency, targets.length) }, worker)); }
      catch (e) { console.error('Benchmark worker error:', e.message); }
      for (let i = 0; i < results.length; i++) if (!results[i]) {
        const { p, model } = targets[i]; results[i] = { providerId: p.id, providerName: p.name, providerType: p.type, model, ok: false, latencyMs: null, medianLatencyMs: null, p95LatencyMs: null, minLatencyMs: null, successfulSamples: 0, sampleCount: samples, error: 'Benchmark worker did not complete this endpoint', errors: [], free: !!p.modelMeta?.[model]?.free, capabilities: p.modelMeta?.[model]?.capabilities || [] };
      }
      const ranked = results.filter(x => x.ok && x.medianLatencyMs != null).sort((a,b) => a.medianLatencyMs-b.medianLatencyMs);
      return json(res, 200, { ok: true, tested: results.length, successful: ranked.length, failed: results.length-ranked.length,
        samples, concurrency, results, fastest: ranked.slice(0, 5), completedAt: now(),
        note: 'Repeated active probes use real provider requests and may incur charges. Benchmark probes are excluded from normal usage counters.' });
    }
    if (['/api/admin/models', '/api/admin/health', '/api/admin/test'].includes(pathname) && req.method === 'POST') {
      const b = await readBody(req); const { p, apiKey } = providerFromRequest(b);
      if (pathname === '/api/admin/models') { const r = await listModels(p, apiKey); return json(res, r.ok ? 200 : 502, r.ok ? r : { ok: false, error: r.error, status: r.status, latencyMs: r.latencyMs }); }
      if (pathname === '/api/admin/health') return json(res, 200, await checkHealth(p, apiKey));
      const model = String(b.model || (p.models || [])[0] || ''); if (!model) return json(res, 400, { error: 'Add at least one model first' });
      return json(res, 200, await testModel(p, model, apiKey));
    }
    return json(res, 404, { error: 'Not found' });
  }
  if (pathname === '/v1/models' && req.method === 'GET') {
    const client = clientAuth(req); if (!client) return json(res, 401, { error: { message: 'Invalid API key' } });
    const models = []; for (const p of db.providers.filter(x => x.enabled)) for (const m of p.models || []) { const meta = metaOf(p, m); models.push({ id: `${p.id}/${m}`, object: 'model', owned_by: p.name, ...(meta.name ? { name: meta.name } : {}), capabilities: meta.capabilities || [], ...(meta.free ? { free: true } : {}), ...(meta.context ? { context: meta.context } : {}) }); }
    for (const c of (db.combos || []).filter(x => x.enabled)) models.push({ id: `combo/${c.id}`, object: 'model', owned_by: 'Velox combo', name: c.name });
    for (const id of ['auto/best','auto/fast','auto/reliable','auto/free','auto/vision','auto/tool-calling']) models.push({ id, object: 'model', owned_by: 'Velox router' });
    return json(res, 200, { object: 'list', data: models });
  }
  if (pathname === '/v1/chat/completions' && req.method === 'POST') {
    const client = clientAuth(req); if (!client) return json(res, 401, { error: { message: 'Invalid API key' } }); if (!rateOK(client.id)) return json(res, 429, { error: { message: 'Rate limit exceeded' } });
    const body = await readBody(req); if (!body.model || !Array.isArray(body.messages)) return json(res, 400, { error: { message: 'model and messages[] are required' } });
    if (String(body.model).startsWith('combo/')) { const combo = resolveCombo(body.model); try { return await callCombo(combo, body, res); } catch (e) { if (res.headersSent) throw e; return json(res, e.status || 502, { error: { message: e.message, failures: e.failures || [] } }); } }
    let selected; if (String(body.model).startsWith('auto/')) { const alias = String(body.model).slice(5); selected = autoTarget(alias); if (!selected) return json(res, 503, { error: { message: `No healthy configured endpoint matches auto/${alias}. Check model capabilities and endpoint health.` } }); }
    const { p, model } = selected ? { p: selected.p, model: selected.model } : resolveProvider(body.model);
    const circuit = endpointState(p.id, model); if (circuit.openUntil > Date.now()) return json(res, 503, { error: { message: `Circuit open for ${p.id}/${model}; retry after ${Math.ceil((circuit.openUntil-Date.now())/1000)} seconds` } }, { 'retry-after': String(Math.max(1, Math.ceil((circuit.openUntil-Date.now())/1000))) });
    if (p.enforceBudget) { const budget = metaOf(p, model).budget; if (budget && (usage.get(p.id)?.get(model)?.total || 0) >= budget) return json(res, 429, { error: { message: `Token budget exhausted for ${p.id}/${model}` } }); }
    try { return await trackedCall(p, model, body, res); }
    catch (e) { if (!res.headersSent) record(p.id, model, 0, 0, false); if (e.status) throw e; throw bad(e.name === 'AbortError' ? 'Upstream timeout' : 'Upstream unreachable', e.name === 'AbortError' ? 504 : 502); }
  }
  if (pathname.startsWith('/api/') || pathname.startsWith('/v1/')) return json(res, 404, { error: { message: 'Endpoint not found' } });
  return send(res, 404, 'Not found');
}
const server = http.createServer({ maxHeaderSize: 16 * 1024 }, async (req, res) => { res.setHeader('x-powered-by', 'Velox'); res.setHeader('referrer-policy', 'no-referrer'); res.setHeader('x-frame-options', 'DENY'); res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()'); res.setHeader('cross-origin-resource-policy', 'same-origin'); res.setHeader('x-permitted-cross-domain-policies', 'none'); if (process.env.NODE_ENV === 'production') res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains'); try { await handle(req, res); } catch (e) { if (e.status && !res.headersSent) json(res, e.status, { error: { message: e.message } }); else if (!res.headersSent) { console.error(`[${now()}]`, e.stack || e); json(res, 500, { error: { message: 'Internal server error' } }); } else if (!res.destroyed) res.destroy(); } });
server.requestTimeout = TIMEOUT + 10000; server.headersTimeout = 15000; server.keepAliveTimeout = 65000; server.maxRequestsPerSocket = 1000; server.maxConnections = MAX_SOCKET_CONNECTIONS;
server.listen(PORT, HOST, () => console.log(`Velox listening on http://${HOST}:${PORT}`));
const shutdown = () => { flushUsage(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
