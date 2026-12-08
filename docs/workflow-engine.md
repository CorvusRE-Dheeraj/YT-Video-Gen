# Workflow engine

The pure logic lives in `packages/workflow-engine`. Persistence and orchestration live in `apps/api/src/engine/runtime.ts`.

## Workflow definition

```ts
{ nodes: [{ id, type, position, data: { config, credentialId, label?, notes?, disabled? } }],
  edges: [{ id, source, target, sourceHandle, targetHandle }],
  settings: { overlapPolicy: 'skip' | 'queue', timezone, maxCostPerExecution, executionTimeoutMinutes } }
```

## Validation (`validateWorkflow`)

Validation runs on save (as a warning), on activate and on execute (blocking). It checks:

- the Zod schema
- unique node ids and known node types
- each node's config against its `configSchema`
- singletons (one schedule, manual or webhook trigger of each type)
- edges: no dangling ends, no self loops, nothing into triggers, and valid source handles
- **no cycles** (Kahn's algorithm)
- at least one enabled trigger
- unreachable nodes, which produce a warning
- **data dependencies**: every key in a node's `requires` must appear in the `provides` of some enabled ancestor
- credentials: the referenced credential exists, its provider type is accepted, and one is present in real mode unless the node uses the `demo` provider

## Planning (`createPlan`, `nextActions`, `buildNodeInput`)

- The plan holds the nodes reachable from the chosen trigger, in stable topological order.
- `nextActions(plan, states)` is pure and idempotent. It returns:
  - `run`: nodes whose inputs are complete
  - `skip`: nodes with no active input, such as the inactive condition branch, with the skip cascading downstream
  - `passthrough`: disabled nodes, which forward their input
  - `complete` and `failed`
- **Condition branches:** a condition node outputs `branch: 'true' | 'false'`. Only edges whose `sourceHandle` matches stay active.
- **Input:** a node receives the merged outputs of all its active upstream nodes, in topological order, with later nodes winning. Keys starting with `__` are internal.

## Templates

`{{path.to.value}}` is resolved with `resolveDeep` against the node input, trigger input and variables.

- Path lookup only. `__proto__`, `prototype` and `constructor` are refused.
- A string that is exactly one placeholder keeps the raw value type, for example an array of tags.
- Missing variables are reported in the node log.

## Retries

- Each node definition has a `retry` policy (`maxAttempts`, `baseDelayMs`, `maxDelayMs`).
- `decideRetry` retries only transient kinds (`network`, `timeout`, `rate_limit`, `provider`). The delay is exponential with jitter in `[exp/2, exp]`, capped. A provider `Retry-After` value takes precedence.
- `auth`, `permission`, `validation`, `quota`, `budget` and `uncertain` are never retried automatically.
- **Execution retry** (`POST /executions/:id/retry`) is allowed only for FAILED or CANCELLED executions. It creates a new execution that copies every SUCCESS node as a checkpoint (`reusedFromId`), so Gemini output, generated clips and completed uploads are not repeated.

## Scheduling

- `toRepeatSpec` turns an interval into a cron pattern aligned to wall-clock time when possible ("every 6 hours" becomes `0 */6 * * *`, in the workflow's IANA timezone). Otherwise it uses a fixed `every` in milliseconds anchored at `startDate`.
- BullMQ repeatable jobs (`studio-workflow` queue) fire `scheduled-run`. In inline mode a DB poller does the same.
- `scheduledIdempotencyKey(workflowId, slot)` makes duplicate firings harmless.
- Overlap: `skip` drops a run while another holds the `ExecutionLock`. `queue` waits for the lock.

## Approval

`logic.approval` with `requireApproval: true` creates an `ApprovalRequest` and returns `wait_approval`. The execution becomes `WAITING_FOR_APPROVAL` and keeps the workflow lock. Reviewer decisions:

- `approve`: continue, with optional title/description overrides
- `reject`: the execution fails
- `regenerate`: the execution ends, and a retry is created that keeps the trigger and prompt checkpoints (same topic) and regenerates everything from the AI step onward

## Cancellation, timeouts and recovery

- **Cancel** aborts running handlers through `AbortSignal` and marks pending nodes CANCELLED.
- **Execution timeout** comes from `settings.executionTimeoutMinutes`. Each node also has its own `timeoutMs`.
- **`runtime.recover()`** re-enqueues nodes that were RUNNING or QUEUED when a worker died. Job ids de-duplicate the work. It also times out stale executions.
