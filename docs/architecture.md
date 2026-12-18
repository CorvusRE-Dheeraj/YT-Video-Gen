# System architecture

## Components

```
┌──────────────┐  REST + SSE   ┌──────────────────────────┐   Prisma   ┌──────────────┐
│  Web (SPA)   │ ────────────▶ │  API (Express 5)         │ ─────────▶ │  PostgreSQL  │
│ React Flow   │ ◀──────────── │  auth · RBAC · CSRF      │            │  all state   │
└──────────────┘   events      │  routes · OpenAPI        │            └──────────────┘
                               │  ExecutionRuntime        │                   ▲
                               └───────────┬──────────────┘                   │
                                 enqueue   │  BullMQ (Redis)                  │
                                           ▼                                  │
                     ┌───────────────────────────────────────────┐            │
                     │ Worker process(es)                        │ ───────────┘
                     │ queues: workflow · ai · video · render ·  │
                     │ upload   — node handlers, scheduler       │──▶ Gemini / Video / TTS /
                     │ FFmpeg media pipeline                     │    Pexels / YouTube
                     └───────────────────────────────────────────┘──▶ Storage (local / S3)
```

- **Web** (`apps/web`) talks only to `/api` on the same origin. In development Vite proxies it; in Docker nginx does. This keeps the SameSite=Strict, HTTP-only session cookie usable. Live updates arrive over Server-Sent Events: `/api/events` carries global events and `/api/executions/:id/events` carries per-execution events.
- **API** (`apps/api/src/app.ts`) layers its middleware in this order: helmet, CORS (frontend origin only), rate limits, session, CSRF (`X-Studio-CSRF` header plus an Origin allow-list), auth and RBAC, then routes.
- **Worker** (`apps/api/src/worker.ts`) runs one BullMQ `Worker` per queue. `WORKER_QUEUES` restricts a process to some queues, for example a dedicated render box.
- **Inline mode** (`QUEUE_DRIVER=inline`): the API process executes jobs itself and runs a DB-polling scheduler. It is for development and tests only.

## Execution flow

1. A trigger fires: manual (`POST /workflows/:id/execute`), schedule (a BullMQ repeatable job, or the DB poller in inline mode) or webhook (`POST /api/webhooks/:workflowId/:nodeId` with the `X-Studio-Webhook-Token` header).
2. `ExecutionRuntime.createExecution` checks the idempotency key (per request id, or per schedule slot) and the overlap policy (`skip` or `queue`) through `ExecutionLock`. It creates an `Execution` bound to the immutable `WorkflowVersion` and enqueues `start`.
3. `startExecution` builds the plan (`createPlan`) and calls `advance()`, which calls `nextActions(plan, states)`. That returns:
   - nodes to run, each enqueued as a `node` job on its definition's queue with job id `executionId:nodeId:attempt`
   - nodes to skip (inactive condition branches)
   - disabled nodes to pass through
4. The processor loads the node, resolves its credential (decrypted in memory only), resolves `{{templates}}` against the merged upstream outputs, checks the budget for billable nodes, then calls the handler with a `NodeContext`. The context provides log, progress, signal, workDir, storage and pricing.
5. The result is persisted (`NodeExecution`, `ExecutionLog`, `ApiUsage`) and published as an event, and `advance()` runs again.
   - Transient errors are retried with backoff, honouring `Retry-After`.
   - Permanent errors fail the node and the execution.
   - `wait_approval` puts the execution in `WAITING_FOR_APPROVAL` until a reviewer decides.
6. Completion, failure or cancellation releases the lock and sends a notification.

Crash safety: everything needed to continue is in PostgreSQL. `runtime.recover()` runs at start-up and every 5 minutes. It re-enqueues stalled work and times out executions past `executionTimeoutMinutes`.

## Media pipeline

`video.generate` produces scene clips (Google video, Pexels or Pixabay stock media, or demo cards). `audio.voiceover` produces per-scene audio from Cloud TTS (or demo silence/tones). `video.subtitles` builds SRT/VTT cues. `video.render` then uses FFmpeg to:

- normalise each clip to the target resolution and frame rate
- concatenate the clips with transitions
- mix voiceover, music and ducking
- burn in subtitles, the watermark and intro/outro cards
- verify the output with ffprobe

`video.thumbnail` grabs a frame or uses an image, then overlays the title. All files are written to storage under the execution's prefix.

## Real-time events

`EventBus` is either `LocalEventBus` (inline) or `RedisEventBus` (pub/sub, for multiple processes). There are two channel types: `studio:exec:<id>` and `studio:global`. The SSE endpoints forward these events with heartbeats. The web app invalidates TanStack Query caches and patches node run states in the editor store.
