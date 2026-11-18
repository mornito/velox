<div align="center">

# ⚡ Velox

### Lightweight, self-hosted AI API gateway

**One OpenAI-compatible endpoint. Multiple providers. Ordered model failover. Measured performance recommendations.**

[Features](#features) · [Quick start](#quick-start) · [Model combos](#model-combos) · [Recommendations](#recommendations) · [Deployment](#deployment) · [Security](#security)

</div>

---

Velox is a lean Node.js gateway that gives agents and applications one API for multiple AI providers. Manage providers, models, client keys, usage, model combinations and performance tests from a responsive browser-based console.

Velox is designed for small servers and low operational overhead: Node.js 20+, built-in runtime modules, and a lightweight frontend without a large UI framework or database service.

> Velox routes requests to upstream AI services; it does not host models. Provider credentials, network access and upstream usage charges are your responsibility.

## Features

- **Provider management:** configure OpenAI-compatible endpoints, Anthropic, Google Gemini and custom compatible APIs.
- **Unified API:** OpenAI-compatible chat completions at `POST /v1/chat/completions`, model listing at `GET /v1/models`, and Server-Sent Events streaming.
- **Model combos:** group ordered provider/model endpoints behind one model ID, for example `combo/production`.
- **Same model across providers:** the same upstream model ID can be configured under different providers; each provider/model pair is a distinct target.
- **Automatic failover:** try the next combo target after eligible connection, upstream and pre-output streaming failures.
- **Recommendations:** benchmark configured endpoints, compare measured latency and success, and create a combo from the fastest successful endpoints.
- **Client keys and rate limits:** issue separate keys to agents and applications and enforce per-client request limits.
- **Usage visibility:** review recorded usage and configured budgets.
- **Admin console:** responsive light/dark interface for gateway administration.
- **Light runtime:** native Node.js HTTP and Fetch APIs, no required runtime npm dependencies.

### Failover and streaming behavior

Combo targets are attempted in configured priority order; combos are not parallel races. If an upstream fails before a streaming response has been sent to the client, Velox can try another target. Once output has reached the client, transparently switching providers would corrupt the stream, so failover is no longer possible.

### Recommendations are measurements, not promises

Benchmark results are point-in-time observations from your server to your configured upstreams. They are not global model rankings or guaranteed future latency. Short probes cannot establish quality for every task, long context, tool calling or structured output. Benchmark requests use real provider quota and may incur charges.

## Architecture

```text
Agent / Application
        |
        | OpenAI-compatible HTTP
        v
+-----------------------------------+
|               Velox               |
| Authentication · Rate limiting   |
| Model and combo resolution        |
| Provider adapters · Usage         |
| Admin console · Recommendations   |
+-----------------------------------+
        |
        +---- OpenAI-compatible APIs
        +---- Anthropic
        +---- Google Gemini
        +---- Custom compatible APIs
```

Persistent state is stored in `DATA_DIR` (default `./data`). Back up this directory and protect it as sensitive application data.

## Quick start

### Requirements

- Node.js **20 or newer**
- Network access to your configured AI providers
- At least one upstream API credential
- Writable persistent storage for `DATA_DIR`

### 1. Get the source

```bash
git clone https://github.com/mornito/velox.git
cd velox
```

### 2. Configure the environment

```bash
cp .env.example .env
openssl rand -hex 32
```

Set the generated value as `GATEWAY_SECRET` and choose a strong administrator password in `.env`:

```dotenv
ADMIN_PASSWORD=use-a-long-unique-password
GATEWAY_SECRET=your-generated-64-character-hex-secret
PORT=3000
NODE_ENV=production
DATA_DIR=./data
```

Never commit `.env`. Keep `GATEWAY_SECRET` stable and backed up securely: changing it can make previously encrypted provider credentials unreadable.

### 3. Start Velox

No dependency installation is required for the current dependency-free application.

```bash
node server.js
```

Open [http://localhost:3000](http://localhost:3000) and sign in with `ADMIN_PASSWORD`.

### 4. Add a provider and client key

1. Open **Providers** in the admin console.
2. Add a supported provider or custom OpenAI-compatible endpoint.
3. Enter its base URL and API key, then configure the model IDs.
4. Open **API keys** and create a client key for your agent.
5. Store that client key in the agent's secret configuration; do not expose upstream provider keys.

### 5. Send a request

Replace the model ID and client key with values from your instance:

```bash
curl http://localhost:3000/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_CLIENT_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "YOUR_PROVIDER_ID/YOUR_MODEL_ID",
    "messages": [
      {"role": "user", "content": "Hello from Velox"}
    ]
  }'
```

Set `"stream": true` in the JSON body to request an SSE stream.

## Model combos

A combo presents multiple provider/model endpoints as one model identifier. It is useful when an agent should have ordered fallback targets.

1. Configure at least two enabled providers with valid credentials and models.
2. Open **Model combos** and create a combo.
3. Give it a stable ID, such as `production`.
4. Add provider/model endpoints in priority order. The same model ID may appear under multiple providers.
5. Save and call it as `combo/production`.

```bash
curl http://localhost:3000/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_CLIENT_KEY' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "combo/production",
    "messages": [
      {"role": "user", "content": "Summarize this text."}
    ]
  }'
```

Optional timeout settings:

```dotenv
COMBO_CONNECT_TIMEOUT_MS=12000
COMBO_FIRST_BYTE_TIMEOUT_MS=15000
```

The first controls the wait for upstream response headers; the second controls the streaming first-byte wait. Tune them for your provider/network characteristics. An overly aggressive timeout can reject a legitimately slow model.

## Recommendations

1. Configure the providers and models you want to compare.
2. Open **Recommendations** in the admin console.
3. Start a benchmark and confirm the test.
4. Review successful/failed results and measured response latency.
5. Use **Create fastest combo** to build/update the `fastest-recommended` combo from the fastest successful endpoints.

Benchmarks make real upstream requests and can consume quota or incur charges. Run them deliberately, especially on paid APIs. Validate recommendations against your own agent workload before using them in production.

## API overview

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Basic process health |
| `GET` | `/v1/models` | Models and enabled combos |
| `POST` | `/v1/chat/completions` | Chat completion and optional SSE streaming |

Authenticate gateway requests with a Velox client key:

```http
Authorization: Bearer YOUR_CLIENT_KEY
```

## Configuration

| Variable | Default | Description |
|---|---:|---|
| `ADMIN_PASSWORD` | — | Required admin-console password |
| `GATEWAY_SECRET` | — | Required encryption secret for stored provider credentials |
| `PORT` | `3000` | HTTP listening port |
| `NODE_ENV` | — | Set to `production` for deployment |
| `DATA_DIR` | `./data` | Persistent application data directory |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per-client request limit |
| `REQUEST_TIMEOUT_MS` | `120000` | General upstream request timeout |
| `MAX_BODY_BYTES` | `2097152` | Maximum request body size (2 MiB) |
| `COMBO_CONNECT_TIMEOUT_MS` | `12000` | Combo upstream response-header timeout |
| `COMBO_FIRST_BYTE_TIMEOUT_MS` | `15000` | Combo streaming first-byte timeout |

See `.env.example` for the environment template.

## Deployment on Linux / VPS

For a basic foreground start:

```bash
NODE_ENV=production node server.js
```

For a persistent service, run Velox under systemd or another process supervisor, terminate TLS at a reverse proxy, and ensure `DATA_DIR` is writable and persistent.

Example systemd unit (adjust paths and service user):

```ini
[Unit]
Description=Velox AI Gateway
After=network.target

[Service]
Type=simple
User=velox
WorkingDirectory=/opt/velox
EnvironmentFile=/opt/velox/.env
ExecStart=/usr/bin/node /opt/velox/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=/opt/velox/data

[Install]
WantedBy=multi-user.target
```

Enable it:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now velox
sudo systemctl status velox
```

If Node.js is installed elsewhere, update `ExecStart` using `command -v node`.

## Performance notes

Velox keeps the gateway layer intentionally small: native Node.js APIs, in-memory static assets, compressed static responses, ETag support and background persistence for usage state. End-to-end latency is still dominated by your host, network route, provider queue, model and response length. Measure from the deployment location that matters to your agents.

## Security checklist

- Use a unique, strong `ADMIN_PASSWORD`.
- Generate a high-entropy `GATEWAY_SECRET`; keep it private and stable.
- Never commit `.env`, API keys, client keys or the `data/` directory.
- Use HTTPS in production; do not expose the admin console over plain public HTTP.
- Restrict admin access at the reverse proxy or firewall when possible.
- Back up `DATA_DIR` securely.
- Rotate upstream and client credentials if they may have been exposed.
- Keep Node.js updated and review logs for unexpected access.

## Testing

Run the built-in syntax checks:

```bash
npm test
```

Or without npm:

```bash
node --check server.js
node --check public/app.js
```

Provider benchmarks are separate live network tests and require valid provider configuration.

## Troubleshooting

**Cannot sign in:** verify `ADMIN_PASSWORD` in the process environment and restart the service.

**Provider authentication fails:** verify the provider key, base URL, model ID and any custom headers.

**Combo does not fail over:** confirm each target is enabled and configured. A stream cannot switch upstream after response content has already been sent to the client.

**Stored provider keys cannot be decrypted:** restore the original `GATEWAY_SECRET`; changing it invalidates access to values encrypted with the previous secret.

**Port is already in use:** change `PORT` or stop the process already listening on that port.

## Contributing

Issues and pull requests are welcome. Please include reproduction steps, expected behavior, Node.js version and relevant sanitized logs. Never include credentials or personal data in bug reports.

## License

No license file is currently included. Until a license is added, all rights are reserved by the copyright holder; do not assume the project is open source under a permissive license.
