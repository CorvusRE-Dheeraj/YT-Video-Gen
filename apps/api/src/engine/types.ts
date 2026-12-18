import type { NodeDefinition } from '@studio/node-registry';
import type { Budget, CredentialProvider, LogLevel, NodeStatusDetail, Pricing, WorkflowSettings } from '@studio/shared';
import type { Credential } from '@prisma/client';
import type { AppContext } from '../context.js';

export interface ResolvedCredential<T = Record<string, unknown>> {
  record: Credential;
  data: T;
}

/** Everything a node handler may use. Handlers never touch other executions or users. */
export interface NodeContext<TConfig = Record<string, unknown>> {
  app: AppContext;
  executionId: string;
  workflowId: string;
  ownerId: string;
  nodeId: string;
  nodeType: string;
  definition: NodeDefinition;
  attempt: number;
  isDemo: boolean;
  demoFailureRate: number;
  config: TConfig;
  input: Record<string, unknown>;
  settings: WorkflowSettings;
  trigger: { type: string; input: Record<string, unknown> };
  pricing: Pricing;
  budget: Budget;
  signal: AbortSignal;
  /** Per-node scratch directory, removed after the node finishes. */
  workDir: string;
  log(level: LogLevel, message: string, metadata?: Record<string, unknown>): Promise<void>;
  progress(fraction: number, message?: string): Promise<void>;
  /** Mark the execution as waiting on an external provider (or back to running). */
  setWaitingForProvider(waiting: boolean): Promise<void>;
  /**
   * Show a finer status on this (running) node: "waiting_for_provider" while backing off from a
   * busy provider (also marks the execution WAITING_FOR_PROVIDER), "using_fallback" when substitute
   * media is used (kept after success), or null to clear.
   */
  setStatusDetail(detail: NodeStatusDetail | null): Promise<void>;
  credential<T = Record<string, unknown>>(providers: CredentialProvider[], required: boolean): Promise<ResolvedCredential<T> | null>;
  /** Record usage + cost; throws a budget error first if the limit would be exceeded. */
  chargeUsage(u: {
    provider: string;
    operation: string;
    estimatedCost: number;
    inputTokens?: number;
    outputTokens?: number;
    characters?: number;
    generatedSeconds?: number;
  }): Promise<void>;
  /** Throw a budget error if a paid call of this estimated cost may not start. */
  assertBudget(estimatedCost: number): Promise<void>;
  throwIfCancelled(): void;
}

export type NodeResult =
  | { kind: 'success'; output: Record<string, unknown> }
  | { kind: 'wait_approval'; approvalId: string; output: Record<string, unknown> };

export type NodeHandler = (ctx: NodeContext) => Promise<NodeResult>;

export const success = (output: Record<string, unknown>): NodeResult => ({ kind: 'success', output });
