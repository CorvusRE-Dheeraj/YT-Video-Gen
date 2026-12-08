import type { NodeQueue } from '@studio/node-registry';
import type { AppContext } from '../context.js';
import type { ExecutionRuntime } from '../engine/runtime.js';
import { fireScheduledRun } from '../scheduler/scheduler.js';
import { runManualPublish } from '../services/manual-publish.js';
import type { JobPayload } from './dispatcher.js';

/** Single job processor used by BullMQ workers and the inline dispatcher. */
export function createProcessor(app: AppContext, runtime: ExecutionRuntime) {
  return async (_queue: NodeQueue, payload: JobPayload, meta: { slot?: Date } = {}): Promise<void> => {
    switch (payload.kind) {
      case 'start':
        return runtime.startExecution(payload.executionId);
      case 'node':
        return runtime.processNode(payload.executionId, payload.nodeId, payload.attempt);
      case 'scheduled-run': {
        const slot = meta.slot ?? (payload.slot ? new Date(payload.slot) : new Date(Math.floor(Date.now() / 60_000) * 60_000));
        return fireScheduledRun(app, runtime, payload.workflowId, slot);
      }
      case 'publish-video':
        return runManualPublish(app, runtime, payload);
    }
  };
}
