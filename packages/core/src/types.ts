import type { z } from "zod";

export type ExecutionStatus =
  "PENDING" | "RUNNING" | "COMPLETED" | "COMPENSATING" | "COMPENSATED" | "FAILED" | "CANCELLED";

export type WorkflowEventType =
  | "WORKFLOW_STARTED"
  | "STEP_STARTED"
  | "STEP_RETRY_SCHEDULED"
  | "STEP_COMPLETED"
  | "STEP_FAILED"
  | "BRANCH_EVALUATED"
  | "TIMER_COMPLETED"
  | "COMPENSATION_STARTED"
  | "COMPENSATION_COMPLETED"
  | "COMPENSATION_FAILED"
  | "WORKFLOW_COMPLETED"
  | "WORKFLOW_COMPENSATED"
  | "WORKFLOW_FAILED"
  | "WORKFLOW_CANCELLED";

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly backoffMultiplier: number;
  readonly jitterRatio: number;
}

export interface StepExecutionContext {
  readonly executionId: string;
  readonly stepName: string;
  readonly attempt: number;
  readonly signal: AbortSignal;
}

export interface CompensationContext {
  readonly executionId: string;
  readonly stepName: string;
}

export interface StepOptions<TOutput> {
  readonly outputSchema?: z.ZodType<TOutput>;
  readonly retry?: Partial<RetryPolicy>;
  readonly timeoutMs?: number;
  readonly compensate?: (output: TOutput, ctx: CompensationContext) => Promise<void>;
}

export interface WorkflowContext {
  readonly executionId: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  step<TOutput>(
    name: string,
    fn: (stepCtx: StepExecutionContext) => Promise<TOutput>,
    options?: StepOptions<TOutput>,
  ): Promise<TOutput>;
  parallel<const TBranches extends readonly (() => Promise<unknown>)[]>(
    branches: TBranches,
  ): Promise<{ -readonly [K in keyof TBranches]: Awaited<ReturnType<TBranches[K]>> }>;
  when<TThen, TElse = undefined>(
    name: string,
    condition: boolean | (() => boolean),
    onTrue: () => Promise<TThen>,
    onFalse?: () => Promise<TElse>,
  ): Promise<TThen | TElse>;
  sleep(name: string, durationMs: number): Promise<void>;
  checkCancelled(): void;
}

export interface WorkflowDefinition<
  TInputSchema extends z.ZodTypeAny = z.ZodTypeAny,
  TOutput = unknown,
> {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly inputSchema: TInputSchema;
  readonly run: (ctx: WorkflowContext, input: z.infer<TInputSchema>) => Promise<TOutput>;
}

export interface ExecutionRecord {
  readonly id: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly idempotencyKey: string | null;
  readonly inputHash: string;
  readonly input: unknown;
  readonly status: ExecutionStatus;
  readonly output: unknown;
  readonly errorMessage: string | null;
  readonly cancelRequested: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
}

export interface WorkflowEvent {
  readonly seq: number;
  readonly executionId: string;
  readonly eventIndex: number;
  readonly eventType: WorkflowEventType;
  readonly stepName: string | null;
  readonly attempt: number | null;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export interface StartExecutionOptions {
  readonly idempotencyKey?: string;
}

export interface StartExecutionResult {
  readonly execution: ExecutionRecord;
  readonly replayed: boolean;
}
