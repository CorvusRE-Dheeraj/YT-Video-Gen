# AI Workflow Automation Studio

AI Workflow Automation Studio is a self-hosted visual workflow builder and execution engine for automated AI video production. You connect nodes on a canvas. The default workflow, which runs every 6 hours, does the following:

**Schedule → Prompt → Gemini (structured script) → Video generation → Voiceover → Subtitles → Background music → FFmpeg render → Thumbnail → Approval (optional) → YouTube upload → Published**

The workflow engine is our own code. n8n is not used.

> **Status:** Development build. Demo mode is verified end to end, with real FFmpeg rendering and simulated providers. Real-mode calls to Gemini, video generation, Text-to-Speech, Pexels and YouTube are implemented against the official APIs. They have **not** been exercised with live credentials yet. See [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) for the verified and unverified items.

---

## Contents

- [Features](#features)
- [Architecture](#architecture)
- [Prerequisites](#prerequisites)
- [Quick start (Windows/macOS/Linux, no Docker)](#quick-start-no-docker)
- [Docker setup](#docker-setup)
- [Environment configuration](#environment-configuration)
- [PostgreSQL, Redis and FFmpeg](#postgresql-redis-and-ffmpeg)
- [Provider configuration](#provider-configuration) (Gemini, video generation, Text-to-Speech, Pexels, Google OAuth and the YouTube Data API, storage)
- [Demo mode](#demo-mode)
- [Running the frontend, backend and workers](#running-the-frontend-backend-and-workers)
- [Running tests](#running-tests)
- [Production deployment](#production-deployment)
- [Security considerations](#security-considerations)
- [Troubleshooting](#troubleshooting)
- [Known limitations](#known-limitations)

## Features

- **Visual builder** (React Flow):
  - Drag-and-drop palette of 19 node types, a config panel generated from each node's schema, and live validation.
  - Undo/redo, copy/paste, auto-layout, import/export and keyboard shortcuts.
- **Execution engine**:
  - DAG validation, an immutable version snapshot per run, and one queue job per node.
  - Retries with exponential backoff and jitter on transient errors only, and checkpointed retry of failed runs, which reuses the nodes that succeeded.
  - Overlap policy (skip or queue), an execution timeout, cancellation and crash recovery.
- **Scheduling**:
  - Interval or cron schedules with IANA timezones. "Every 6 hours" runs at 00/06/12/18.
  - Scheduling runs in the worker, independently of the browser. Idempotency keys prevent duplicate runs per slot.
- **Prompt templates**:
  - `{{variable}}` interpolation, with path lookup only. Expressions are never evaluated.
  - Topic lists with sequential or random rotation, versions and preview.
- **Gemini**: structured JSON output validated with Zod. Invalid responses are rejected with readable errors.
- **Video**:
  - Google video generation (`gemini-omni-1.2-flash` through the Interactions API) or Pexels stock footage.
  - Cloud Text-to-Speech voiceover, SRT/VTT subtitles (burned in or as a sidecar file), background music with ducking.
  - 1080p FFmpeg render and thumbnail generation.
- **YouTube**:
  - OAuth 2.0 with PKCE, then channel confirmation and resumable upload with resume after interruption.
  - Upload reconciliation for an uncertain outcome, which prevents duplicate uploads.
  - Metadata comes from Gemini. The default privacy is **private**. Optional approval step.
- **Monitoring**:
  - Live execution status over Server-Sent Events, with per-node logs, inputs and outputs.
  - Video library with preview and download.
  - Estimated cost tracking from admin-entered prices, plus budgets, analytics charts, a health check, notifications and an audit log.
- **Security**:
  - Argon2id passwords, HTTP-only SameSite=Strict session cookies and a CSRF header check.
  - RBAC with Admin, Editor and Viewer roles. Credentials are encrypted with AES-256-GCM.
  - Secret redaction in logs, outputs and exports. SSRF protection on the HTTP node.
- **Demo mode**: the whole pipeline runs offline with no API keys. Everything simulated is labelled, and simulated uploads are never presented as published videos.

## Architecture

```
apps/web      React 19 + Vite + Tailwind 4 + React Flow + TanStack Query + Zustand
apps/api      Express 5 REST API + SSE, auth, scheduler, BullMQ worker (src/worker.ts), FFmpeg pipeline
packages/
  shared            types, Zod schemas, error taxonomy, redaction, cost math, template variables
  node-registry     node definitions (config schema, UI fields, inputs/outputs, queue, credentials)
  workflow-engine   pure graph validation, planner, retry policy, schedule math, subtitles
  provider-adapters Gemini, Google video, Cloud TTS, Pexels, YouTube, storage (local/S3)
prisma/        PostgreSQL schema + migrations + seed
```

Browser → API (REST + SSE) → PostgreSQL holds all state. The API enqueues jobs on Redis/BullMQ queues (`workflow`, `ai`, `video`, `render`, `upload`), and workers execute the nodes. Every step persists its state, so the plan can be recomputed after a restart. Details: [docs/architecture.md](docs/architecture.md).

## Prerequisites

- Node.js ≥ 20.11 (developed on 24) and npm ≥ 10
- PostgreSQL 15+ (or use the bundled embedded PostgreSQL for development)
- Redis 6.2+ for the production queue mode (optional in development, where `QUEUE_DRIVER=inline` works)
- FFmpeg (optional: the npm packages `ffmpeg-static`/`ffprobe-static` provide binaries)
- Docker (optional) for `docker compose`

## Quick start (no Docker)

```bash
npm install
npm run check:env            # creates .env with random AUTH_SECRET / ENCRYPTION_KEY if missing
# In .env set QUEUE_DRIVER=inline if Redis is not installed
npm run services:db          # terminal 1 – embedded PostgreSQL 17 on 127.0.0.1:5433 (data in .local/pgdata)
npm run db:deploy            # apply migrations
npm run dev:api              # terminal 2 – API on http://localhost:4000 (with inline worker)
npm run dev:web              # terminal 3 – web UI on http://localhost:5173
```

On Windows PowerShell, use `npm.cmd` and `npx.cmd` if script execution policy blocks `npm`.

Open http://localhost:5173. The **first account you register becomes Admin**. It is seeded with 7 example prompt templates and the demo workflow *"Demo: AI Video to YouTube (every 6 hours)"*, which is created as a draft. Open the demo workflow and click **Execute**. A rendered MP4 appears in *Generated Videos* after roughly 20–60 seconds.

With Redis available, set `QUEUE_DRIVER=bullmq` and run `npm run dev`, which starts the API, the worker and the web app.

## Docker setup

```bash
cp .env.example .env      # set AUTH_SECRET and ENCRYPTION_KEY to random values (see comments)
docker compose up --build
```

Open http://localhost:8080. Compose starts the following services:

| Service | What it runs |
| --- | --- |
| `postgres` | PostgreSQL 17 |
| `redis` | Redis 7 (AOF, `noeviction`) |
| `api` | Runs migrations, then starts the server |
| `worker` | BullMQ workers, with system FFmpeg and DejaVu fonts |
| `web` | nginx serving the SPA and proxying `/api`, with SSE buffering disabled |

Media and the work directory live in the `media` volume. *(The Docker files were written but could not be run on the development machine because Docker was not installed. See DEVELOPMENT_STATUS.md.)*

## Environment configuration

All variables are documented in [.env.example](.env.example) and validated at startup (`apps/api/src/config/env.ts`). Invalid configuration stops the process with a clear message. The important variables:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection |
| `REDIS_URL`, `QUEUE_DRIVER` | `bullmq` (production) or `inline` (single-process dev/tests) |
| `AUTH_SECRET` | ≥ 32 chars, random |
| `ENCRYPTION_KEY` | 32 bytes, base64 or hex. **Rotating it makes stored credentials unreadable.** |
| `FRONTEND_URL`, `API_URL` | Origin checks, CORS and the OAuth redirect default |
| `DEMO_MODE` | Initial mode only. Afterwards the mode is switched in *Settings → General* and stored in the database. |
| `GEMINI_MODEL`, `GOOGLE_VIDEO_MODEL` | Default model ids |
| `GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI` | YouTube OAuth client |
| `STORAGE_PROVIDER` + `S3_*` | Local disk or any S3-compatible bucket |
| `FFMPEG_PATH`, `FFPROBE_PATH`, `FONT_FILE` | Override the bundled binaries and font auto-detection |
| `WORKER_CONCURRENCY`, `RENDER_CONCURRENCY` | Worker parallelism |

API keys for Gemini, Text-to-Speech and Pexels are **not** environment variables. They are added in the UI under *Credentials* and stored encrypted.

## PostgreSQL, Redis and FFmpeg

- **PostgreSQL:** any PostgreSQL 15+. In development, `npm run services:db` downloads and runs real PostgreSQL binaries through `embedded-postgres`, creating the databases `studio` and `studio_test`. Apply the schema with `npm run db:deploy`, or with `npm run db:migrate` when changing the schema. `npm run db:seed` optionally creates an admin from `SEED_ADMIN_EMAIL`/`SEED_ADMIN_PASSWORD`.
- **Redis:** needed for `QUEUE_DRIVER=bullmq`, which also gives distributed locks and event fan-out across processes. Linux/macOS: install a package or run `docker run -p 6379:6379 redis:7`. Windows: Memurai (`winget install Memurai.MemuraiDeveloper` from an *elevated* terminal) or Docker/WSL. BullMQ needs `maxmemory-policy noeviction`.
- **FFmpeg:** bundled through `ffmpeg-static`. To use a system FFmpeg, set `FFMPEG_PATH`/`FFPROBE_PATH`. Text overlays need a TrueType font: DejaVu, Arial or Segoe UI are auto-detected, or set `FONT_FILE`.

## Provider configuration

Provider configuration is done in the UI. In **real mode** every node needs a credential, unless it is set to the `demo` provider.

| Provider | Setup |
| --- | --- |
| **Gemini API** | Create a key in Google AI Studio. Add it under *Credentials → New → Gemini*, then use **Test** (one small model-metadata request). Select it on the Gemini node. |
| **Google video generation** (formerly Veo) | Uses the same Gemini key, with the model `gemini-omni-1.2-flash` via the Interactions API (verified against the docs on 2026-12-07; Veo 3.1 previews were retired on 2026-10-22). Clips are 3–15 s and longer scenes are split. The operation id is stored, so a restarted worker resumes polling instead of re-submitting a paid request. Generation is billed per second; check current pricing yourself. |
| **Google Cloud Text-to-Speech** | Enable the *Cloud Text-to-Speech API* in a Google Cloud project, create an API key restricted to that API, and add it as a *Google TTS* credential. |
| **Pexels** (stock footage) | Free key from pexels.com/api. Add it as a *Pexels* credential. Review Pexels' licence and attribution guidance for your channel. |
| **Google OAuth and the YouTube Data API** | In Google Cloud Console: enable *YouTube Data API v3*. Configure the OAuth consent screen and add yourself as a test user. Create an *OAuth client ID* of type **Web application** with redirect URI `{API_URL}/api/integrations/youtube/callback`. Put the ID and secret in `.env`, restart, then use *Integrations → YouTube → Connect* and confirm the channel. Scopes: `youtube.upload` and `youtube.readonly`. **Unverified API projects can only upload private videos** until Google's audit is passed. Uploads consume a large share of the default daily quota; check the current costs in Google's quota calculator. |
| **Storage** | `STORAGE_PROVIDER=local` (default `./storage`) or `s3`, with `STORAGE_BUCKET`, `S3_REGION`, `S3_ENDPOINT` (for R2, MinIO, or GCS through HMAC keys) and the access keys. |

**Costs:** the app never hard-codes prices. Admins enter their own per-unit prices and a "last verified" date in *Settings → Pricing*, and every estimate is labelled as an estimate. Budgets (per execution, daily, monthly) stop paid nodes **before** they start.

## Demo mode

Demo mode is the default. In demo mode:

- Gemini, video generation, Text-to-Speech, Pexels and YouTube are simulated offline. **No external requests are made**, and the HTTP node is not sent either.
- FFmpeg rendering is real. Clips are generated colour cards marked "DEMO VISUAL".
- Uploads get a `demo_…` id with **no URL**, and publication status `SIMULATED`. They never appear as published videos.
- A `DEMO MODE` badge is shown in the top bar.
- The YouTube node offers `demoFailureMode` (`network_error`, `response_lost`, `quota_exceeded`) to exercise the retry and reconciliation paths.

Credential **Test** buttons do contact the provider, even in demo mode, but only when you click them.

Switching to **real mode** (*Settings → General*) requires typing `REAL MODE`. Activating a workflow that publishes **publicly** in real mode requires typing a confirmation phrase.

## Running the frontend, backend and workers

| Command | What it does |
| --- | --- |
| `npm run dev` | API, worker and web together (needs Redis and `QUEUE_DRIVER=bullmq`) |
| `npm run dev:api` | API on :4000. With `QUEUE_DRIVER=inline` it also runs jobs and the scheduler. |
| `npm run dev:worker` | BullMQ worker. `WORKER_QUEUES=render,upload` runs a subset of queues. |
| `npm run dev:web` | Vite on :5173, proxying `/api` to `VITE_API_PROXY` or `:4000` |
| `npm run build` | Production bundles: `apps/api/dist` (tsup) and `apps/web/dist` (Vite) |
| `npm start` / `npm run start:worker` | Run the built API and worker |

API docs: http://localhost:4000/api/docs (Swagger UI), or the OpenAPI document at `/api/openapi.json`.

## Running tests

| Command | What it runs |
| --- | --- |
| `npm run test:unit` | Vitest unit tests: engine, schedule, retry, variables, Gemini parsing, costs, redaction, crypto, SSRF |
| `npm run test:integration` | Supertest against the real Express app. Starts a throwaway embedded PostgreSQL on port 5434, or uses `TEST_DATABASE_URL`. |
| `npm run test:e2e` | Playwright. Starts its own embedded PostgreSQL (5435), API (4100) and Vite (5174). Run `npx playwright install chromium` once. |
| `npm run lint && npm run format:check && npm run typecheck` | Lint, formatting and type checks |

All tests run in demo mode without provider credentials, so **they never consume paid API credits**.

## Production deployment

1. Use `docker compose` (or the two Dockerfiles in `docker/`) behind HTTPS. Set `NODE_ENV=production`, `QUEUE_DRIVER=bullmq`, strong random `AUTH_SECRET`/`ENCRYPTION_KEY`, `FRONTEND_URL`/`API_URL` = your public origin, and `TRUST_PROXY=true` behind a proxy.
2. Back up PostgreSQL and the `ENCRYPTION_KEY` together. Without the key, the credentials cannot be decrypted.
3. Scale workers horizontally. Rendering is CPU-heavy, so consider a dedicated `WORKER_QUEUES=render` worker.
4. Use S3-compatible storage when API and worker run on different hosts.

More detail: [docs/deployment.md](docs/deployment.md).

## Security considerations

- Secrets are write-only. The API returns only a masked hint (`••••1234`), never the value, and logs, node outputs, errors and exports pass through redaction. Exports drop credential references.
- Credentials and OAuth tokens are encrypted with AES-256-GCM, with a per-record AAD.
- The session cookie is an HS256-signed token (keyed by `AUTH_SECRET`) that references a server-side session row, so logout and role changes revoke it immediately. Cookies are HTTP-only and SameSite=Strict, plus `Secure` in production. State-changing requests require the `X-Studio-CSRF` header and an allowed `Origin`.
- Workflow configuration can never execute code. Templates resolve dotted paths only, prototype keys are blocked, and conditions are declarative.
- The HTTP node blocks private, loopback and link-local addresses (SSRF), including after DNS resolution.
- Model output is treated as untrusted data. It is schema-validated and cannot change credentials, permissions or privacy settings.
- Real public publishing requires explicit typed confirmation. The default privacy is private.

## Troubleshooting

See [docs/troubleshooting.md](docs/troubleshooting.md). Common fixes:

- *"Invalid environment configuration"*: run `npm run check:env`.
- *API cannot reach the DB*: start `npm run services:db`, or check `DATABASE_URL`.
- *Jobs stay QUEUED*: with `QUEUE_DRIVER=bullmq` a worker must be running (`npm run dev:worker`) and Redis must be reachable. Otherwise use `inline`.
- *OAuth "redirect_uri_mismatch"*: the redirect URI in Google Cloud Console must equal `{API_URL}/api/integrations/youtube/callback` exactly.

## Known limitations

- Live provider calls (Gemini, video generation, Text-to-Speech, Pexels, YouTube) are implemented from the official documentation but were **not executed** during development, because no credentials were provided.
- The Docker images and compose file were not built locally, because Docker was not available on the development machine.
- `QUEUE_DRIVER=inline` is single-process and meant for development only. Production requires Redis and BullMQ.
- Background music uses uploaded or licensed assets, or a generated demo tone. There is no music-generation provider.
- Pricing is entered manually. Estimates are not provider billing.
