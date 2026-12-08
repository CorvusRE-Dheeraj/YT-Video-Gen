# Development Status — AI Workflow Automation Studio

Last updated: 2026-12-08

## Summary

All 8 phases are implemented.

- **Demo mode is verified end to end** by automated tests: unit, integration and Playwright e2e. Rendering with FFmpeg is real.
- **Real-provider paths are implemented but unverified**, because no Gemini, Text-to-Speech, Pexels or YouTube credentials were provided.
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
| B2 | Gemini API key (also used for Google video generation) | Add it under Credentials → Gemini and click **Test**. Then switch Settings → Mode to REAL. Paid calls start only after you do this. |
| B3 | Google Cloud Text-to-Speech key, Pexels key (optional) | Add them under Credentials if you want voiceover or stock footage in real mode. |
| B4 | YouTube OAuth client | Create an OAuth client (type Web application) in Google Cloud Console with redirect URI `http://localhost:4000/api/integrations/youtube/callback`. Put the ID and secret in `.env`. Unverified apps can upload **private** videos only. |
| B5 | Docker engine and GitHub remote | Needed to verify `docker compose up --build` and the GitHub Actions workflow. |

## Phases

| # | Phase | Status |
| --- | --- | --- |
| 1 | Foundation: monorepo, shared types, Prisma schema, env, logging, security primitives | ✅ |
| 2 | Workflow engine: 19 node types, validation, planner, retries, schedules, conditions | ✅ |
| 3 | Providers: Gemini, Google video (Interactions API), Cloud TTS, Pexels, YouTube (OAuth PKCE, resumable upload), storage. Each has a demo implementation. | ✅ code. Real calls unverified (B2–B4). |
| 4 | API and workers: REST/OpenAPI, auth/RBAC/CSRF, AES-256-GCM credentials, runtime, BullMQ and inline dispatchers, scheduler, SSE, FFmpeg pipeline | ✅ BullMQ path unverified (B1) |
| 5 | Web app: dark builder UI and all pages | ✅ |
| 6 | Tests: Vitest unit and integration (Supertest + embedded Postgres), Playwright e2e | ✅ |
| 7 | Ops: ESLint, Prettier, Dockerfiles, compose, nginx, GitHub Actions CI | ✅ written. Docker and CI not executed (B5). |
| 8 | Docs: README, CLAUDE.md, docs/* (architecture, database, workflow engine, node development, API, providers, deployment, troubleshooting) | ✅ |

## Verification results (executed on 2026-12-08)

| Check | Command | Result |
| --- | --- | --- |
| Type check | `npm run typecheck` (all 6 workspaces) | ✅ 0 errors |
| Lint | `npm run lint` | ✅ 0 problems |
| Formatting | `npm run format:check` | ✅ clean |
| Unit tests | `npm run test:unit` | ✅ 65/65 passed (includes editor layout, edge state and time-zone bucketing) |
| Integration tests | `npm run test:integration` | ✅ 29/29 passed: auth, RBAC, CSRF, workflows, credentials, prompts, OAuth state, executions, cancel and retry, approval, upload retry and reconciliation, preview and download, dashboard video counts |
| E2E tests | `npm run test:e2e` | ✅ 6/6 passed: first-run setup; builder edit and execute with live node statuses and durations; add, connect, delete edge (with undo), run and delete nodes; zoom, fit, minimap and full-screen canvas; approval-required state with animated edges and cancel; video library with a simulated upload |
| Production build | `npm run build` | ✅ api (tsup) and web (vite). The built `dist/server.js` was started and `/api/system/health` returned `ok`. |

### UI/UX update (2026-12-08)

- Builder: larger n8n-style nodes (240px) with status badges, durations, progress and an approval-required state; orthogonal rounded edges coloured by run state and animated while running; a select-to-delete edge button; viewport-aware "Tidy up" layout (Shift+T); a zoom toolbar (−/%/+, fit Shift+1); a minimap toggle (M); a full-screen canvas (F, Esc); a run status pill; a tabbed config panel (Parameters, Settings, Output).
- Refined light and dark themes, cards, stat tiles and charts. The Overview and app shell are responsive down to mobile width.
- Fixed inconsistent video counts: the Overview tile, demo hint and trend now all count completed renders only, with rendering and failed renders reported separately. Trends bucket by the browser's time zone (`?tz=`) instead of UTC days.
- Existing stored workflow layouts are not modified automatically. They are tidied on open only if nodes overlap, and that change is not saved.
| Docker build | `docker compose build` | ⏸ not run (B5) |

No test consumes paid API credits. All of them run in demo mode, without provider credentials.

## Acceptance criteria

Legend:

- **Passed**: verified by an executed automated test or a run.
- **Passed (demo)**: verified with simulated providers only.
- **Blocked**: needs external credentials or services.
- **Pending verification**: implemented, not yet verified.

| AC | Criterion | Implemented | Tested | Result |
| --- | --- | --- | --- | --- |
| AC-01 | Admin can create a visual workflow | ✅ | integration (create, validate, update, duplicate, import/export) and e2e (builder) | **Passed** |
| AC-02 | Configure and connect Gemini and YouTube accounts with valid credentials | ✅ | integration: encrypted credential CRUD, OAuth state rejection | **Blocked** by B2 and B4. Live connection not performed. |
| AC-03 | Admin can configure a video-generation prompt | ✅ | integration (templates, variables, topic preview) and e2e (edit prompt node) | **Passed** |
| AC-04 | Workflow executes automatically every six hours by default | ✅ | unit (`0 */6 * * *`, timezone, next runs) and integration (activation creates a schedule) | **Pending verification**: no live 6-hour firing observed |
| AC-05 | Gemini generates validated structured video content | ✅ | unit (schema validation, fenced JSON, rejection cases) | **Passed (demo)**. Real Gemini **blocked** by B2. |
| AC-06 | System generates and renders a complete video | ✅ | integration and e2e (FFmpeg MP4 with voice, subtitles, music, thumbnail) | **Passed (demo)**: real rendering with simulated clips. Real video generation blocked by B2. |
| AC-07 | Video can be uploaded automatically to an authorised YouTube channel | ✅ | integration (simulated upload path) | **Blocked** by B4. Not passed: simulated only. |
| AC-08 | Video metadata is populated automatically | ✅ | demo run: title, description and tags from Gemini content | **Passed (demo)**. On YouTube: blocked by B4. |
| AC-09 | Execution history and errors are recorded | ✅ | integration (node I/O, logs, status) | **Passed** |
| AC-10 | Failed executions can be retried without duplicating uploads | ✅ | integration: checkpoint retry, `network_error` and `response_lost` give exactly 1 upload | **Passed (demo)**. Real YouTube reconciliation pending B4. |
| AC-11 | Admin can pause and resume automation | ✅ | integration (activate and deactivate) | **Passed** |
| AC-12 | Admin can view published video URLs | ✅ (Published page, video detail) | e2e asserts that no fake URL is shown for demo uploads | **Blocked** by B4: needs a real upload |
| AC-13 | Editor supports adding, removing and connecting nodes | ✅ | e2e: add from the palette, drag to connect handles, execute, delete with the keyboard | **Passed** |
| AC-14 | Scheduling continues independently of the browser | ✅ (BullMQ repeatable jobs in the worker; DB poller in inline mode) | — | **Pending verification**: BullMQ needs Redis (B1) |
| AC-15 | API credentials are stored securely | ✅ | unit (AES-GCM tamper, AAD, key checks) and integration (secret never in responses, DB rows, exports or audit) | **Passed** |
| AC-16 | Demo mode works without paid API credentials | ✅ | integration and e2e | **Passed** |
| AC-17 | Real-time execution status is displayed | ✅ | e2e (live node statuses over SSE until every node is SUCCESS) | **Passed** |
| AC-18 | Generated videos can be previewed and downloaded | ✅ | integration (preview `video/mp4`, download as attachment) and e2e (video player) | **Passed** |
| AC-19 | Estimated generation costs are tracked | ✅ | unit (estimates, budgets). Usage rows are recorded per node. | **Passed**. Estimates are 0 until an admin enters prices; no hard-coded pricing. |
| AC-20 | Project can be installed and started with documented commands | ✅ | Quick-start commands run on this machine | **Passed** for the no-Docker path. Docker path pending B5. |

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
