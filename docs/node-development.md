# Developing a node

A node type has two halves. The **definition** is shared by UI and backend. The **handler** runs only on the backend.

## 1. Definition (`packages/node-registry/src/definitions.ts`)

```ts
export const slackNotifyConfig = z.object({
  channel: z.string().min(1).default('#general'),
  message: z.string().min(1).max(2000).default('Published: {{content.title}}'),
});

export const slackNotify: NodeDefinition<typeof slackNotifyConfig> = {
  type: 'util.slack',            // namespace.name, stable forever (stored in workflows)
  version: 1,
  displayName: 'Slack Message',
  description: 'Posts a message to a Slack channel.',
  category: 'utility',           // trigger | ai | video | publishing | logic | utility
  icon: 'MessageSquare',         // lucide-react name; add it to apps/web/src/components/node-icon.tsx
  isTrigger: false,
  hasInput: true,
  outputs: [{ id: 'main', label: 'Output' }],
  configSchema: slackNotifyConfig,
  fields: [
    { key: 'channel', label: 'Channel', type: 'text' },
    { key: 'message', label: 'Message', type: 'textarea', templated: true },
  ],
  credential: { providers: ['http_header'], requiredInRealMode: true, label: 'Slack token' },
  provides: ['slack'],           // keys added to the downstream data object
  requires: [],                  // keys some upstream node must provide (validated)
  queue: 'workflow',             // workflow | ai | video | render | upload
  timeoutMs: 30_000,
  retry: { maxAttempts: 3, baseDelayMs: 2_000, maxDelayMs: 20_000 },
  billable: false,               // true => budget check before running in real mode
};
```

Then add it to `NODE_DEFINITIONS` in `packages/node-registry/src/index.ts`.

Every config field needs a schema default, so that `defaultNodeConfig(type)` produces a valid config. The config panel is generated from `fields`; use `showIf` for conditional fields and `group: 'advanced'` for rarely used ones.

## 2. Handler (`apps/api/src/engine/handlers/*.ts`)

```ts
export const slackHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as { channel: string; message: string }; // already validated + templates resolved
  if (ctx.isDemo) {
    await ctx.log('info', `DEMO MODE: Slack message to ${cfg.channel} was not sent`);
    return success({ slack: { simulated: true } });
  }
  const cred = await ctx.credential<{ headerName: string; headerValue: string }>(['http_header'], true); // decrypted in memory only
  const res = await safeFetch('https://slack.com/api/chat.postMessage', { /* … */ signal: ctx.signal });
  if (!res.ok) throw new StudioError(res.status >= 500 ? 'provider' : 'validation', `Slack returned ${res.status}`);
  return success({ slack: { ok: true } });
};
```

Register it in `NODE_HANDLERS` (`handlers/index.ts`). `assertHandlersComplete()` fails start-up if a definition has no handler.

Rules for handlers:

- **Demo mode must not make external requests.** Return clearly labelled simulated output instead.
- Throw `StudioError` with the correct `kind`. That alone decides whether the engine retries.
- Never return or log secrets. Outputs and logs are redacted, but do not rely on that.
- Use `ctx.signal` for cancellation, `ctx.progress(fraction, message)` for live progress, and `ctx.workDir` for temporary files (cleaned up automatically).
- Store artefacts with `ctx.app.storage` and return storage keys, not file paths.
- Record paid usage with `recordUsage` (`apps/api/src/services/usage.ts`) so it appears in cost tracking. Billable nodes are budget-checked before the handler runs.
- For operations with external side effects (uploads, posts), persist an idempotency record **before** the side effect, so that a retry can reconcile instead of repeating.

## 3. Tests

- Unit-test any pure logic (`tests/unit`).
- Add an integration case in `tests/integration/execution.test.ts` that runs the node in demo mode.
