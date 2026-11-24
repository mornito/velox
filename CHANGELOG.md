# Changelog

## 1.4.0 — Phase 1 hardening

### Security
- Validate provider URLs before saving and before outbound calls.
- Resolve provider hostnames, reject private/reserved destinations by default, and pin new outbound connections to validated DNS results.
- Reject provider redirects and URL credentials/fragments; provider base URLs cannot contain query parameters.
- Add per-client-IP admin login throttling with temporary exponential lockout.
- Harden session timestamp validation and production cookie flags.
- Add same-origin checks and session-bound double-submit CSRF protection for admin mutations.
- Add CSP directives and additional browser security headers; enable HSTS in production mode.

### Streaming and resource protection
- Use native HTTP/HTTPS keep-alive agents; no runtime dependencies added.
- Pause upstream stream reads when downstream writes apply backpressure.
- Abort upstream work when the downstream client disconnects, including before response headers.
- Enforce request, non-stream response, SSE fragment and total stream byte limits.
- Add global and per-provider in-flight chat request limits and an inbound socket connection cap.
- Correct stream-failure propagation so an incomplete stream is not marked successful and Combo does not fail over after output has started.

### Compatibility and operations
- Preserve the existing JSON data format; no migration is required.
- Add security/resource environment settings to `.env.example` and document reverse-proxy/private-provider configuration.
- Add automated tests using local mock servers; no paid provider credentials are needed.

### Upgrade notes
- Public provider URLs continue to work without configuration changes.
- Private, loopback, link-local and reserved provider destinations are blocked by default. For a trusted private deployment only, set `ALLOW_PRIVATE_PROVIDER_URLS=true`.
- If Velox runs behind a trusted reverse proxy that overwrites `X-Forwarded-For`, set `TRUST_PROXY=true` so login throttling uses the originating client address. Do not enable it when clients can supply that header directly.
- The browser admin UI now reads the CSRF cookie and attaches the required header automatically. External scripts that mutate `/api/admin/*` must send the session cookie, same-origin `Origin`, and `X-CSRF-Token` header.

## 1.4.1 — Admin session cookie and compact UI
- Added an optional **Remember this device** login option with a signed, 30-day persistent admin session; default sessions remain 8 hours.
- Session expiry is enforced server-side from the signed cookie value; CSRF tokens remain bound to the session.
- Logout now expires both session and CSRF cookies explicitly.
- Refined the sign-in card with a compact responsive layout, accessible focus styles, and no additional UI dependencies.


## 1.5.0 — Persistent credentials and recovery
- Move production state to `/var/lib/velox/data`, independent of replaceable application files.
- Add an external storage marker to detect a missing/replaced data directory and prevent silent empty-database initialization.
- Add a keyed storage fingerprint; startup refuses a changed `GATEWAY_SECRET` instead of making encrypted provider credentials appear lost.
- Add atomic, fsync-backed configuration writes and rolling pre-change configuration backups.
- Recover a corrupt configuration from the newest backup that validates and decrypts with the configured secret.
- Add `/api/admin/storage` for storage/backup status without exposing credential material.
- Add systemd service and installer, legacy `./data` migration, and a separate-volume backup script.
- Add restart, secret-mismatch, backup-recovery and missing-data regression tests.
- No runtime dependencies added; the request-routing path remains memory-only for storage operations.


## 1.6.0 — Latency verification, benchmark repair and agent adapters

### Model combos and admin UI
- Added instant client-side search in Create/Edit Model Combo. Search matches model ID, provider name and provider ID; identical model IDs from different providers remain distinct endpoints.
- Reworked the console into a restrained, responsive, plain surface design with compact navigation, readable cards, responsive forms/tables and retained light/dark themes. No UI framework or runtime dependency added.

### Benchmarking
- Reworked Recommendations benchmarking to run repeated samples (1/3/5) with bounded concurrency.
- Per-model upstream errors are returned as result rows instead of aborting the complete benchmark request with an HTTP error.
- Results report median, minimum, P95, successful samples and per-sample failures.
- Benchmark probes no longer add to customer usage counters and respect the gateway's global/per-provider concurrency permits.
- Added a local mock-upstream hot-path benchmark script (`npm run bench:hot-path`) with configurable request count and concurrency.

### Agent adapters and streaming
- Added OpenAI tool-call/tool-result conversion for Anthropic and Gemini.
- Added Anthropic and Gemini function-call response normalization, including finish-reason mapping.
- Added Anthropic and Gemini streaming tool-call chunk conversion.
- Added base64 image input conversion for both providers; Gemini additionally fetches HTTPS image URLs through the SSRF-validated outbound client with a 10 MB cap, and accepts `gs://` file URIs.
- Improved SSE parsing for CRLF/LF/CR line endings and multi-line data events.
- Client cancellations are excluded from provider failure telemetry; duplicate Combo failure accounting was removed.

### Verification
- Added mock-server integration tests for benchmark isolation, repeated probes, Anthropic/Gemini tool calls, vision conversion and streaming tool calls.
- No runtime npm dependencies added; existing JSON persistence and environment configuration are preserved.
