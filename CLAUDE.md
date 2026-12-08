# CLAUDE.md — AI Workflow Automation Studio

Guidance for future Claude Code sessions in this repository. Read [DEVELOPMENT_STATUS.md](DEVELOPMENT_STATUS.md) first for current progress, blockers and acceptance status.

## Architecture (one screen)

- npm workspaces monorepo. Internal packages export **TypeScript source**. There is no build step for packages: tsx, Vite and Vitest consume `.ts` directly, and tsup bundles them into the API (`noExternal: [/^@studio\//]`).
- `packages/shared`: Zod schemas and types for workflows and video content, the error taxonomy (`StudioError.kind` decides retryability), redaction, cost math and template variables.
- `packages/node-registry`: one `NodeDefinition` per node type, covering config schema, UI fields, provides/requires, queue, retry policy, credential and billable flag. **The single source of truth shared by UI and backend.**
- `packages/workflow-engine`: pure functions for `validateWorkflow`, `createPlan`/`nextActions`/`buildNodeInput`, retry, schedule and subtitles. Keep it free of I/O.
- `packages/provider-adapters`: Gemini (`@google/genai` `models.generateContent`), Google video (`interactions.create/get/cancel`), Cloud TTS REST, Pexels, YouTube (OAuth PKCE and resumable upload), and storage. Each adapter has a demo counterpart.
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
- **Retry of a failed execution** creates a new execution (`triggerType RETRY`) that reuses successful node outputs as checkpoints (`reusedFromId`).
- **Video generation** stores the provider operation id (`ProviderOperation`), so restarts resume polling instead of resubmitting paid requests.
- **Credential "Test" buttons** call the provider even in demo mode, but only when the user clicks them.
- **Sessions** use an HS256-signed cookie that references a revocable DB `Session`.

## Adding a node type

See [docs/node-development.md](docs/node-development.md). In short: add the definition in `packages/node-registry/src/definitions.ts`, register it in `NODE_DEFINITIONS`, add a handler in `apps/api/src/engine/handlers/` and map it in `NODE_HANDLERS`, then add an icon name and tests.

## For future sessions

- Before claiming anything works, run the relevant tests and report the actual results.
- Update DEVELOPMENT_STATUS.md when a phase or blocker changes. When context runs low, write exact progress and next steps there.
- The Google video and Gemini model ids were verified on 2026-12-07. Re-verify them before changing defaults.
