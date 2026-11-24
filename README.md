<div align="center">

# ⚡ Velox

### Lightweight, self-hosted AI API gateway

**One OpenAI-compatible endpoint. Multiple providers. Intelligent routing. Hardened streaming.**

[Features](#features) · [Quick start](#quick-start) · [Automatic routing](#automatic-model-routing) · [Combos](#model-combos) · [Claude example](#use-claude-through-velox) · [Deployment](#deployment)

</div>

---

Velox is a lean Node.js gateway for agents and applications that need one API across multiple AI providers. It includes provider management, client API keys, model combos, failover, local endpoint telemetry, circuit breakers, routing strategies, benchmarking and a responsive administration console.

Velox is designed for small VPS instances and low operational overhead: Node.js 20+, built-in runtime modules, a static browser UI, and JSON-file persistence. No database server or required runtime npm dependencies.

> Velox routes requests to upstream AI services; it does not host models. You need provider credentials, network access and any required upstream quota or billing.

## Features

- **Multi-provider:** OpenAI, Anthropic, Google Gemini and custom OpenAI-compatible endpoints, with OpenAI-shaped tool/function calling and vision input conversion for Anthropic and Gemini.
- **OpenAI-compatible API:** `POST /v1/chat/completions`, `GET /v1/models`, and SSE streaming.
- **Model combos:** group provider/model endpoints behind a stable `combo/ID` alias.
- **Editable combo identity:** edit both combo display name and ID after creation; existing requests must use the new ID after a rename.
- **Failover:** sequential fallback to the next target on eligible upstream failures, with streaming failover only before response output starts.
- **Circuit breaker:** open an endpoint after repeated failures, skip it during cooldown, and automatically allow it back after cooldown.
- **Combo routing strategies:** priority, round robin, fastest observed, and most reliable.
- **Automatic model router:** `auto/best`, `auto/fast`, `auto/reliable`, `auto/free`, `auto/vision`, and `auto/tool-calling` aliases.
- **Endpoint health dashboard:** request success rate, average latency, failures and breaker status from in-memory telemetry.
- **Repeatable benchmarking:** 1/3/5 samples per model, bounded parallel probes, median/minimum/P95 reporting, isolated from customer usage counters; build a fastest-endpoints combo from successful results.
- **Model capability metadata:** label tools, vision, JSON, reasoning, embeddings and long-context capabilities; mark free endpoints.
- **Client keys, rate limiting, usage counters and per-model token budgets.**
- **Encrypted provider credentials:** AES-256-GCM at rest using `GATEWAY_SECRET`.
- **Light runtime:** native Node.js HTTP, HTTPS and stream APIs; no required runtime npm dependencies.
- **Security hardening:** provider DNS/IP validation with pinned outbound DNS, redirect blocking, admin login throttling, same-origin mutation checks, session-bound double-submit CSRF tokens and hardened session cookies with optional 30-day device remembrance (8-hour session by default).
- **Resource protection:** bounded request/response sizes, global and per-provider in-flight limits, keep-alive outbound connections, stream backpressure and client-disconnect cancellation.

### Performance design

The normal request path uses in-memory routing/health data. Velox does not run benchmarks, perform remote health probes, or synchronously write telemetry to disk while routing a request. Usage counters are flushed asynchronously. Provider DNS safety results are cached for 60 seconds; outbound connections use keep-alive agents and connect to the validated address. Streaming reads pause when the downstream client applies backpressure. Endpoint telemetry and circuit-breaker state are in memory and reset when the process restarts.

The circuit breaker defaults to opening after 3 consecutive failures for 30 seconds. Configure with `CIRCUIT_BREAKER_FAILURES` and `CIRCUIT_BREAKER_COOLDOWN_MS`.

## Quick start

### Requirements

- Node.js 20 or newer
- Network access to the AI providers you configure
- At least one upstream provider API key
- Persistent writable storage for `DATA_DIR`

### 1. Clone and configure

```bash
git clone https://github.com/mornito/velox.git
cd velox
cp .env.example .env
openssl rand -hex 32
```

Set the generated 64-character value as `GATEWAY_SECRET`. Set a unique administrator password of at least 12 characters:

```dotenv
ADMIN_PASSWORD=use-a-long-unique-password
GATEWAY_SECRET=your-generated-64-character-hex-secret
PORT=3000
NODE_ENV=production
DATA_DIR=./data
```

Keep `.env` private. Keep `GATEWAY_SECRET` stable and backed up: changing it makes previously encrypted provider credentials unreadable.

### 2. Start Velox

```bash
node server.js
```

No `npm install` is required for the current application. Open `http://localhost:3000` and sign in with `ADMIN_PASSWORD`. Select **Remember this device** to keep the signed admin session for up to 30 days; otherwise the session expires after 8 hours. The session cookie is HttpOnly, SameSite=Strict, and Secure in production. The CSRF cookie is intentionally readable by the same-origin browser UI so it can send the matching request header.

### 3. Configure a provider and client key

1. Open **Providers** and add an upstream provider.
2. Enter its base URL, API key and model IDs (or fetch models where supported).
3. Open **API keys** and create a client key for your application or agent.
4. Keep the client key in your application's secret store. Do not expose upstream provider keys to clients.

### 4. Make a request

```bash
curl http://localhost:3000/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_CLIENT_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "PROVIDER_ID/YOUR_MODEL_ID",
    "messages": [{"role":"user","content":"Hello from Velox"}],
    "stream": true
  }'
```

## Automatic model routing

Use one of these model IDs in the normal OpenAI-compatible chat request:

| Model alias | Routing objective |
|---|---|
| `auto/best` | Balance observed latency and reliability |
| `auto/fast` | Lowest observed average latency |
| `auto/reliable` | Highest observed success rate, then latency |
| `auto/free` | Endpoints explicitly marked free, then latency |
| `auto/vision` | Models tagged with `vision` capability |
| `auto/tool-calling` | Models tagged with `tools` capability |

Routing uses local endpoint measurements. New endpoints without measurements receive a conservative initial score; run the benchmark first for more useful rankings. `auto/free` is based on the free flag you configure, not a guarantee of a provider's current billing terms.

### Set model capabilities

In **Providers → Edit → Model details**, enter comma-separated capability labels for each model:

- `tools`
- `vision`
- `json`
- `reasoning`
- `embeddings`
- `long-context`

Mark the **Free** checkbox only when you have verified the endpoint is free under your provider's current terms. Capability metadata is user-maintained; Velox does not claim to infer every provider's model features automatically.

## Model combos

A combo groups two or more provider/model endpoints behind one stable model ID.

1. Configure at least two enabled providers with valid credentials and models.
2. Open **Model combos → Create combo**.
3. Set a display name and an ID, for example `Claude Agent` and `claude-agent`.
4. Select at least two provider/model endpoints.
5. Choose a routing strategy and save.
6. Call the combo using `combo/claude-agent`.

### Combo strategies

- **Priority + failover:** try targets in the order shown; this is the predictable default.
- **Round robin:** rotate the starting target across requests.
- **Fastest observed:** sort targets by locally measured average latency.
- **Most reliable:** sort by observed success rate, then latency.

The circuit breaker skips endpoints that are currently open. Once the cooldown expires, the endpoint can be tried again. If every endpoint is open, Velox reports that all combo targets failed rather than forcing traffic to an unhealthy endpoint.

### Edit combo name and ID

Both fields remain editable after creation. When changing the ID, Velox updates the combo record atomically. Update any agents or applications that used the old `combo/ID` string; the old alias is no longer valid after rename.

## Use Claude through Velox

1. In **Providers**, add an Anthropic provider. Set its ID to `claude` (or use your chosen ID), enter your Anthropic API key and add the exact Claude model ID enabled for your account.
2. Create a client API key in Velox.
3. Call the Claude model using the provider ID and model ID:

```bash
curl https://YOUR-VELOX-DOMAIN/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_CLIENT_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "claude/YOUR_CLAUDE_MODEL_ID",
    "messages": [
      {"role":"system","content":"You are a precise research assistant."},
      {"role":"user","content":"Explain vector databases in five concise bullet points."}
    ],
    "stream": true
  }'
```

### Claude with automatic failover

Create a combo with:

- Name: `Claude Agent`
- ID: `claude-agent`
- First target: `claude/YOUR_CLAUDE_MODEL_ID`
- Second target: a compatible backup model from another provider
- Strategy: `Priority + failover`

Then change only the model field in your agent request:

```json
{
  "model": "combo/claude-agent",
  "messages": [{"role":"user","content":"Review this code and identify bugs."}],
  "stream": true
}
```

This example calls Claude through Velox's OpenAI-compatible Chat Completions interface. It is not an Anthropic Messages API endpoint; clients that require Anthropic-native `/v1/messages` compatibility need an adapter or a future Velox API compatibility feature.

## Endpoint health and circuit breaker

Open **Endpoint health** to inspect request counts, success rate, average latency, failures and circuit status. Telemetry is maintained in memory to avoid adding database or disk overhead to requests. It resets on restart.

Defaults:

```dotenv
CIRCUIT_BREAKER_FAILURES=3
CIRCUIT_BREAKER_COOLDOWN_MS=30000
```

The circuit breaker is endpoint-specific (`providerId/model`). Repeated failures open the circuit; requests skip that endpoint until its cooldown expires. The next request can test recovery.

## Recommendations and benchmarking

1. Configure the providers and models to compare.
2. Open **Recommendations** and start a benchmark.
3. Review successful/failed tests and measured response latency.
4. Use **Create fastest combo** to create or update `fastest-recommended`.

Benchmarks send real requests and may consume quota or incur charges. Choose 1, 3 or 5 samples per model; up to two endpoints are probed concurrently. Per-model upstream failures are reported as result rows and do not abort the entire run. Benchmark probes are excluded from customer usage counters. Results are point-in-time measurements from your Velox host, not global rankings or guarantees of model quality. Benchmark first before relying on automatic fastest/reliable routing.

## API overview

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Basic process health |
| `GET` | `/v1/models` | Configured models, combos and automatic aliases |
| `POST` | `/v1/chat/completions` | Chat completion and optional SSE streaming |

Authenticate gateway requests with:

```http
Authorization: Bearer YOUR_CLIENT_KEY
```

## Configuration

| Variable | Default | Description |
|---|---:|---|
| `ADMIN_PASSWORD` | — | Required admin password (12+ characters) |
| `GATEWAY_SECRET` | — | Required encryption secret (32+ characters) |
| `PORT` | `3000` | HTTP listening port |
| `HOST` | `0.0.0.0` | Bind address |
| `NODE_ENV` | — | Set to `production` for secure cookies |
| `DATA_DIR` | `./data` | Persistent JSON data directory; use `/var/lib/velox/data` under systemd |
| `BACKUP_DIR` | `${DATA_DIR}/backups` | Local rolling configuration backups |
| `STORAGE_ID_FILE` | `${DATA_DIR}/instance.id` | Installation marker; set outside the data volume for production (systemd uses `/etc/velox/storage.id`) |
| `BACKUP_RETENTION` | `10` | Number of rolling configuration backups to retain |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-client request limit |
| `REQUEST_TIMEOUT_MS` | `120000` | General upstream timeout |
| `MAX_BODY_BYTES` | `2097152` | Maximum request body size (2 MiB) |
| `MAX_UPSTREAM_RESPONSE_BYTES` | `16777216` | Maximum non-streaming upstream response size (16 MiB) |
| `MAX_STREAM_BYTES` | `67108864` | Maximum total bytes accepted from one upstream stream (64 MiB) |
| `MAX_SSE_EVENT_BYTES` | `1048576` | Maximum buffered SSE line/event fragment (1 MiB) |
| `MAX_INFLIGHT_REQUESTS` | `48` | Maximum simultaneous chat requests across all providers |
| `MAX_PROVIDER_INFLIGHT` | `12` | Maximum simultaneous chat requests to one provider |
| `MAX_SOCKET_CONNECTIONS` | `512` | Maximum inbound TCP connections |
| `ALLOW_PRIVATE_PROVIDER_URLS` | `false` | Allow private/LAN provider addresses; only for trusted private deployments |
| `TRUST_PROXY` | `false` | Use the first `X-Forwarded-For` address for login throttling; only with a trusted proxy that overwrites this header |
| `COMBO_CONNECT_TIMEOUT_MS` | `12000` | Combo upstream response-header timeout |
| `COMBO_FIRST_BYTE_TIMEOUT_MS` | `15000` | Streaming first-byte timeout |
| `CIRCUIT_BREAKER_FAILURES` | `3` | Consecutive failures before opening a circuit |
| `CIRCUIT_BREAKER_COOLDOWN_MS` | `30000` | Circuit open duration in milliseconds |

## Deployment and persistent credentials

Velox 1.5 stores configuration separately from the application directory. For Linux/systemd deployments, use:

```text
/opt/velox/                 application files (safe to replace during upgrades)
/etc/velox/velox.env        ADMIN_PASSWORD and stable GATEWAY_SECRET
/var/lib/velox/data/        gateway.json, usage.json, storage metadata
/var/lib/velox/backups/     rolling pre-change gateway.json backups
/etc/velox/storage.id      installation marker outside the data volume
```

The `/var/lib/velox` directory is managed by systemd's `StateDirectory=velox`. It is normally stored on the VPS root filesystem and survives ordinary service restarts and reboots. The installation marker is kept separately at `/etc/velox/storage.id`, so Velox detects when the data volume disappears. This still cannot recover data if the provider wipes/replaces the entire VPS root disk during rebuild, reinstall, or instance deletion. For that, attach a persistent volume or configure a backup destination on a different disk or remote mount.

### Install or migrate to systemd

1. Put the Velox project in `/opt/velox`.
2. Ensure the current `.env` contains the existing `ADMIN_PASSWORD` and the **same `GATEWAY_SECRET` used to encrypt the configured provider keys**.
3. Run the installer. It migrates `/opt/velox/data` into `/var/lib/velox/data` if the new database does not already exist, moves environment configuration to `/etc/velox/velox.env`, and installs a hardened systemd unit.

```bash
cd /opt/velox
sudo bash deploy/install-systemd.sh
sudo systemctl status velox
```

The installer never generates a new encryption secret. It preserves the current secret and fails if the required values are missing. It also leaves existing persistent data in place if the destination already contains `gateway.json`.

### Storage verification

Check the filesystem that actually contains the data directory:

```bash
findmnt -T /var/lib/velox
lsblk -f
df -hT /var/lib/velox
sudo systemctl show velox -p StateDirectory -p User -p ReadWritePaths
sudo cat /etc/velox/storage.id
```

A normal VPS root disk is usually persistent across a reboot. Confirm with your VPS provider whether the disk survives **rebuild/reinstall/instance deletion**; these are different from a reboot. If a separate data volume is available, mount it persistently (for example through `/etc/fstab`) at `/var/lib/velox` before starting Velox. The included systemd unit already grants write access to that path. If you choose another mount point, update `DATA_DIR`, `BACKUP_DIR` and the unit's `ReadWritePaths` consistently.

### Automatic local recovery

- Configuration writes use temporary files, `fsync`, and atomic rename.
- Before a provider/client/Combo configuration change, the previous `gateway.json` is copied into the rolling backup directory.
- Velox retains the newest `BACKUP_RETENTION` backups (default 10).
- On startup, a corrupt `gateway.json` is recovered from the newest backup whose structure and encrypted credentials validate.
- A storage marker outside `DATA_DIR` prevents Velox from silently creating an empty database if only the data directory disappears.
- A key fingerprint detects a changed `GATEWAY_SECRET`. Velox stops instead of presenting encrypted credentials as missing or overwriting them.
- The authenticated `GET /api/admin/storage` endpoint reports storage paths, disk capacity, backup count and last configuration update; it never returns secret material.
- Usage counters are written atomically every five seconds and flushed during normal SIGTERM/SIGINT shutdown. A sudden power loss can lose the most recent few seconds of usage telemetry, but does not remove saved provider credentials.

### Backups beyond the VPS disk

Local rolling backups protect against a damaged configuration file, not loss of the VPS disk. Mount a separate disk or remote backup destination and run:

```bash
sudo mkdir -p /mnt/velox-backups
# Mount your separate persistent/remote backup volume at /mnt/velox-backups first.
sudo bash /opt/velox/deploy/backup-data.sh /mnt/velox-backups
```

The installer also enables `velox-backup.timer`. Once `/mnt/velox-backups` is mounted as a separate filesystem, systemd creates a daily backup automatically and retains the newest 14 archives. Check it with `systemctl list-timers velox-backup.timer` and `journalctl -u velox-backup.service`. The backup service is skipped unless the destination is a mount point.

The archive includes `gateway.json`, usage data, the storage marker, and `/etc/velox/velox.env`. It therefore contains both encrypted provider keys and the secret needed to decrypt them. Keep backups root-readable only, protect the remote destination, and test restoring an archive. Do not store the only backup under `/var/lib/velox` or on the same VPS disk.

### Important upgrade rules

- Never delete `/var/lib/velox` when replacing application files.
- Never regenerate or change `GATEWAY_SECRET` unless you have deliberately migrated/re-encrypted all provider credentials.
- Keep `/etc/velox/velox.env` and your data backups together; encrypted credentials cannot be recovered from `gateway.json` without the original secret.
- If the storage marker exists but the data directory is missing, Velox intentionally refuses to start. Restore the data volume/backup; do not delete the marker to bypass the protection.

## Performance and operational notes

- The gateway uses native Node.js HTTP/HTTPS and stream APIs with keep-alive outbound agents; no runtime package is added.
- Static assets are loaded into memory and served with gzip and ETags.
- Endpoint routing telemetry and circuit-breaker state are in-memory structures.
- Usage counters are flushed asynchronously.
- Do not expose the admin console over public plain HTTP; use HTTPS and restrict admin access where possible.
- Keep `ALLOW_PRIVATE_PROVIDER_URLS=false` on public deployments. Enabling it permits private/LAN provider destinations and weakens SSRF protection.
- Keep `TRUST_PROXY=false` unless a trusted reverse proxy overwrites `X-Forwarded-For`; otherwise clients could spoof their login-throttling identity.
- The gateway rejects provider redirects and blocks private, loopback, link-local and reserved destinations by default. Provider hostnames are resolved, checked and pinned to the validated IP for new outbound connections.
- End-to-end latency is still influenced by your VPS, network route, provider queue and model generation speed.

## Testing

```bash
npm test
```

Or run the syntax checks directly:

```bash
node --check server.js
node --check public/app.js
```

The automated suite also exercises login throttling, origin checks, private-address rejection, session cookie flags, inbound size limits, provider concurrency limits, SSE streaming and client-disconnect cancellation using local mock servers. No paid provider credentials are required.

For live provider testing, configure valid credentials and use the provider health check / Recommendations interface. These tests send upstream traffic and may incur charges.

## Security checklist

- Use a unique administrator password and a high-entropy `GATEWAY_SECRET`.
- Never commit `.env`, API keys, client keys or the `data/` directory.
- Use HTTPS in production.
- Restrict admin-console access at the reverse proxy or firewall. Admin write requests require a same-origin request and a session-bound CSRF token; the browser UI supplies this automatically.
- Admin login allows five failed attempts per client IP within a 15-minute window before applying a temporary exponential lockout.
- Back up `DATA_DIR` securely.
- Rotate credentials if they may have been exposed.
- Keep Node.js updated and review sanitized logs.

## License

No license file is currently included. Until a license is added, all rights are reserved by the copyright holder; do not assume the project is open source under a permissive license.


## Agent compatibility

Velox accepts OpenAI Chat Completions-shaped requests. For Anthropic and Gemini endpoints it converts:

- OpenAI `tools` and `tool_choice` to provider function/tool declarations and calling configuration.
- Assistant `tool_calls` and subsequent `tool` messages to provider tool-use/function-response messages.
- Provider tool-use/function-call responses back to OpenAI `tool_calls`.
- Streaming tool-call events into OpenAI-compatible streaming chunks.
- Base64 image data URLs to Anthropic image blocks or Gemini inline image parts. Anthropic HTTPS image URLs are passed as URL sources; Gemini HTTPS image URLs are fetched through the SSRF-protected outbound client (maximum 10 MB). Gemini `gs://` file URIs are also supported.

Provider APIs have different feature sets and schema subsets. Validate each model/provider combination with your own tool and image workloads before marking it eligible for `auto/tool-calling` or `auto/vision`. Audio, video, embeddings and every provider-specific structured-output option are not implied by chat/tool/vision compatibility.

## Repeatable model benchmarking

Open **Recommendations** and choose 1 (quick), 3 (balanced) or 5 (more reliable) samples. Velox probes at most 40 configured endpoints, with two probes running concurrently by default. It reports median, minimum, P95 and successful sample count. Upstream failures are shown per endpoint and do not fail the entire benchmark request. Benchmark traffic is real provider traffic and may incur charges, but is excluded from normal client usage counters.

## Local hot-path benchmark

Use a local mock provider to measure the additional latency of the gateway independently of model inference:

```bash
REQUESTS=100 CONCURRENCY=10 npm run bench:hot-path
```

The script compares direct calls to a local mock upstream with the same requests through Velox, reporting P50/P95/P99, throughput and estimated gateway overhead. Results are machine- and workload-dependent; this does not measure public-network latency or model inference. Compare releases on the same host and Node.js version.
