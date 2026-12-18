import type { ExecutionStatus, LogLevel, NodeStatus, NodeStatusDetail } from './enums.js';

/** Events streamed to the browser over Server-Sent Events. */
export type ExecutionEvent =
  | {
      type: 'execution.status';
      executionId: string;
      workflowId: string;
      status: ExecutionStatus;
      errorMessage?: string | null;
      at: string;
    }
  | {
      type: 'node.status';
      executionId: string;
      workflowId: string;
      nodeId: string;
      nodeType: string;
      status: NodeStatus;
      errorMessage?: string | null;
      durationMs?: number | null;
      /** Finer status ("retrying", "waiting_for_provider", "using_fallback"). */
      detail?: NodeStatusDetail | null;
      /** ISO time of the next attempt when the node waits for a delayed retry. */
      retryAt?: string | null;
      at: string;
    }
  | {
      type: 'node.progress';
      executionId: string;
      workflowId: string;
      nodeId: string;
      progress: number;
      message?: string;
      at: string;
    }
  | {
      type: 'log';
      executionId: string;
      workflowId: string;
      nodeId?: string | null;
      level: LogLevel;
      message: string;
      at: string;
    };

/** Dashboard-level notifications on the global stream. */
export type GlobalEvent =
  | ExecutionEvent
  | { type: 'notification'; id: string; title: string; level: LogLevel; at: string }
  | { type: 'workflow.updated'; workflowId: string; at: string };

export const EXECUTION_CHANNEL_PREFIX = 'studio:exec:';
export const GLOBAL_CHANNEL = 'studio:global';
