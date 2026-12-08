# API reference

Base path: `/api`. Interactive docs are served at `/api/docs` (Swagger UI) and the machine-readable spec at `/api/openapi.json`.

## Conventions

- **Auth:** session cookie (`HttpOnly`, `SameSite=Strict`) set by `/auth/register` or `/auth/login`.
- **CSRF:** every non-GET request needs the header `X-Studio-CSRF: 1`. A present `Origin` must be `FRONTEND_URL` or `API_URL`.
- **Roles:** VIEWER can read. EDITOR can also write workflows, prompts, credentials and videos and trigger runs. ADMIN can also manage settings, users, mode and audit.
- **Errors:** `{ "error": { "code", "message", "details?", "requestId" } }`. The status code follows the error kind: 400 validation, 401 auth, 403 permission/CSRF, 404, 409 conflict, 429 rate limit.
- **Lists:** `?page=&pageSize=` returns `{ items, total, page, pageSize }`.

## Endpoints

| Method & path | Role | Purpose |
| --- | --- | --- |
| `GET /system/health` | public | DB and queue health, mode, version |
| `POST /webhooks/:workflowId/:nodeId` | token | Webhook trigger (`X-Studio-Webhook-Token`) |
| `GET /auth/bootstrap` | public | Whether first-admin setup is needed |
| `POST /auth/register` | public | First user becomes ADMIN. Later registrations need `ALLOW_REGISTRATION`. |
| `POST /auth/login` · `POST /auth/logout` · `GET /auth/me` | — | Session |
| `GET/POST /workflows` | V/E | List, or create (`template: video-youtube \| blank`, or a `definition`) |
| `GET/PUT/DELETE /workflows/:id` | V/E | Read (with `definition`, schedule, upcoming runs), save draft, delete |
| `POST /workflows/:id/validate` · `/activate` · `/deactivate` · `/duplicate` | E | Validate, activate (snapshot and schedule), pause, copy |
| `POST /workflows/:id/execute` | E | Manual run. `{ variables?, requestId? }`. A repeated `requestId` returns the same execution. |
| `GET /workflows/:id/export` · `POST /workflows/import` | V/E | Export (credential references stripped) and import |
| `GET /workflows/:id/versions` · `/executions` | V | History |
| `GET /executions` · `/executions/:id` · `/:id/nodes` · `/:id/logs` | V | Status, node I/O, logs, video, uploads, approvals, usage |
| `GET /executions/:id/events` · `GET /events` | V | Server-Sent Events (per execution and global) |
| `POST /executions/:id/retry` · `/cancel` | E | Checkpointed retry and cancellation |
| `GET/POST /prompts` · `GET/PUT/DELETE /prompts/:id` · `/:id/duplicate` · `/:id/preview` | V/E | Prompt templates, topics, versions, preview |
| `GET/POST /credentials` · `PUT/DELETE /credentials/:id` · `POST /:id/test` | E | Write-only secrets with masked hints. Test calls the provider. |
| `GET /integrations` · `POST /integrations/gemini/test` | E | Integration status |
| `GET /integrations/youtube/connect` · `/callback` · `/channels` · `POST /disconnect` · `POST /youtube/:id/select-channel` | E | YouTube OAuth (PKCE) and channel confirmation |
| `GET /videos` · `/videos/:id` · `PATCH /videos/:id` | V/E | Library and metadata edits |
| `GET /videos/:id/preview` · `/download` · `/thumbnail` · `/subtitles?format=srt\|vtt` | V | Media (supports Range requests) |
| `POST /videos/:id/approve` · `/reject` · `/regenerate` | E | Approval decisions |
| `POST /videos/:id/publish` · `/reset-upload` | E | Manual publish (privacy defaults to private) and upload reset (`{ confirm: true }`) |
| `GET/POST /media` · `GET /media/:id/file` · `DELETE /media/:id` | E | Music and image assets, with licence and attribution |
| `GET /dashboard/summary` · `/analytics/executions` · `/analytics/costs` · `/analytics/videos` | V | Metrics |
| `GET /settings` · `PUT /settings/mode` · `/pricing` · `/budget` · `/brand` | V/A | Settings (brand: E) |
| `GET/POST /users` · `PATCH/DELETE /users/:id` | A | User management (a role change revokes sessions) |
| `GET /notifications` · `POST /notifications/read-all` · `GET /audit-logs` · `GET /search` | V/A | Notifications, audit log, global search |

Role key: V = VIEWER, E = EDITOR, A = ADMIN.
