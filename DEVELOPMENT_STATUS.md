# Development Status â€” AI Workflow Automation Studio

Last updated: 2026-12-15

## Summary

All 8 phases are implemented.

- **Demo mode is verified end to end** by automated tests: unit, integration and Playwright e2e. Rendering with FFmpeg is real.
- **Real-provider paths are implemented but unverified**, because no Gemini, Text-to-Speech, Pexels, Pixabay or YouTube credentials were provided.
- **Docker images and the CI workflow were written but not executed**, because no Docker engine or GitHub remote was available here.

## Environment (inspected)

| Tool | Status |
| --- | --- |
| Node.js 24.18 / npm 11.16 / Git 2.55 | installed |
| Docker / WSL | **not installed**: Docker files are provided but were not built locally |
| PostgreSQL | not installed. `npm run services:db` runs real PostgreSQL 17 via `embedded-postgres` (port 5433, data in `.local/pgdata`). Tests start their own instances on ports 5434 and 5435. |
| Redis | **not installed** (see B1). Development and tests use `QUEUE_DRIVER=inline`. |
| FFmpeg / FFprobe | not installed. The bundled `ffmpeg-static` / `ffprobe-static` binaries are used. |

## External blockers

| ID | Blocker | Action required by you |
| --- | --- | --- |
| B1 | Memurai (Redis for Windows) install via winget failed with MSI 1603, because it needs elevation | Run `winget install Memurai.MemuraiDeveloper` in an **elevated** terminal, set `QUEUE_DRIVER=bullmq` in `.env`, then run `npm run dev`. Alternatively install Docker Desktop and run `docker compose up`. |
| B2 | Gemini API key (also used for Google video generation) | Add it under Credentials â†’ Gemini and click **Test**. Then switch Settings â†’ Mode to REAL. Paid calls start only after you do this. |
| B3 | Google Cloud Text-to-Speech key, Pexels or Pixabay key (optional) | Add them under Credentials if you want stock footage or Google voices in real mode. Voiceover no longer needs a key: use Piper TTS (`npm run setup:piper`). |
| B4 | YouTube OAuth client | Create an OAuth client (type Web application) in Google Cloud Console with redirect URI `http://localhost:4000/api/integrations/youtube/callback`. Put the ID and secret in `.env`. Unverified apps can upload **private** videos only. |
| B5 | Docker engine and GitHub remote | Needed to verify `docker compose up --build` and the GitHub Actions workflow. |

## Phases

| # | Phase | Status |
| --- | --- | --- |
| 1 | Foundation: monorepo, shared types, Prisma schema, env, logging, security primitives | âœ… |
| 2 | Workflow engine: 19 node types, validation, planner, retries, schedules, conditions | âœ… |
| 3 | Providers: Gemini, Google video (Interactions API), Cloud TTS, Piper TTS (local), Pexels, Pixabay, YouTube (OAuth PKCE, resumable upload), storage. Each has a demo implementation. | âœ… code. Piper verified for real. Cloud calls unverified (B2â€“B4). |
| 4 | API and workers: REST/OpenAPI, auth/RBAC/CSRF, AES-256-GCM credentials, runtime, BullMQ and inline dispatchers, scheduler, SSE, FFmpeg pipeline | âœ… BullMQ path unverified (B1) |
| 5 | Web app: dark builder UI and all pages | âœ… |
| 6 | Tests: Vitest unit and integration (Supertest + embedded Postgres), Playwright e2e | âœ… |
| 7 | Ops: ESLint, Prettier, Dockerfiles, compose, nginx, GitHub Actions CI | âœ… written. Docker and CI not executed (B5). |
| 8 | Docs: README, CLAUDE.md, docs/* (architecture, database, workflow engine, node development, API, providers, deployment, troubleshooting) | âœ… |

## Verification results (executed on 2026-12-08)

| Check | Command | Result |
| --- | --- | --- |
| Type check | `npm run typecheck` (all 6 workspaces) | âœ… 0 errors |
| Lint | `npm run lint` | âœ… 0 problems |
| Formatting | `npm run format:check` | âœ… clean |
| Unit tests | `npm run test:unit` | âœ… 101/101 passed (includes editor layout, edge state, time-zone bucketing, the Pixabay adapter, and 19 Piper tests: voice-id validation, argument building, env stripping, stderr sanitising, WAV parsing, timeout/cancel/failure of the subprocess, semaphore, catalogue paths, preview limits) |
| Integration tests | `npm run test:integration` | âœ… 40/40 passed: auth, RBAC, CSRF, workflows, credentials, prompts, OAuth state, executions, cancel and retry, approval, upload retry and reconciliation, preview and download, dashboard video counts; Pixabay credential CRUD/test, automated-use policy and a stubbed real-mode run; 8 Piper tests (status/voices/roles, test and preview endpoints, full pipeline with $0 usage, missing voice fails without fallback, Google TTS still works) |
| E2E tests | `npm run test:e2e` | âœ… 9/9 passed: the previous 7 plus "Piper TTS: test, preview, select in the Voiceover node, save, run and reload" and "Piper TTS: clear guidance when Piper is not installed" (both use a fake Piper runtime) |
| Piper smoke test | `npm run test:piper` | âœ… real synthesis with piper-tts 1.8.0: 8.65 s of audio in 2.85 s, 22,050 Hz mono 16-bit, validated with FFprobe |
| Production build | `npm run build` | âœ… api (tsup) and web (vite). The built `dist/server.js` was started and `/api/system/health` returned `ok`. |
| Docker build | `docker compose build` | â¸ not run (B5) |

### UI/UX update (2026-12-08)

- Builder: larger n8n-style nodes (240px) with status badges, durations, progress and an approval-required state; orthogonal rounded edges coloured by run state and animated while running; a select-to-delete edge button; viewport-aware "Tidy up" layout (Shift+T); a zoom toolbar (âˆ’/%/+, fit Shift+1); a minimap toggle (M); a full-screen canvas (F, Esc); a run status pill; a tabbed config panel (Parameters, Settings, Output).
- Refined light and dark themes, cards, stat tiles and charts. The Overview and app shell are responsive down to mobile width.
- Fixed inconsistent video counts: the Overview tile, demo hint and trend now all count completed renders only, with rendering and failed renders reported separately. Trends bucket by the browser's time zone (`?tz=`) instead of UTC days.
- Existing stored workflow layouts are not modified automatically. They are tidied on open only if nodes overlap, and that change is not saved.

### Pixabay stock media (2026-12-08)

- New credential type **Pixabay API**. It is saved, edited, deleted and tested under Credentials, and listed on Integrations.
- New Video Generation providers: **Licensed stock video (Pixabay)** and **Image-based video (Pixabay photos)**. The builder lists only credentials of the matching type. Validation now checks the credential per provider (`credentialSpecFor`).
- **Search and selection:** queries come from Gemini's scene `visualPrompt`. Full HD and orientation-matched footage is preferred, with a photo fallback.
- **API rules:**
  - A 24-hour database response cache (`ProviderResponseCache`, migration `20261208124857_provider_response_cache`).
  - A per-key rate limiter at 90% of 100 requests/minute, and a per-run request cap.
  - Downloads are host-pinned, size-capped, checked with FFprobe and kept in a storage cache.
  - Attribution is recorded in assets, logs and video sources.
- **Unattended use:** scheduled and webhook runs do not use Pixabay until an admin records Pixabay's permission (Settings â†’ General â†’ Stock media usage policy, off by default).
- API docs were verified on 2026-12-08 from the 2026-12-02 archived copy of pixabay.com/api/docs, because the live page blocks automated fetches.
- **Not yet verified with a live key**, because no Pixabay key was provided. The full code path is covered by tests against a stubbed network.

### Piper TTS, free local voiceover (2026-12-08)

- **Provider:** "Piper TTS â€” Free / Local" on the Voiceover node (`provider: 'piper'`). It needs no API key, no billing and no internet during synthesis, and it runs in demo mode too. There is no credential and no fallback to a paid provider. Guide: [docs/piper-tts-setup.md](docs/piper-tts-setup.md).
- **Install:** `npm run setup:piper` installs piper-tts **1.8.0** into `.local/piper/venv` (Python 3.14.7, onnxruntime 1.32.0) and the voice `en_US-ljspeech-medium` (public domain, MD5-verified) into `.local/piper/models`. Both folders are git-ignored.
  - **Why 1.8.0:** Windows Smart App Control (on) blocks the unsigned `espeakbridge.pyd` of 1.9.0, 1.7.0, 1.6.1 and 1.5.0. 1.8.0 loads. No security settings were changed.
- **Backend:**
  - `PiperService`: `spawn` without a shell, text on stdin, minimal child env, timeout and cancellation, a concurrency semaphore, and WAV validation.
  - The handler synthesises each scene, normalises loudness, converts to 48 kHz stereo, measures durations and caches by content hash. It records `ApiUsage` at $0.
  - Endpoints `/api/integrations/piper/{status,voices,test,preview}`, plus admin voice install and remove from huggingface.co/rhasspy/piper-voices only, with size and MD5 checks.
  - No DB migration; the test status is stored in `SystemConfig` key `piperTest`.
- **UI:**
  - An Integrations card showing status, version, voices, last test and four actions.
  - A Voiceover node panel with voice select, speed, pause, volume, loudness, Test voice and Preview voice.
  - A voices dialog showing licences and admin install/remove.
- **Verified for real on this machine (dev API, demo mode):**
  - A 16:9 run with 3 scenes: voice 2.98 + 4.53 + 2.47 s. The final MP4 is 1920Ã—1080 H.264 + AAC 48 kHz stereo, 11.04 s, mean âˆ’21.8 dB, with no long silences.
  - SRT cues follow the measured durations.
  - The 9:16 run (1080Ã—1920) reused the cached narration.
  - Both MP4s and the preview WAV play in Edge.
  - No paid calls and no YouTube upload.
  - The temporary workflows "[TEMP] Piper E2E 16:9 / 9:16" were left in the dev DB. The user's workflows were not modified.
- **Limitations:**
  - Subtitles are timed per scene and split proportionally, not word-aligned.
  - The concurrency limit is per API/worker process.
  - Only English (`en_US-ljspeech-medium`) is installed and verified. Hindi and Telugu voices exist in the catalogue but were **not** verified.
  - lessac, ryan, amy and alan are not cleared for commercial use.
  - The Docker image does not include Piper (unverified).

### Local Stock Media Library (2026-12-14)

- **Why:** Pexels paused new API keys, and Pixabay restricts automated requests. This provider lets scheduled runs build real videos from the user's own licensed uploads, with no stock API call. Guide: [docs/media-library.md](docs/media-library.md).
- **DB:**
  - Additive migration `20261214140000_media_library_metadata` adds `MediaAsset.title/description/category/tags` and an `(ownerId, source)` index. It was applied with `prisma migrate deploy`, and `migrate diff` shows no drift.
  - A JSON backup of the dev DB was taken first: `.local/backups/db-2026-12-14T14-06-14-220Z`.
- **Backend:**
  - `/api/media-library` supports list, summary, upload, edit, stream and delete. It is owner-scoped, audited, and writes need EDITOR.
  - Uploads are checked by content sniffing, FFprobe limits and SHA-256 de-duplication, and a licence is required.
  - `video.generate` provider `local_library` handles keyword selection, recent-use variety, FFmpeg trim/loop/scale/crop to 1920Ã—1080 or 1080Ã—1920, and licence and attribution in sources.
  - `validateWorkflow` errors with `MEDIA_LIBRARY_EMPTY` and warns with `MEDIA_LIBRARY_SMALL`. It is enforced in `createExecution`, so a scheduled run with an empty library is recorded FAILED before any node runs.
- **UI:**
  - Settings â†’ Media library has upload with metadata, search and filters, preview, edit and delete.
  - The Video Generation node panel shows readiness and warnings.
- **Verified by tests (demo mode, no network):**
  - Real 1080p MP4s for 16:9 and 9:16.
  - Strict-match failure.
  - A 10-minute schedule fired by the scheduler without manual action.
  - An overlapping run SKIPPED, no duplicate slot, and exactly one simulated private upload per video.
  - Zero outgoing HTTP requests.
- **Not verified:**
  - A real-mode run (real Gemini plus a real YouTube upload). It needs the user's approval.
  - Selection quality on real footage. Matching is keyword based, not visual.
- **Dev environment note:** the dev DB is in REAL mode (switched by the user). The active workflow uses `pixabay_video`, so its 10-minute scheduled runs fail by design (Pixabay automated-use policy) after a real Gemini call. Switching it to `local_library` needs the user's go-ahead.
- **Checks run on 2026-12-14:**

  | Check | Result |
  | --- | --- |
  | typecheck | âœ… |
  | lint | âœ… |
  | format:check | âœ… |
  | unit | âœ… 118/118 (17 new library tests) |
  | integration | âœ… 57/57 (10 new library tests) |
  | e2e | âœ… 10/10 (1 new: upload, tag, search, select in the node, delete) |
  | build | âœ… |

### Cancellation and stale-execution recovery (2026-12-14)

- **Incident:** a real-mode manual run (`cmxnfgyeu001w3rj06jcicdoj`) left its YouTube Upload node RUNNING at 0% from 15:33 UTC.
  - The dev PostgreSQL on :5433 became unreachable 2 s after the resumable session was created. The token lookup and the error handler's writes failed, and the in-process job died.
  - Cancel only set `cancelRequested`, which no live worker read. Recovery treated a RUNNING node as dead only after its full timeout (2 h for YouTube), and requeued it without checking the retry limit.
  - The execution kept the workflow lock, so scheduled runs were skipped.
- **Fix:**
  - **Heartbeat:** running nodes refresh their row every 20 s (`NODE_HEARTBEAT_MS`). A RUNNING node not refreshed for 2 min (`STALE_NODE_MS`) and not owned by this process is orphaned.
  - **Cancel:** aborts this process's `AbortController`s immediately (in-flight YouTube requests included) and closes orphaned nodes at once. It always ends CANCELLED and releases the lock.
  - **Recovery:** runs every 60 s and at startup.
    - Cancelled executions with orphaned nodes are finished as CANCELLED.
    - Other orphaned nodes are resumed within the node's `retry.maxAttempts`, or failed when the attempts are used up.
  - **Upload records:** uploads interrupted while UPLOADING become UNCERTAIN, and their encrypted session is kept, so a retry asks YouTube first and never uploads twice.
  - **YouTube client:** session creation and status queries take the cancel signal, and the per-chunk timeout is configurable (`chunkTimeoutMs`, default 300 s; a stalled chunk becomes a retryable `timeout`).
- **Dev environment:**
  - Automatic scheduling was paused by deactivating "Demo: AI Video to YouTube (every 6 hours)" (audited; resume with **Activate**).
  - The stuck execution was closed as CANCELLED by the startup recovery sweep (no YouTube request). Its upload row is UNCERTAIN with the session kept.
- **Tests:** `tests/unit/youtube-upload.test.ts` (5) and `tests/integration/cancellation.test.ts` (5: hung node, orphaned upload cancel plus reconciling retry, restart recovery resume, live heartbeat untouched, scheduler recovery with bounded retries).

  | Check (2026-12-14) | Result |
  | --- | --- |
  | typecheck, lint, format:check | âœ… |
  | unit | âœ… 123/123 |
  | integration | âœ… 62/62 |
  | e2e | âœ… 10/10 |
  | build | âœ… |

### Wikimedia Commons free stock media (2026-12-15)

- **New provider** "Wikimedia Commons (Free Stock Media)" on Video Generation (`provider: 'wikimedia'`). It needs no key or credential. Docs: [docs/wikimedia-commons.md](docs/wikimedia-commons.md).
  - Adapter `packages/provider-adapters/src/wikimedia.ts`, verified 2026-12-15 against API:Etiquette, the robot policy and the live API. Handler `wikimediaClips` in `apps/api/src/engine/handlers/video.ts`.
  - **Search:** videos are searched first and ranked by relevance to Gemini's scene keywords (new optional `searchKeywords` on scenes; the schema is lenient, so old content stays valid), resolution, orientation and variety. A file is avoided if it was used in this run or the last 5 runs.
  - **Photo fallback:** CC0, PD or CC BY photos are pre-rendered with an eased zoom or pan.
  - **Conversion:** WebM, Ogg, MOV and MP4 are converted to H.264 at 1920x1080 or 1080x1920 with FFmpeg.
  - **Licences:** only PD, CC0 and CC BY are accepted. SA, NC, ND, GFDL, multi-licensed, contradictory and unclear files are rejected and logged.
  - **Credits:** creator, licence and link, source page and the modifications go into `visuals.descriptionCredits`. The YouTube Upload node appends them to the description; they are never truncated, and the description is shortened instead. The rendered video's description includes them too.
  - **Etiquette:** a process-wide serial API gate (â‰¥0.5 s apart; a 5 s pause after slow responses), `maxlag=5`, and Retry-After on 429/503/maxlag/ratelimited.
  - **Caching and limits:** a 24 h response cache, a storage file cache, a per-run request cap, and downloads capped at 2 concurrent and 20 Mbps with host pinning.
  - **Failures and cancellation:** cancel aborts in-flight requests. There is no demo fallback in real mode: the node fails with `not_found`.
- **Configuration:** `WIKIMEDIA_CONTACT` in `.env`, needed for the policy-mandated User-Agent. Without it, real-mode validation reports `WIKIMEDIA_CONTACT_MISSING`. The Integrations page shows a status card, and the node panel shows notes.
- **Bug fixed along the way:** `ExecutionRuntime.finalize()` set the terminal status before releasing the `ExecutionLock` (4 writes later). Under load, a reader could see CANCELLED while the lock was still held, which made `cancellation.test.ts` fail intermittently in the full suite. The status, node cleanup and lock release are now one transaction.
- **Tests:**
  - `tests/unit/wikimedia.test.ts` (47) and `tests/unit/youtube-credits.test.ts` (2).
  - `tests/integration/wikimedia.test.ts` (5): setup and validation, demo mode makes no request, a real-mode stubbed run (video preferred, BY-SA rejected, photos animated, WebMâ†’H.264 1920x1080, credits, cache, User-Agent, $0 usage), nothing found â†’ FAILED without a demo fallback, and prompt cancel.
  - One e2e test.
  - No request was sent to Wikimedia during development.

  | Check (2026-12-15) | Result |
  | --- | --- |
  | typecheck, lint, format:check | âœ… |
  | unit | âœ… 172/172 |
  | integration | âœ… 67/67 |
  | e2e | âœ… 11/11 |
  | build | âœ… |

- **Prepared, not started:** workflow `cmxoxoxhg000f3rrog4440faz` "[TEST] Wikimedia Commons - every 10 min (YouTube private)", created in the dev DB as **DRAFT**.
  - It copies the existing pipeline with these changes: every 10 min, 30 s videos, Wikimedia provider, Approval **on**, YouTube **private**.
  - Next steps:
    1. The user sets `WIKIMEDIA_CONTACT` and restarts the API.
    2. Do one manual run.
    3. Activate only with the user's explicit approval.
  - Meanwhile the original "Demo: AI Video to YouTube (every 6 hours)" was re-activated by the user (real mode, `pixabay_video`). Its scheduled runs fail at Video Generation because of the Pixabay automated-use policy, after Gemini has already run.

### Wikimedia Commons "search too busy" fix (2026-12-16)

- **Symptom.** Scheduled run `cmxq4541l000d3r28wit1ismj` (and earlier `cmxoyivzb…`) failed at Video Generation with `Wikimedia Commons API error cirrussearch-too-busy-error: Search is currently too busy` after 3 attempts. Gemini had succeeded each time.
- **Root cause.** The adapter treated `cirrussearch-too-busy-error` as a generic `provider` error, so the engine's short backoff applied (about 1–3 s). Each node attempt restarted every search, sending up to 6 per scene. There was no process-wide pause, no fallback, and no way to wait longer: the delay lived only in memory, and `recover()` re-ran PENDING nodes after 2 minutes. Attempt 3 had already found scene 1, but it threw that work away on the next busy answer.
- **Fix:**
  - **Adapter:**
    - Transient answers are retried with jittered exponential backoff that respects Retry-After: busy, maxlag, ratelimited, 429/502/503/504 and network errors.
    - After that, a 5-minute circuit breaker stops new searches; cached answers are still served.
  - **Fewer searches:** simplified keywords, at most 2 video phrases and 1 photo phrase per scene, no phrase searched twice in a run, a run-level file pool, and a stricter Gemini keyword description.
  - **Fallback chain:** cached answers, then earlier licensed Commons clips, then the Local Library (new option `wikimediaFallback`, default library). Photos get zoom/pan, and credits are kept (generic `Media credits:` header; each line names its source).
  - **Deferral:** with no media at all, the run waits for `wikimediaRetryDelayMinutes` (default 15) and keeps the Gemini output.
  - **Engine:** durable `retryAt`/`statusDetail` (additive migration `20261216120000_node_retry_schedule`). Recovery respects `retryAt`, early duplicate jobs are ignored, and a retry that would pass the execution limit fails clearly. Video Generation now has 4 attempts.
  - **UI statuses:** Retrying, Waiting for provider, Using fallback media, Succeeded · fallback media.
- **Tests:**
  - Unit: simulated busy, maxlag, ratelimited, 429/502/503/504 and network responses; backoff bounds; circuit breaker; keyword simplification.
  - Integration (5 new): library fallback, deferral and then resume without Gemini, a busy spell ridden out in-node, cached-results fallback, reuse of earlier clips.
  - E2E: the fallback option is shown.

  | Check (2026-12-16) | Result |
  | --- | --- |
  | typecheck, lint, format:check, prisma validate | ✅ |
  | unit | ✅ 186/186 |
  | integration | ✅ 72/72 |
  | e2e | ✅ 11/11 |
  | build | ✅ |
  | live Commons check (2 searches, no download, no upload) | ✅ video 15 files (12 licence-OK), image 15 files (4 licence-OK) |

- **Controlled real-mode test (2026-12-16, authorised by the user; private uploads only):**

  | Execution | Trigger | Result | Duration | YouTube (private) |
  | --- | --- | --- | --- | --- |
  | `cmxq63954000l3rpwa5m81uqs` | RETRY of `cmxq4541l` (Gemini reused) | SUCCESS | 164 s | `AmCywcGwccM` |
  | `cmxq6gtp6000p3r5s63qobtlu` | SCHEDULE 13:40Z | SUCCESS | 587 s (video node 518 s) | `Gh69M7mJUls` |
  | `cmxq6tovf005j3r5sbxmqbocv` | SCHEDULE 13:50Z | FAILED: Gemini HTTP 503 "high demand", 3 attempts in 9 s | 9 s | — |

  - Commons was busy during each successful run. Backoff and the circuit breaker handled it, and later scenes used files already found.
  - All media: real Commons videos (CC0, CC BY 3.0/4.0, PD), 4 credit lines per description. Videos are 1920x1080 H.264/AAC and decode cleanly.
  - No duplicate uploads, overlaps or leftover locks. The workflow was set back to INACTIVE (schedule "Every 10 minutes", disabled).
  - Known issues:
    - The custom thumbnail is refused by YouTube (403; the channel is not verified for custom thumbnails).
    - The Gemini node's short retry backoff loses runs to 503 spikes.
    - Commons relevance is sometimes weak.
    - Run time is close to a 10-minute interval because of large source downloads.

### Gemini HTTP 503 "high demand" recovery (2026-12-16)

- **Symptom.** Scheduled runs (`cmxq6tovf…` 13:50Z, `cmxq7ctfj…` 14:05Z) and two manual runs failed at Google Gemini after 8–19 s: `HTTP 503 UNAVAILABLE — This model is currently experiencing high demand`.
- **Root cause.** The node retried in-process with 2–30 s backoff (`maxRetries` 2), so all 3 tries landed inside one demand spike. It never tried another model, and the wait was not persisted.
- **Fix:**
  - **Adapter** (`classifyGeminiError`):
    - Gemini's JSON error body is turned into a readable message.
    - 503, 500 and 502 → `provider`; 504 and 408 → `timeout`; a network failure → `network`. All of these are transient.
    - A per-minute 429 → `rate_limit`, with RetryInfo `retryDelay` used as Retry-After.
    - A per-day 429 (QuotaFailure `…PerDay…`) → `quota`, which is not waited for.
    - 404 → `not_found`.
    - `listModels()` (models.list) was added.
  - **Model fallback:** each attempt tries the primary model, then each fallback model once.
    - Fallbacks must be in `GEMINI_FREE_TIER_MODELS`, which is verified against the official pricing page on 2026-12-16: 3.5 Flash-Lite, 3.6 Flash, 3.8 Flash and 4 Hydrogen. 4 Neon and 4 Carbon are paid-only and are rejected by the config schema.
    - Fallbacks must also be available to the key: model discovery is cached for 24 h per credential.
    - The UI shows "Using fallback model". Usage records name the model.
  - **Durable waits:**
    - When every model is unavailable, the attempt ends and the runtime persists `retryAt`.
    - Quick retries come first: about 30, 60, 120 and 240 s, ±20 % jitter, Retry-After wins ("Retrying Gemini").
    - Then 15-minute deferrals follow ("Waiting for provider"; the execution is WAITING_FOR_PROVIDER), up to `maxWaitMinutes` (default 60). The run then fails with a clear message.
    - `NodeDefinition.retryFromConfig` and `retryPolicyFor()` make the runtime and `recover()` use the configured attempt limit. Recovery resumes after a restart.
  - **Other safeguards:**
    - Optional `maxRequestsPerDay`, counted from midnight Pacific. The budget is checked before every model call.
    - A validation warning when `maxWaitMinutes` ≥ the execution limit.
    - New route `POST /api/integrations/gemini/models`. Without `refresh` it reads the cache only.
    - The workflow lock stays held while waiting, so there are no overlapping runs. The script is generated once, and uploads stay deduplicated.
- **Tests (all executed 2026-12-16):**

  | Check | Result |
  | --- | --- |
  | typecheck, lint, format:check, prisma validate | ✅ |
  | unit | ✅ 201/201 (15 new) |
  | integration | ✅ 82/82 (10 new; simulated 503 / 500 / 504 / 429 / network responses through the real SDK) |
  | e2e | ✅ 12/12 (1 new) |
  | build | ✅ |
  | live models.list with the user's key (free, no tokens) | ✅ 27 text models; all 4 verified free-tier models available |

- **User's workflow:** left INACTIVE.
  - Its saved Gemini config still has `maxRetries: 2`, which gives quick retries of 30 and 60 s, then 15-minute waits. Set it to 4 for the full 30/60/120/240 s sequence.
  - Fallbacks use the new default (3.6 Flash, then 3.5 Flash-Lite).
  - The manual run `cmxq7mlxr…`, started by the user, succeeded at 14:17Z with private upload `3ZM7eNII3_o`.

### AI Video Studio UI (2026-12-18)

A simpler product layer on the existing backend. Details are in [docs/studio-ui.md](docs/studio-ui.md).

- **Navigation and theme:**
  - Light theme by default, using the spec palette; dark mode remains available.
  - Grouped sidebar: Studio, Advanced, Workspace.
  - A "Create video" topbar button for editors.
  - New routes `/create`, `/automation` and `/media-library`.
- **Create Video:**
  - A form for details, AI (free-tier fallbacks under Advanced), visuals, Piper voice with preview, finishing, YouTube (default Private plus approval) and cost.
  - Save draft, Generate (a real execution through the existing API), Save as automation (saved paused) and Cancel.
  - A live 11-stage progress view.
- **Automation:**
  - Schedule presets and custom intervals, next and last run.
  - Activate (with a confirmation, typed for public uploads), pause, run now, cancel the current run, and edit.
  - The backend scheduler only.
- **My Videos, Executions, Integrations:**
  - My Videos: grid and list views, media source and visibility.
  - Executions: failed step, retries and actions.
  - Integrations: FFmpeg and Local Library cards with backend-verified status.
- **Backend:** additive list fields only (`studio`, `hasSchedule`, `scheduleTrigger`, `publicUpload`, `retryCount`, `failedNodeType`), plus `definition` in the PUT response. There is no migration.
- **Tests (all executed 2026-12-18):**

  | Check | Result |
  | --- | --- |
  | typecheck, lint, format:check | ✅ |
  | unit | ✅ 214/214 (13 new) |
  | integration | ✅ 86/86 (4 new) |
  | e2e | ✅ 15/15 (3 new). One earlier run had a flaky failure in the existing drag-to-connect builder test, which passed on re-run. |
  | build | ✅ |

- **Observed, not changed:**
  - The user's workflow `cmxdlewrf…` has been **ACTIVE** (every 6 hours, Asia/Kolkata) since 2026-12-16 14:51Z.
  - A scheduled run at 14:45Z made a real private upload.
  - The next run was due 2026-12-18 18:30Z.
  - It was left as found. Pause it on the Automation page if it should not run.

No test consumes paid API credits. All of them run in demo mode, without provider credentials.

### Containerization and GitHub Pages frontend (2026-12-19)

- **GitHub Pages showed README.md** because Pages was in legacy mode ("Deploy from a branch", `main` /). Fix: `.github/workflows/pages.yml` builds `apps/web` with `VITE_BASE_PATH=/<repo>/`, router `basename` from `import.meta.env.BASE_URL`, `404.html` SPA fallback, `.nojekyll`, no source maps, and deploys with `actions/deploy-pages`.
  - **Owner action needed (admin only):** Settings → Pages → Source → **GitHub Actions**. The collaborator account cannot change it.
  - The API address comes from the repository variable `API_BASE_URL` (`VITE_API_BASE_URL`). Without it the login page shows "Backend not configured" (`BACKEND_CONFIGURED`) and no API request is made.
- Frontend URL handling: `apps/web/src/lib/config.ts` (`API_ROOT`, `apiUrl()`, `appUrl()`, `ROUTER_BASENAME`). All `/api/...` links (media, downloads, SSE, docs) go through `apiUrl`. Default build (base `/`, no API URL) behaves exactly as before.
- Backend cross-site option (opt-in; defaults unchanged): `COOKIE_SAMESITE` (strict | lax | none; none forces Secure and needs an https `API_URL` in production), `CORS_ORIGINS`, `allowedOrigins()` shared by CORS and CSRF, CORP `cross-origin` only with `none`, OAuth callback redirects to `frontendBase()` (keeps the `/YT-Video-Gen` path).
- Docker: Piper 1.8.0 + `en_US-ljspeech-medium` (size/MD5 verified by `docker/fetch-piper-voices.py`) installed in the API/worker image; compose pins container paths over `.env` values, `DEMO_MODE` default true, `PUBLIC_URL`/`PUBLIC_FRONTEND_URL`, worker heartbeat healthcheck, web `/healthz`, `piper-voices` volume, optional Caddy `https` profile. `.github/workflows/docker.yml` builds, runs a compose smoke test (incl. real Piper synthesis) and pushes to GHCR on `main`.
- Verified locally (2026-12-19): typecheck, lint, format ✅; unit 222/222 ✅ (new `tests/unit/deployment.test.ts`); integration 92/92 ✅ (new `tests/integration/deployment.test.ts`: preflight, SameSite=None cookie, foreign origin rejected, default stays Strict); e2e 15/15 ✅; build ✅.
  - Pages build emulated locally under `/YT-Video-Gen/` with Playwright: assets load, deep links work, notice shown with no API URL; with an isolated demo API on another site (localhost vs 127.0.0.1) sign-in, reloads of deep links and the `SameSite=None; Secure; HttpOnly` cookie work.
  - **Docker was not run locally** (no engine on this machine). The Docker workflow on GitHub is the verification; see its run for the result.
- Not verified: a real hosted backend (no host or domain chosen yet), Safari/Firefox-strict behaviour with third-party cookies (expected to fail in the Pages topology; recommend the single-host topology).

## Acceptance criteria

Legend:

- **Passed**: verified by an executed automated test or a run.
- **Passed (demo)**: verified with simulated providers only.
- **Blocked**: needs external credentials or services.
- **Pending verification**: implemented, not yet verified.

| AC | Criterion | Implemented | Tested | Result |
| --- | --- | --- | --- | --- |
| AC-01 | Admin can create a visual workflow | âœ… | integration (create, validate, update, duplicate, import/export) and e2e (builder) | **Passed** |
| AC-02 | Configure and connect Gemini and YouTube accounts with valid credentials | âœ… | integration: encrypted credential CRUD, OAuth state rejection | **Blocked** by B2 and B4. Live connection not performed. |
| AC-03 | Admin can configure a video-generation prompt | âœ… | integration (templates, variables, topic preview) and e2e (edit prompt node) | **Passed** |
| AC-04 | Workflow executes automatically every six hours by default | âœ… | unit (`0 */6 * * *`, timezone, next runs) and integration (activation creates a schedule) | **Pending verification**: no live 6-hour firing observed |
| AC-05 | Gemini generates validated structured video content | âœ… | unit (schema validation, fenced JSON, rejection cases) | **Passed (demo)**. Real Gemini **blocked** by B2. |
| AC-06 | System generates and renders a complete video | âœ… | integration and e2e (FFmpeg MP4 with voice, subtitles, music, thumbnail) | **Passed (demo)**: real rendering with simulated clips. Real video generation blocked by B2. |
| AC-07 | Video can be uploaded automatically to an authorised YouTube channel | âœ… | integration (simulated upload path) | **Blocked** by B4. Not passed: simulated only. |
| AC-08 | Video metadata is populated automatically | âœ… | demo run: title, description and tags from Gemini content | **Passed (demo)**. On YouTube: blocked by B4. |
| AC-09 | Execution history and errors are recorded | âœ… | integration (node I/O, logs, status) | **Passed** |
| AC-10 | Failed executions can be retried without duplicating uploads | âœ… | integration: checkpoint retry, `network_error` and `response_lost` give exactly 1 upload | **Passed (demo)**. Real YouTube reconciliation pending B4. |
| AC-11 | Admin can pause and resume automation | âœ… | integration (activate and deactivate) | **Passed** |
| AC-12 | Admin can view published video URLs | âœ… (Published page, video detail) | e2e asserts that no fake URL is shown for demo uploads | **Blocked** by B4: needs a real upload |
| AC-13 | Editor supports adding, removing and connecting nodes | âœ… | e2e: add from the palette, drag to connect handles, execute, delete with the keyboard | **Passed** |
| AC-14 | Scheduling continues independently of the browser | âœ… (BullMQ repeatable jobs in the worker; DB poller in inline mode) | â€” | **Pending verification**: BullMQ needs Redis (B1) |
| AC-15 | API credentials are stored securely | âœ… | unit (AES-GCM tamper, AAD, key checks) and integration (secret never in responses, DB rows, exports or audit) | **Passed** |
| AC-16 | Demo mode works without paid API credentials | âœ… | integration and e2e | **Passed** |
| AC-17 | Real-time execution status is displayed | âœ… | e2e (live node statuses over SSE until every node is SUCCESS) | **Passed** |
| AC-18 | Generated videos can be previewed and downloaded | âœ… | integration (preview `video/mp4`, download as attachment) and e2e (video player) | **Passed** |
| AC-19 | Estimated generation costs are tracked | âœ… | unit (estimates, budgets). Usage rows are recorded per node. | **Passed**. Estimates are 0 until an admin enters prices; no hard-coded pricing. |
| AC-20 | Project can be installed and started with documented commands | âœ… | Quick-start commands run on this machine | **Passed** for the no-Docker path. Docker path pending B5. |

## How to run

```powershell
npm.cmd install
npm.cmd run check:env          # creates .env with random dev secrets
# set QUEUE_DRIVER=inline in .env while Redis is unavailable
npm.cmd run services:db        # terminal 1: embedded PostgreSQL
npm.cmd run db:deploy
npm.cmd run dev:api            # terminal 2: API (+ inline worker)
npm.cmd run dev:web            # terminal 3: http://localhost:5173
```

## Next steps (in priority order)

1. Resolve B1 (Redis), then run `npm run dev` with `QUEUE_DRIVER=bullmq` and watch a scheduled run fire (AC-04, AC-14).
2. With B2: test the Gemini credential, run one real execution with a low budget, and check structured output and video generation (AC-02, AC-05, AC-06).
3. With B4: connect the channel and run a **private** real upload. Verify the URL appears (AC-07, AC-08, AC-12) and that retry reconciliation works against YouTube (AC-10).
4. With B5: `docker compose up --build`, push to GitHub, and confirm CI passes.
