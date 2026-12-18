# AI Video Studio pages: Create Video, Automation, My Videos

The studio UI is a simpler layer on top of the existing workflow engine. It is not a second system.

- Every video and every automation created here is a normal workflow. It runs on the existing engine, queue, scheduler, retry and recovery logic, and it also opens in the Workflow Builder.
- The browser never drives a run. Closing the page changes nothing on the server.

## Navigation

| Group | Pages |
| --- | --- |
| Studio | Overview, **Create Video** (`/create`), **My Videos** (`/videos`), **Automation** (`/automation`), Executions |
| Advanced | Workflows, Workflow Builder, Prompt Templates, **Media Library** (`/media-library`) |
| Workspace | Integrations, Credentials, Analytics, Settings, Help |

The light theme is the default; it uses the palette in `apps/web/src/index.css`, `.light`. Dark mode is still available from the topbar.

## The form ↔ workflow mapping

All of the mapping lives in `packages/node-registry/src/studio.ts`. It is pure and shared by the web app, the API and the tests.

| Function | Purpose |
| --- | --- |
| `studioConfigSchema` | The form's fields, with safe defaults: Private, manual approval, Wikimedia Commons, Piper and free-tier Gemini fallbacks. |
| `applyStudioConfig(config, base?)` | Writes the form into a workflow. Without `base` it builds the standard 12-node chain, Trigger → … → Published. With `base`, it keeps node ids, positions, other nodes and advanced settings, and changes only the mapped settings. |
| `readStudioConfig(def, name)` | Reads the form back. Returns `null` when the workflow has a custom structure; the page then offers the Builder instead of risking lost settings. |
| `isStudioWorkflow`, `automationInfo`, `describeInterval`, `STUDIO_STAGES` | List flags, schedule summary, and the 11 progress stages mapped to node types. |

Options that are turned off (subtitles, music, thumbnail, YouTube) set `disabled` on their nodes. The engine already skips disabled nodes as pass-through.

## Create Video (`/create`)

The buttons work like this:

| Button | What it does |
| --- | --- |
| Save draft | `POST /api/workflows` for a new video, otherwise `PUT /api/workflows/:id`. |
| Generate video | Saves first. Then `POST /workflows/:id/validate`, and problems are listed above the form. Then `POST /workflows/:id/execute` with a fresh `requestId`, which deduplicates double clicks. |
| Save as automation | Creates a separate workflow with a Schedule Trigger. It is saved **paused** and listed on the Automation page. |
| Cancel generation | `POST /api/executions/:id/cancel`. |

Public uploads in real mode need the typed confirmation `PUBLISH PUBLICLY`.

Smart defaults are applied once to a new video:

- The first saved Gemini and YouTube credentials whose last test did not fail.
- Visuals: Wikimedia Commons when `WIKIMEDIA_CONTACT` is configured. Otherwise the Local Library if it has items. Otherwise, in demo mode only, the labelled demo renderer.

The page shows a Demo or Real mode banner. It never changes the mode.

### Live progress

`components/studio/ProductionProgress.tsx`, with the pure helpers in `components/studio/stages.ts`, reads `GET /api/executions/:id`:

- It polls every 2 s while the run is active.
- It refreshes immediately on the SSE events `/api/executions/:id/events`.
- It shows 11 stages, each pending, running, completed, retrying, waiting for provider, using fallback, failed, cancelled, skipped or waiting for approval.
- It shows elapsed time, attempts, errors, the next retry time for Gemini or Wikimedia waits, and recent log lines.
- It links to the execution and the video. It shows a YouTube link only for a real upload (`isSimulated: false` with a URL); simulated uploads are labelled as such.

## Automation (`/automation`)

The page lists workflows with an enabled Schedule Trigger. For each one it shows:

- The schedule (presets 5/10/15/30 min, 1/3/6 h, daily, weekly, or custom) and its timezone.
- Active or Paused.
- The next run (from the backend schedule) and the last run with its status.

Available actions:

- **Activate**: a confirmation, plus the typed `PUBLISH PUBLICLY` confirmation for a public upload in real mode.
- **Pause**, **Run now** (confirmed), **Cancel current run**, **Edit** (the simplified form) and **Builder**.

Scheduling, overlap protection (`overlapPolicy: skip` plus the execution lock) and upload deduplication all stay in the backend scheduler. There are no browser timers. Daily video and cost limits are global budgets edited in Settings; a per-run cost limit can be set in the form.

## My Videos, Executions, Integrations

- **My Videos** has grid and list views (the choice is remembered), search, status filter and pagination.
  - The list view shows media sources (from the render metadata), voice engine, visibility and download.
  - It shows a YouTube link only for real uploads.
- **Executions** adds failed step, retries and an actions menu (view, cancel, retry through the detail page's confirmation, open workflow).
- **Integrations** adds FFmpeg and Local Library cards. Their status comes from `/api/system/health` and `/api/media-library`, never assumed.

## Backend extensions (additive, backward compatible)

| Endpoint | Added fields |
| --- | --- |
| `GET /api/workflows` (list items) | `studio`, `hasSchedule`, `scheduleTrigger {mode, interval, unit, cron, timezone}`, `publicUpload`. These are computed from the stored definition by `automationInfo`. |
| `GET /api/executions` (list items) | `retryCount` (extra attempts over all nodes) and `failedNodeType`, from one extra query per page. |
| `PUT /api/workflows/:id` | The returned `workflow` now also contains `definition`, the same shape as `GET /api/workflows/:id`. |

No route, table or migration was added. Authentication, roles (viewers see read-only pages) and CSRF are unchanged.

## Tests

| Suite | File | Covers |
| --- | --- | --- |
| Unit | `tests/unit/studio.test.ts`, `tests/unit/studio-ui.test.ts` | Mapping round trip, defaults, `automationInfo`, interval text, stage statuses, media sources. |
| Integration | `tests/integration/studio.test.ts` | Demo generation end to end, a paused automation activated only on request, in-place edit, failed step and retries in the list. |
| E2E | `tests/e2e/studio.spec.ts` | Grouped sidebar and every page; Create Video save, generate and live progress; Save as automation, activate, pause and edit. Every test asserts no external requests and no console errors. |
