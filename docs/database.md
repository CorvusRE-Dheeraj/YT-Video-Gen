# Database schema

PostgreSQL via Prisma. The schema is defined in [prisma/schema.prisma](../prisma/schema.prisma) and the migrations are in `prisma/migrations/`. All timestamps are `timestamptz`.

## Models

| Area | Model | Notes |
| --- | --- | --- |
| Auth | `User` | `role`: ADMIN, EDITOR or VIEWER. Argon2id `passwordHash`. |
| | `Session` | Server-side session referenced by the signed cookie. `revokedAt` is set on logout or a role change. |
| | `OAuthState` | id = sha256(state). Holds the PKCE verifier (encrypted), user and expiry. Single use. |
| Workflows | `Workflow` | Editable draft (`nodes`, `edges`, `settings` JSON), `status` (DRAFT, ACTIVE or INACTIVE), `activeVersionId`, `isDemo`. |
| | `WorkflowVersion` | Immutable snapshot that executions run against. Created on activate and on execute when the draft changed. |
| | `WorkflowSchedule` | Repeat spec, `nextRunAt`, enabled. |
| | `ExecutionLock` | One per workflow. Enforces the overlap policy and is held while waiting for approval. |
| Credentials | `Credential` | `encryptedData` (AES-256-GCM, AAD = owner and provider), `maskedHint`, non-secret `metadata` (for example the YouTube channel), last test result. |
| Prompts | `PromptTemplate`, `PromptTemplateVersion`, `Topic` | Templates with variables, version history, and topics with rotation order and usage counters. |
| | `BrandSettings` | Brand name, tone, audience, CTA, colours, logo asset. |
| Execution | `Execution` | Status (QUEUED, RUNNING, WAITING_FOR_PROVIDER, WAITING_FOR_APPROVAL, SUCCESS, FAILED, CANCELLED, SKIPPED), `triggerType`, unique `idempotencyKey`, `retryOfId`, cost totals, error. |
| | `NodeExecution` | Per node: status, attempt, input, output, error, progress, timings, `reusedFromId` (checkpoint). |
| | `ExecutionLog` | Level, message and metadata, redacted before insert. |
| | `ProviderOperation` | Long-running provider jobs (video generation). The id is stored so polling resumes after restarts. |
| | `ProviderResponseCache` | Provider search responses cached for 24 hours (required by Pixabay). Public search results only, keyed by a hash of the request without the API key. Expired rows are pruned hourly. |
| | `ApprovalRequest` | PENDING, APPROVED, REJECTED or REGENERATE, plus reviewer, comment and metadata overrides. |
| Media | `MediaAsset` | Uploaded music, images and logos, with licence and attribution. |
| | `GeneratedVideo` | Storage keys for video, thumbnail and subtitles, plus duration, resolution, metadata and status. |
| | `YouTubeUpload` | Unique per generated video. Encrypted resumable `uploadSession`, bytes, `uploadStatus` (including UNCERTAIN), `publicationStatus` (including SIMULATED), `youtubeVideoId` and `youtubeUrl` (both null for demo). |
| Monitoring | `ApiUsage` | Provider, operation, units, `estimatedCost`, linked to the execution and node. |
| | `AuditLog` | Who did what (metadata redacted). |
| | `Notification` | Per user or global. |
| | `SystemConfig` | Key/value: demo/real mode, pricing, budget. |

## Integrity rules

- `Execution.idempotencyKey` is unique. Schedule slots use `schedule:<workflowId>:<ISO slot>`, so two schedulers cannot create the same run.
- `YouTubeUpload.generatedVideoId` is unique, so there is at most one upload per video.
- Deleting a user cascades to their workflows, credentials and prompts.

## Workflow

- Change the schema: edit `schema.prisma`, run `npm run db:migrate -- --name <change>`, and commit the migration.
- Deploy: `npm run db:deploy`. The Docker API container runs it on start.
