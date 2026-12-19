# AI Workflow Automation Studio

AI Workflow Automation Studio is a self-hosted visual workflow builder and execution engine for automated AI video production. You connect nodes on a canvas. The default workflow, which runs every 6 hours, does the following:

**Schedule → Prompt → Gemini (structured script) → Video generation → Voiceover → Subtitles → Background music → FFmpeg render → Thumbnail → Approval (optional) → YouTube upload → Published**

The workflow engine is our own code. n8n is not used.

> **Status:** Development build. Demo mode is verified end to end, with real FFmpeg rendering and simulated providers. In real mode, the free pipeline was verified with live credentials: Gemini (free tier) → Wikimedia Commons → Piper TTS → FFmpeg → **private** YouTube upload. Google video generation, Google Text-to-Speech, Pexels and Pixabay are implemented against the official APIs but have not been run with live credentials. See [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) for the verified and unverified items.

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

- **AI Video Studio pages** ([docs/studio-ui.md](docs/studio-ui.md)):
  - **Create Video**: one form, then a live 11-stage progress view.
  - **Automation**: schedules with presets, activate or pause, run now, next and last run.
  - **My Videos**: grid and list views.
  - Every video and automation is a normal workflow, so it also opens in the builder.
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
  - Google video generation (`gemini-omni-1.2-flash` through the Interactions API), or Pexels or Pixabay stock footage found from Gemini's scene descriptions (Full HD where available, photo fallback).
  - **Wikimedia Commons (Free Stock Media)**: free real video clips from commons.wikimedia.org with no API key, matched to Gemini's scene keywords. When no video matches, licensed photos are used with smooth zoom/pan. Only public domain, CC0 and CC BY are accepted, and credits are added to the YouTube description. It works in scheduled runs; set `WIKIMEDIA_CONTACT` in `.env`. See [docs/wikimedia-commons.md](docs/wikimedia-commons.md).
  - **Local Stock Media Library**: upload your own licensed MP4s and photos with tags, category and licence (*Settings → Media library*). Scenes are matched to them by keywords, then trimmed, cropped and resized with FFmpeg to 1080p 16:9 or 9:16. It makes no external API call, so it works in scheduled runs. See [docs/media-library.md](docs/media-library.md).
  - Voiceover with **Piper TTS** (free, local, no API key or billing; `npm run setup:piper`) or Google Cloud Text-to-Speech. SRT/VTT subtitles (burned in or as a sidecar file), background music with ducking.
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
  provider-adapters Gemini, Google video, Cloud TTS, Piper TTS (local), Pexels, Pixabay, YouTube, storage (local/S3)
prisma/        PostgreSQL schema + migrations + seed
```

Browser → API (REST + SSE) → PostgreSQL holds all state. The API enqueues jobs on Redis/BullMQ queues (`workflow`, `ai`, `video`, `render`, `upload`), and workers execute the nodes. Every step persists its state, so the plan can be recomputed after a restart. Details: [docs/architecture.md](docs/architecture.md).

## Prerequisites

- Node.js ≥ 20.11 (developed on 24) and npm ≥ 10
- PostgreSQL 15+ (or use the bundled embedded PostgreSQL for development)
- Redis 6.2+ for the production queue mode (optional in development, where `QUEUE_DRIVER=inline` works)
- FFmpeg (optional: the npm packages `ffmpeg-static`/`ffprobe-static` provide binaries)
- Python 3.11–3.14 (optional, only for the free local Piper voiceover; see [docs/piper-tts-setup.md](docs/piper-tts-setup.md))
- Docker (optional) for `docker compose`

## Quick start (no Docker)

```bash
git clone https://github.com/CorvusRE-Dheeraj/YT-Video-Gen.git
cd YT-Video-Gen
npm install
npm run check:env            # creates .env with random AUTH_SECRET / ENCRYPTION_KEY if missing
# In .env set QUEUE_DRIVER=inline if Redis is not installed
npm run services:db          # terminal 1 – embedded PostgreSQL 17 on 127.0.0.1:5433 (data in .local/pgdata)
npm run db:deploy            # apply migrations
npm run dev:api              # terminal 2 – API on http://localhost:4000 (with inline worker)
npm run dev:web              # terminal 3 – web UI on http://localhost:5173
```

On Windows PowerShell, use `npm.cmd` and `npx.cmd` if script execution policy blocks `npm`.

Open http://localhost:5173. The **first account you register becomes Admin**. It is seeded with 7 example prompt templates and the demo workflow *"Demo: AI Video to YouTube (every 6 hours)"*, which is created as a draft.

To make a first video, click **Create Video**, enter a topic and click **Generate video**. The live progress view shows each stage, and the rendered MP4 appears in *My Videos* after roughly 20–60 seconds. You can also open the demo workflow in the builder and click **Execute**.

Optional steps:

- Free local voiceover: `npm run setup:piper`, which needs Python 3.11–3.14.
- Playwright browser for the end-to-end tests: `npx playwright install chromium`.

With Redis available, set `QUEUE_DRIVER=bullmq` and run `npm run dev`, which starts the API, the worker and the web app.

## Docker setup

One command starts the whole stack (PostgreSQL, Redis, API, worker, web) in **demo mode**:

```bash
cp .env.example .env      # set AUTH_SECRET, ENCRYPTION_KEY (openssl rand -hex 32) and POSTGRES_PASSWORD
docker compose up -d --build
```

Open http://localhost:8080 and register: the first account becomes the administrator. Compose starts the following services:

| Service | What it runs |
| --- | --- |
| `postgres` | PostgreSQL 17 (`pgdata` volume) |
| `redis` | Redis 7 (AOF, `noeviction`; queued jobs and schedules survive restarts) |
| `api` | Applies migrations (`prisma migrate deploy`, never resets data), then starts the server |
| `worker` | BullMQ workers, the scheduler (cron automations, no browser needed) and the recovery sweep. Includes FFmpeg, DejaVu fonts, Python with Piper TTS 1.8.0 and the public-domain voice `en_US-ljspeech-medium`. |
| `web` | nginx serving the SPA and proxying `/api`, with SSE buffering disabled |
| `caddy` | Optional (`--profile https`): automatic HTTPS for `DOMAIN` |

Every service has a healthcheck and `restart: unless-stopped`. Data lives in named volumes (`pgdata`, `redisdata`, `media`, `piper-voices`). The images are built and smoke-tested in CI (`.github/workflows/docker.yml`) and published to `ghcr.io/corvusre-dheeraj/yt-video-gen-api` and `-web` from `main`. Full guide: [docs/deployment.md](docs/deployment.md).

## Environment configuration

All variables are documented in [.env.example](.env.example) and validated at startup (`apps/api/src/config/env.ts`). Invalid configuration stops the process with a clear message. The important variables:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV`, `PORT` | `development` or `production`; the API port (default 4000) |
| `DATABASE_URL` | PostgreSQL connection |
| `REDIS_URL`, `QUEUE_DRIVER` | `bullmq` (production, required when `NODE_ENV=production`) or `inline` (single-process dev/tests) |
| `AUTH_SECRET` | ≥ 32 chars, random. `npm run check:env` generates one. |
| `ENCRYPTION_KEY` | 32 bytes, base64 or hex. **Rotating it makes stored credentials unreadable.** |
| `SESSION_TTL_HOURS`, `ALLOW_REGISTRATION` | Session lifetime; whether new accounts may register after the first admin |
| `FRONTEND_URL`, `API_URL` | Origin checks, CORS and the OAuth redirect default. `FRONTEND_URL` may include a path (GitHub Pages: `https://<owner>.github.io/<repo>`). In Docker both come from `PUBLIC_URL` (and `PUBLIC_FRONTEND_URL`). |
| `COOKIE_SAMESITE` | `strict` (default, same origin), `lax` (sibling subdomains) or `none` (frontend on another site such as GitHub Pages; requires HTTPS) |
| `CORS_ORIGINS` | Extra allowed browser origins, comma-separated, no paths |
| `TRUST_PROXY` | `true` behind a reverse proxy or load balancer |
| `DEMO_MODE` | Initial mode only. Afterwards the mode is switched in *Settings → General* and stored in the database. |
| `DEFAULT_TIMEZONE` | Default IANA timezone for schedules |
| `GEMINI_MODEL`, `GOOGLE_VIDEO_MODEL` | Default model ids |
| `GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI` | YouTube OAuth client (a Web application client) |
| `WIKIMEDIA_CONTACT` | Contact email or URL for Wikimedia's User-Agent policy. Required for Wikimedia Commons in real mode, and sent only to Wikimedia. |
| `STORAGE_PROVIDER`, `STORAGE_LOCAL_ROOT`, `STORAGE_BUCKET`, `S3_*` | Local disk or any S3-compatible bucket |
| `WORK_DIR` | Temporary render directory |
| `FFMPEG_PATH`, `FFPROBE_PATH`, `FONT_FILE` | Override the bundled binaries and font auto-detection |
| `WORKER_CONCURRENCY`, `RENDER_CONCURRENCY` | Worker parallelism |
| `PIPER_*` | Local Piper TTS (enabled, home folder, models folder, default voice, timeout, concurrency, character limit). Defaults work after `npm run setup:piper`. |
| `LOG_LEVEL` | `debug`, `info`, `warn` or `error` |

`.env.example` contains placeholders only. Never commit `.env`; it is git-ignored.

API keys for Gemini, Text-to-Speech, Pexels and Pixabay are **not** environment variables. They are added in the UI under *Credentials* and stored encrypted.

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
| **Piper TTS** (free local voiceover) | No key and no billing. Run `npm run setup:piper` once (Python 3.11–3.14), then **Integrations → Piper TTS → Test voice**. In the Voiceover node choose *Piper TTS — Free / Local* and a voice. Default voice `en_US-ljspeech-medium` (public domain). Works in demo mode, because it makes no external request. See [docs/piper-tts-setup.md](docs/piper-tts-setup.md). |
| **Google Cloud Text-to-Speech** | Requires a Google Cloud billing account. Enable the *Cloud Text-to-Speech API* in a Google Cloud project, create an API key restricted to that API, and add it as a *Google TTS* credential. |
| **Pexels** (stock footage) | Free key from pexels.com/api. Add it as a *Pexels* credential. Review Pexels' licence and attribution guidance for your channel. |
| **Pixabay** (stock footage) | Free key: log in at pixabay.com, then open pixabay.com/api/docs (the key is shown there). Add it under *Credentials → Add credential → Pixabay API* and select it on the Video Generation node with the provider *Licensed stock video (Pixabay)* or *Image-based video (Pixabay photos)*. Search requests are cached for 24 hours in the database, limited to 90% of Pixabay's 100 requests/minute and capped per run. Files are downloaded only from Pixabay hosts and cached in storage. Attribution is recorded in the video's sources. Pixabay asks for human-initiated use, so **scheduled and webhook runs do not use Pixabay** unless an admin records Pixabay's permission in *Settings → General*. See [docs/connecting-real-services.md](docs/connecting-real-services.md). |
| **Google OAuth and the YouTube Data API** | In Google Cloud Console: enable *YouTube Data API v3*. Configure the OAuth consent screen and add yourself as a test user. Create an *OAuth client ID* of type **Web application** with redirect URI `{API_URL}/api/integrations/youtube/callback`. Put the ID and secret in `.env`, restart, then use *Integrations → YouTube → Connect* and confirm the channel. Scopes: `youtube.upload` and `youtube.readonly`. **Unverified API projects can only upload private videos** until Google's audit is passed. Uploads consume a large share of the default daily quota; check the current costs in Google's quota calculator. |
| **Storage** | `STORAGE_PROVIDER=local` (default `./storage`) or `s3`, with `STORAGE_BUCKET`, `S3_REGION`, `S3_ENDPOINT` (for R2, MinIO, or GCS through HMAC keys) and the access keys. |

**Costs:** the app never hard-codes prices. Admins enter their own per-unit prices and a "last verified" date in *Settings → Pricing*, and every estimate is labelled as an estimate. Budgets (per execution, daily, monthly) stop paid nodes **before** they start.

## Demo mode

Demo mode is the default. In demo mode:

- Gemini, video generation, Google Text-to-Speech, Pexels, Pixabay and YouTube are simulated offline. **No external requests are made**, and the HTTP node is not sent either.
- Piper TTS, if selected, synthesises **real** speech locally (free, no network), so demo videos can have real narration.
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

See [docs/deployment.md](docs/deployment.md) for the full guide. Two topologies are supported:

1. **Single host with Docker Compose (recommended).** `docker compose --profile https up -d --build` with `DOMAIN` and `PUBLIC_URL=https://<DOMAIN>` in `.env` gives automatic HTTPS, or put your own TLS proxy in front of `web`. Frontend and API share one origin, so the `SameSite=Strict` session cookie works in every browser.
2. **Frontend on GitHub Pages, backend hosted separately.** `.github/workflows/pages.yml` builds the UI with the base path `/YT-Video-Gen/`, SPA deep-link fallback (`404.html`) and the API address from the repository variable `API_BASE_URL`, then deploys it to https://corvusre-dheeraj.github.io/YT-Video-Gen/. **A repository admin must set *Settings → Pages → Source* to "GitHub Actions"**; with "Deploy from a branch" GitHub shows this README instead of the app. The backend (Docker, HTTPS) needs `PUBLIC_FRONTEND_URL=https://corvusre-dheeraj.github.io/YT-Video-Gen` and `COOKIE_SAMESITE=none`. Browsers that block third-party cookies (Safari, Firefox strict mode) cannot keep a session in this topology.

Other points:

- Set strong random `AUTH_SECRET`, `ENCRYPTION_KEY` and `POSTGRES_PASSWORD`. Back up PostgreSQL and the `ENCRYPTION_KEY` together. Without the key, the credentials cannot be decrypted.
- New deployments start in demo mode with no active automations. Switch to real mode in *Settings → General* only when ready.
- Scale workers horizontally (`docker compose up -d --scale worker=3`). Rendering is CPU-heavy, so consider a dedicated `WORKER_QUEUES=render` worker. Use S3-compatible storage when API and worker run on different hosts.

**Prerequisites checklist:**

- [ ] PostgreSQL 15+ and Redis 6.2+ (`maxmemory-policy noeviction`) reachable from the API and the workers.
- [ ] Secrets set in the host's secret store, not in the image: `AUTH_SECRET`, `ENCRYPTION_KEY`, `DATABASE_URL`, `REDIS_URL`, `GOOGLE_CLIENT_SECRET`, `S3_*`.
- [ ] Migrations applied with `npx prisma migrate deploy`. The API container does this on start. Never run `migrate reset` against production.
- [ ] Google Cloud: YouTube Data API v3 enabled, OAuth consent screen configured, and the redirect URI `{API_URL}/api/integrations/youtube/callback` registered. Unverified projects can upload only private videos.
- [ ] `WIKIMEDIA_CONTACT` set if Wikimedia Commons is used.
- [ ] Piper: included in the Docker image (piper-tts 1.8.0 and `en_US-ljspeech-medium`). Without Docker: Python 3.11–3.14, then `npm run setup:piper`.
- [ ] FFmpeg and a TrueType font in the worker image. The provided Dockerfile installs both.
- [ ] After the first login: enter prices in *Settings → Pricing*, set budgets, add credentials and connect YouTube. Switch to real mode in *Settings → General* only when ready.

CI (`.github/workflows/ci.yml`) runs lint, format, typecheck, unit, integration, e2e and build on pushes to `main` and on pull requests. `.github/workflows/docker.yml` builds the images and smoke-tests the compose stack, and on `main` pushes the tested images to GHCR. `.github/workflows/pages.yml` publishes the static frontend to GitHub Pages. All run in demo mode with no secrets, and **none of them deploys the backend**.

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

- Live calls to Gemini, Wikimedia Commons, Piper and YouTube (private uploads) were verified. Google video generation, Google Text-to-Speech, Pexels and Pixabay were implemented from the official documentation but **not executed** with live credentials. The Pixabay path is exercised end to end in the integration tests against a stubbed network.
- The Automation page lists automations among the 100 most recently updated workflows. Daily video and cost limits are global, set in *Settings*.
- The Docker images and compose file were not built locally, because Docker was not available on the development machine.
- `QUEUE_DRIVER=inline` is single-process and meant for development only. Production requires Redis and BullMQ.
- Background music uses uploaded or licensed assets, or a generated demo tone. There is no music-generation provider.
- Pricing is entered manually. Estimates are not provider billing.
