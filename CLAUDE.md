# CLAUDE.md — AI Workflow Automation Studio

Guidance for future Claude Code sessions in this repository. Read [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) first for current progress, blockers and acceptance status.

## Architecture (one screen)

- npm workspaces monorepo. Internal packages export **TypeScript source**. There is no build step for packages: tsx, Vite and Vitest consume `.ts` directly, and tsup bundles them into the API (`noExternal: [/^@studio\//]`).
- `packages/shared`: Zod schemas and types for workflows and video content, the error taxonomy (`StudioError.kind` decides retryability), redaction, cost math and template variables.
- `packages/node-registry`: one `NodeDefinition` per node type, covering config schema, UI fields, provides/requires, queue, retry policy, credential and billable flag. **The single source of truth shared by UI and backend.**
- `packages/workflow-engine`: pure functions for `validateWorkflow`, `createPlan`/`nextActions`/`buildNodeInput`, retry, schedule and subtitles. Keep it free of I/O.
- `packages/provider-adapters`: Gemini (`@google/genai` `models.generateContent`), Google video (`interactions.create/get/cancel`), Cloud TTS REST, Piper (local TTS subprocess, voice catalogue, WAV validation), Pexels, Pixabay (24-hour DB response cache, per-key rate limiter, host-pinned downloads), YouTube (OAuth PKCE and resumable upload), and storage. Each adapter has a demo counterpart.
- `apps/api`:
  - Express 5 routes, `engine/runtime.ts` (ExecutionRuntime: create, start, advance, retry, cancel, approval, recovery) and `engine/handlers/*` (one handler per node type, checked by `assertHandlersComplete`).
  - `queues/dispatcher.ts` (BullDispatcher or InlineDispatcher), `scheduler/`, `media/` (FFmpeg), `security/` and `services/`.
- `apps/web`:
  - React 19, React Router 7, TanStack Query and Zustand. `src/editor/*` is the React Flow builder; its store holds undo/redo history and run states. `src/pages/*` are the routes.
  - Styling uses CSS variables in `src/index.css`, mapped through Tailwind 4 `@theme inline`.

Execution model: the DB is the source of truth. Each node is one queue job. After a node finishes, `advance()` recomputes `nextActions` from the persisted node states, which makes it idempotent and restart-safe. Jobs are de-duplicated by job id. Workflow runs use an immutable `WorkflowVersion` snapshot.

## Commands (Windows: use `npm.cmd`/`npx.cmd`)

```bash
npm run services:db        # embedded PostgreSQL :5433 (dev); keep running
npm run db:deploy          # apply migrations   | npm run db:migrate -- --name x  (schema change)
npm run dev:api            # API :4000 (QUEUE_DRIVER=inline also runs jobs)
npm run dev:web            # Vite :5173
npm run dev                # api + worker + web (needs Redis, QUEUE_DRIVER=bullmq)
npm run typecheck          # all workspaces
npm run lint && npm run format:check
npm run test:unit          # fast, pure
npm run test:integration   # Supertest; own embedded Postgres on :5434 (or TEST_DATABASE_URL)
npm run test:e2e           # Playwright; own Postgres :5435, API :4100, web :5174
npm run build              # tsup (api) + vite (web)
npm run setup:piper        # local Piper TTS (idempotent; -- -Voices a,b) | npm run test:piper (real synthesis check)
```

## Coding conventions

- Strict TypeScript (`noUncheckedIndexedAccess`). No `any` unless unavoidable and justified. Validate every external input with Zod (`parse(schema, req.body)` in routes).
- Throw `StudioError(kind, message)` and pick `kind` carefully: only `network`, `timeout`, `rate_limit` and `provider` are retried. `uncertain` means "never blindly retry; reconcile".
- Business logic belongs in `services/` and `packages/*`, not in route handlers or React components.
- Never return new arrays or objects from Zustand selectors; it causes render loops.
- Charts use the `--chart-*` palette, validated for colour-vision deficiency, with a legend and a table view.
- Prettier (140 cols, single quotes) and ESLint must pass. Do not disable tests or rules to get green.

## Security rules (non-negotiable)

- Secrets never reach the frontend, logs, errors, node outputs or exports. Use `redact()`/`maskSecret()`. Credentials are AES-256-GCM encrypted (`Encryptor`) with an AAD of owner and provider.
- Never execute code from workflow configuration: no `eval`, `new Function` or `vm` (ESLint enforces this). Templates do path lookup only.
- The HTTP node goes through `safeFetch` (SSRF guard). Do not bypass it.
- Treat model output as untrusted data. It must not alter credentials, permissions or privacy.
- Demo mode makes **no** external requests. Simulated YouTube ids start with `demo_` and have no URL. Real mode must never fall back to simulated success silently.
- Default YouTube privacy is `private`. Real public publishing requires a typed confirmation in the UI.
- Do not commit `.env` or any key. Do not run paid API calls or real public uploads without the user's explicit approval. Tests must stay in demo mode.
- Do not hard-code provider prices. Pricing is admin-entered with a "last verified" date.
- Do not invent model ids, endpoints or SDK methods. Verify against official docs and note the verification date in a code comment.

## Important implementation decisions

- **Inline queue driver** exists for development and tests without Redis. Production requires BullMQ (enforced in env validation).
- **Approval** pauses the execution (`WAITING_FOR_APPROVAL`). The workflow's `ExecutionLock` stays held while waiting, so with overlap policy `skip`, scheduled runs are skipped until the approval is resolved.
- **Upload idempotency:** one `YouTubeUpload` row per generated video (unique). The resumable session URI is encrypted and stored. After a lost response, the outcome is `UNCERTAIN` and the next attempt reconciles by querying the session or channel before uploading again.
- **Cancellation and recovery:** a RUNNING node row is refreshed every 20 s by its worker (heartbeat). One not refreshed for 2 min and not owned by the current process is orphaned.
  - `cancel()` aborts local `AbortController`s at once and closes orphaned nodes, so an execution always reaches CANCELLED and releases its lock.
  - `recover()` runs every 60 s. It resumes orphaned nodes within `retry.maxAttempts` or fails them.
  - Interrupted uploads become UNCERTAIN and keep their session for reconciliation.
- **Retry of a failed execution** creates a new execution (`triggerType RETRY`) that reuses successful node outputs as checkpoints (`reusedFromId`).
- **Video generation** stores the provider operation id (`ProviderOperation`), so restarts resume polling instead of resubmitting paid requests.
- **Credential "Test" buttons** call the provider even in demo mode, but only when the user clicks them.
- **Pixabay** asks for human-initiated use: Pixabay searches run only in MANUAL/RETRY executions. SCHEDULE/WEBHOOK runs fail with a `permission` error unless an admin records Pixabay's permission (`SystemConfig` key `providerPolicy`). The API key is a URL query parameter, so never log request URLs.
- **Sessions** use an HS256-signed cookie that references a revocable DB `Session`.
- **Piper TTS** is the free, local voiceover provider (`provider: 'piper'` on `audio.voiceover`).
  - `npm run setup:piper` installs piper-tts **1.8.0** into `.local/piper/venv` and voices into `.local/piper/models`.
  - Do not bump to 1.9.0 blindly: Windows Smart App Control blocks its unsigned `espeakbridge.pyd`.
  - `AppContext.piper` (`services/piper.ts`) runs `python -m piper` with `spawn` (no shell, text on stdin, minimal env) behind a semaphore.
  - Piper runs in demo mode too, because it is local and free, and it never falls back to a paid provider.
  - Tests use `tests/fixtures/fake-piper.mjs` through `piper.useRuntimeForTests()`. `npm run test:piper` is the real smoke test.
  - The default voice `en_US-ljspeech-medium` is public domain. lessac, ryan, amy and alan are not commercial-safe. See docs/piper-tts-setup.md.

## Adding a node type

See [docs/node-development.md](docs/node-development.md). In short: add the definition in `packages/node-registry/src/definitions.ts`, register it in `NODE_DEFINITIONS`, add a handler in `apps/api/src/engine/handlers/` and map it in `NODE_HANDLERS`, then add an icon name and tests.

- **Local Stock Media Library** (`provider: 'local_library'` on `video.generate`) uses the owner's own uploads: `MediaAsset` with `source: 'library'` and the `title`/`description`/`category`/`tags` columns (migration `20261214140000_media_library_metadata`). Routes are in `/api/media-library`; selection is in `provider-adapters/src/local-library.ts`.
  - It needs no credential, makes no external request and runs in demo mode too.
  - `validateWorkflow` receives a library summary through `validationOptions()` and blocks runs on an empty library (`MEDIA_LIBRARY_EMPTY`). See docs/media-library.md.

- **Wikimedia Commons** (`provider: 'wikimedia'` on `video.generate`) is free stock media with no key. Adapter: `provider-adapters/src/wikimedia.ts` (verified 2026-12-15). Handler: `wikimediaClips`. See docs/wikimedia-commons.md.
  - It requires `WIKIMEDIA_CONTACT` in `.env` for the policy-mandated User-Agent. Never fill it with the user's email yourself. Validation reports `WIKIMEDIA_CONTACT_MISSING` in real mode.
  - Licences: only PD, CC0 and CC BY (`classifyLicense`); anything unclear is rejected. Credits flow through `visuals.descriptionCredits` → `appendMediaCredits` (YouTube description; the credits are never truncated).
  - A process-wide `WikimediaGate` sends serial API requests and honours Retry-After and maxlag; there are at most 2 downloads. The cache is `ProviderResponseCache` (24 h) plus `stock-cache/wikimedia/`. Photos are pre-rendered with `stillMotionFilter`.
  - Busy handling:
    - `cirrussearch-too-busy-error`, maxlag, ratelimited, 429/502/503/504 and network errors are transient: up to 4 retries with jittered backoff (`wikimediaBackoffMs`; Retry-After wins).
    - After that the gate opens a 5-minute circuit breaker (`markUnavailable`) and throws `rate_limit` with code `wikimedia_unavailable`. Never bypass it.
    - The handler then falls back: run pool → cached answers → earlier runs' Commons clips → the Local Library (`wikimediaFallback`).
    - With no media at all it throws `rate_limit` with code `wikimedia_deferred` and `retryAfterMs = wikimediaRetryDelayMinutes`.
    - Tests inject a private gate and short backoff through `wikimediaTestHooks`.
- **Delayed retries are durable.** `NodeExecution.retryAt`/`statusDetail` (migration `20261216120000_node_retry_schedule`):
  - On a retryable error `processNode` persists `retryAt`. `rate_limit` gives `waiting_for_provider` and sets the execution to WAITING_FOR_PROVIDER; other errors give `retrying`.
  - Early jobs are ignored. `recover()` re-enqueues a PENDING node only after `retryAt + 30 s`.
  - Handlers can call `ctx.setStatusDetail()`; `using_fallback` stays after success.
  - The UI maps these to Retrying / Waiting for provider / Fallback media.
  - Scheduled runs are allowed. Demo mode uses the demo renderer.
  - Gemini scenes may carry optional `searchKeywords` (lenient schema).
- **Gemini busy handling.** Details are in docs/providers.md.
  - The handler (`handlers/ai.ts`) never loops in-process. Each attempt tries the primary model, then each fallback once.
  - When every model is unavailable it throws `provider`/`GEMINI_RETRY` ("Retrying Gemini") or `rate_limit`/`GEMINI_DEFERRED` ("Waiting for provider"), with `retryAfterMs` taken from `geminiRetrySchedule()` (30/60/120/240 s, then `deferMinutes`, up to `maxWaitMinutes`). The runtime persists `retryAt`.
  - The attempt limit comes from `retryFromConfig` via `retryPolicyFor()`. Always use that helper, never `def.retry`, in runtime code.
  - Fallbacks must be in `GEMINI_FREE_TIER_MODELS` (verified 2026-12-16; re-verify before adding) and in the key's `models.list` (cached 24 h).
  - Never add a paid-only model as an automatic fallback.
- **Studio pages** (`/create`, `/automation`, `/videos`) edit normal workflows through the pure mapping in `node-registry/src/studio.ts`: `applyStudioConfig`, `readStudioConfig` and `automationInfo`. See docs/studio-ui.md.
  - Keep that mapping in step with node config schemas. `readStudioConfig` returns null for custom structures, and the UI then sends the user to the Builder.
  - "Save as automation" always saves paused. Never auto-activate.
  - Progress stages come from `STUDIO_STAGES`. Node rows are created lazily, so "no row" means not reached yet.
- `finalize()` sets the terminal status, closes the nodes and releases the `ExecutionLock` in **one transaction**. Keep it that way: readers must never see a terminal execution that still holds the lock.

- **Deployment.** Two topologies (docs/deployment.md): single-host Docker Compose (same origin, `SameSite=Strict`, recommended) and GitHub Pages frontend + separately hosted API (`COOKIE_SAMESITE=none`, `PUBLIC_FRONTEND_URL`, repository variable `API_BASE_URL`).
  - Frontend code must build API and media URLs with `apiUrl()` and in-app links outside the router with `appUrl()` (`apps/web/src/lib/config.ts`), never hard-coded `/api` or `/` paths, so the Pages base path `/YT-Video-Gen/` keeps working.
  - Compose overrides container paths, `NODE_ENV` and `QUEUE_DRIVER` over `.env`; keep that list in step with new path-like env vars.
  - Piper in the image is pinned to 1.8.0 (`docker/api.Dockerfile`).

## For future sessions

- Before claiming anything works, run the relevant tests and report the actual results.
- Update DEVELOPMENT_STATUS.md when a phase or blocker changes. When context runs low, write exact progress and next steps there.
- The Google video and Gemini model ids were verified on 2026-12-07. Re-verify them before changing defaults.
