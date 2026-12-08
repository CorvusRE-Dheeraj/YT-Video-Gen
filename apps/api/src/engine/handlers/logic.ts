import { CONDITION_OPERATORS } from '@studio/node-registry';
import { StudioError } from '@studio/shared';
import { evaluateCondition } from '@studio/workflow-engine';
import { safeFetch } from '../../security/ssrf.js';
import { notify } from '../../services/notifications.js';
import { success, type NodeHandler } from '../types.js';
import { sleep } from './helpers.js';

export const conditionHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as { left: unknown; operator: (typeof CONDITION_OPERATORS)[number]; right: unknown };
  const result = evaluateCondition(cfg.left, cfg.operator, cfg.right);
  await ctx.log(
    'info',
    `Condition ${JSON.stringify(cfg.left)} ${cfg.operator.replace(/_/g, ' ')} ${JSON.stringify(cfg.right)} → ${result}`,
  );
  return success({ branch: result ? 'true' : 'false', condition: { result } });
};

export const delayHandler: NodeHandler = async (ctx) => {
  const seconds = Number(ctx.config.seconds);
  await ctx.log('info', `Waiting ${seconds}s`);
  await sleep(seconds * 1000, ctx.signal);
  return success({});
};

export const setVariablesHandler: NodeHandler = async (ctx) => {
  const values = (ctx.config.values as Record<string, unknown>) ?? {};
  const existing = (ctx.input.vars as Record<string, unknown> | undefined) ?? {};
  return success({ vars: { ...existing, ...values } });
};

export const httpRequestHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as { method: string; url: string; headers: Record<string, string>; body: string; timeoutSeconds: number };
  if (ctx.isDemo) {
    await ctx.log('info', `DEMO MODE: HTTP ${cfg.method} ${cfg.url} was not sent`);
    return success({ http: { simulated: true, status: 200, body: '' } });
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(cfg.headers ?? {})) {
    if (/^(host|cookie|authorization|proxy-.*)$/i.test(k)) continue;
    headers[k] = v;
  }
  const cred = await ctx.credential<{ headerName: string; headerValue: string }>(['http_header'], false);
  if (cred) headers[cred.data.headerName] = cred.data.headerValue;
  if (cfg.body && !headers['content-type'] && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  try {
    const res = await safeFetch(cfg.url, {
      method: cfg.method,
      headers,
      ...(cfg.method !== 'GET' && cfg.body ? { body: cfg.body } : {}),
      timeoutMs: cfg.timeoutSeconds * 1000,
      maxBytes: 256_000,
    });
    await ctx.log(res.status >= 400 ? 'warn' : 'info', `HTTP ${cfg.method} ${new URL(res.url).host} → ${res.status}`);
    if (res.status >= 500) throw new StudioError('provider', `Remote server returned ${res.status}`);
    if (res.status >= 400) throw new StudioError('validation', `Remote server returned ${res.status}`);
    let parsed: unknown = res.body;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      /* keep text */
    }
    return success({ http: { status: res.status, headers: res.headers, body: parsed } });
  } catch (err) {
    if (err instanceof StudioError) throw err;
    throw new StudioError('network', `HTTP request failed: ${(err as Error).message}`);
  }
};

export const notificationHandler: NodeHandler = async (ctx) => {
  const cfg = ctx.config as { level: 'info' | 'warn' | 'error'; title: string; message: string };
  await notify(ctx.app, {
    userId: ctx.ownerId,
    level: cfg.level,
    title: cfg.title,
    message: cfg.message,
    link: `/executions/${ctx.executionId}`,
  });
  return success({});
};
