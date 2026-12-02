import type { z } from "zod";

import {
  ConflictError,
  NonRetryableError,
  NotFoundError,
  ProcessCrashSimulationError,
  StepTimeoutError,
  ValidationError,
  WorkflowCancelledError,
} from "./errors.js";
import { computeRetryDelayMs, resolveRetryPolicy } from "./retry.js";
import type { SQLiteEventStore } from "./store.js";
import type {
  CompensationContext,
  ExecutionRecord,
  StartExecutionOptions,
  StartExecutionResult,
  StepOptions,
  WorkflowContext,
  WorkflowDefinition,
  WorkflowEvent,
} from "./types.js";

export function defineWorkflow<TInputSchema extends z.ZodTypeAny, TOutput>(
  definition: WorkflowDefinition<TInputSchema, TOutput>,
): WorkflowDefinition<TInputSchema, TOutput> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(definition.name)) {
    throw new ValidationError(
      `Invalid workflow name "${definition.name}". Use lowercase alphanumeric and hyphens.`,
    );
  }
  return definition;
}

interface RegisteredCompensation {
  readonly stepName: string;
  readonly run: () => Promise<void>;
}

export interface WorkflowEngineOptions {
  readonly randomFn?: () => number;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

async function runWithTimeout<T>(
  stepName: string,
  timeoutMs: number | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  if (timeoutMs === undefined) {
    return fn(controller.signal);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new StepTimeoutError(stepName, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

class CompensationResumeSignal extends Error {
  public constructor() {
    super("Resuming pending saga compensations only");
    this.name = "CompensationResumeSignal";
  }
}

export class WorkflowEngine {
  private readonly store: SQLiteEventStore;
  private readonly workflows = new Map<string, WorkflowDefinition>();
  private readonly activeExecutions = new Set<string>();
  private readonly randomFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  public constructor(store: SQLiteEventStore, options: WorkflowEngineOptions = {}) {
    this.store = store;
    this.randomFn = options.randomFn ?? Math.random;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  public register<TInputSchema extends z.ZodTypeAny, TOutput>(
    workflow: WorkflowDefinition<TInputSchema, TOutput>,
  ): this {
    this.workflows.set(workflow.name, workflow as unknown as WorkflowDefinition);
    return this;
  }

  public listWorkflows(): readonly {
    name: string;
    version: string;
    description: string;
  }[] {
    return Array.from(this.workflows.values())
      .map((wf) => ({
        name: wf.name,
        version: wf.version,
        description: wf.description,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  public getWorkflow(name: string): WorkflowDefinition {
    const wf = this.workflows.get(name);
    if (wf === undefined) {
      throw new NotFoundError(`Workflow "${name}" is not registered.`);
    }
    return wf;
  }

  public async start(
    workflowName: string,
    rawInput: unknown,
    options: StartExecutionOptions = {},
  ): Promise<StartExecutionResult> {
    const workflow = this.getWorkflow(workflowName);
    const parsed = workflow.inputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
        .join("; ");
      throw new ValidationError(`Invalid input for workflow "${workflowName}": ${issues}`);
    }

    const { execution, replayed } = this.store.createExecution({
      workflowName: workflow.name,
      workflowVersion: workflow.version,
      input: parsed.data,
      idempotencyKey: options.idempotencyKey,
    });

    if (replayed) {
      return { execution, replayed: true };
    }

    const finished = await this.execute(workflow, execution, parsed.data);
    return { execution: finished, replayed: false };
  }

  public async resume(executionId: string): Promise<ExecutionRecord> {
    if (this.activeExecutions.has(executionId)) {
      throw new ConflictError(
        `Execution "${executionId}" is currently running and cannot be resumed concurrently.`,
      );
    }

    const execution = this.store.getExecution(executionId);
    if (
      execution.status === "COMPLETED" ||
      execution.status === "COMPENSATED" ||
      execution.status === "FAILED" ||
      execution.status === "CANCELLED"
    ) {
      throw new ConflictError(
        `Execution "${executionId}" is already in terminal state "${execution.status}" and cannot be resumed.`,
      );
    }

    const workflow = this.getWorkflow(execution.workflowName);
    const parsed = workflow.inputSchema.safeParse(execution.input);
    if (!parsed.success) {
      throw new ValidationError(
        `Persisted input for execution "${executionId}" failed schema validation.`,
      );
    }

    return this.execute(workflow, execution, parsed.data);
  }

  public cancel(executionId: string): ExecutionRecord {
    return this.store.requestCancellation(executionId);
  }

  public getExecution(executionId: string): ExecutionRecord {
    return this.store.getExecution(executionId);
  }

  public getEvents(executionId: string): WorkflowEvent[] {
    return this.store.getEvents(executionId);
  }

  public listExecutions(filter?: Parameters<SQLiteEventStore["listExecutions"]>[0]): {
    items: ExecutionRecord[];
    total: number;
  } {
    return this.store.listExecutions(filter);
  }

  private async execute(
    workflow: WorkflowDefinition,
    execution: ExecutionRecord,
    typedInput: unknown,
  ): Promise<ExecutionRecord> {
    if (this.activeExecutions.has(execution.id)) {
      throw new ConflictError(
        `Execution "${execution.id}" is already running in this engine instance.`,
      );
    }
    this.activeExecutions.add(execution.id);

    try {
      return await this.runExecutionLocked(workflow, execution, typedInput);
    } finally {
      this.activeExecutions.delete(execution.id);
    }
  }

  private async runExecutionLocked(
    workflow: WorkflowDefinition,
    execution: ExecutionRecord,
    typedInput: unknown,
  ): Promise<ExecutionRecord> {
    const existingEvents = this.store.getEvents(execution.id);

    const completedSteps = new Map<string, unknown>();
    const evaluatedBranches = new Map<string, boolean>();
    const completedTimers = new Set<string>();
    const completedCompensations = new Set<string>();
    const priorAttempts = new Map<string, number>();

    let hasStartedEvent = false;
    let hasCompensationEvents = execution.status === "COMPENSATING";
    for (const evt of existingEvents) {
      if (evt.eventType === "WORKFLOW_STARTED") {
        hasStartedEvent = true;
      } else if (evt.eventType === "STEP_COMPLETED" && evt.stepName !== null) {
        completedSteps.set(evt.stepName, evt.payload["output"]);
      } else if (
        evt.eventType === "STEP_STARTED" &&
        evt.stepName !== null &&
        evt.attempt !== null
      ) {
        priorAttempts.set(
          evt.stepName,
          Math.max(priorAttempts.get(evt.stepName) ?? 0, evt.attempt),
        );
      } else if (evt.eventType === "BRANCH_EVALUATED" && evt.stepName !== null) {
        evaluatedBranches.set(evt.stepName, Boolean(evt.payload["result"]));
      } else if (evt.eventType === "TIMER_COMPLETED" && evt.stepName !== null) {
        completedTimers.add(evt.stepName);
      } else if (
        evt.eventType === "COMPENSATION_STARTED" ||
        evt.eventType === "COMPENSATION_COMPLETED" ||
        evt.eventType === "COMPENSATION_FAILED"
      ) {
        hasCompensationEvents = true;
        if (evt.eventType === "COMPENSATION_COMPLETED" && evt.stepName !== null) {
          completedCompensations.add(evt.stepName);
        }
      }
    }

    const compensationOnly = hasCompensationEvents;
    if (!compensationOnly) {
      this.store.updateExecutionStatus(execution.id, "RUNNING");
    }
    if (!hasStartedEvent) {
      this.store.appendEvent({
        executionId: execution.id,
        eventType: "WORKFLOW_STARTED",
        payload: {
          workflowName: workflow.name,
          workflowVersion: workflow.version,
        },
      });
    }

    const compensations: RegisteredCompensation[] = [];
    const seenStepNames = new Set<string>();

    const checkCancelled = (): void => {
      if (this.store.isCancelRequested(execution.id)) {
        throw new WorkflowCancelledError(execution.id);
      }
    };

    const ctx: WorkflowContext = {
      executionId: execution.id,
      workflowName: workflow.name,
      workflowVersion: workflow.version,
      checkCancelled,

      step: async <TOutput>(
        name: string,
        fn: (stepCtx: {
          executionId: string;
          stepName: string;
          attempt: number;
          signal: AbortSignal;
        }) => Promise<TOutput>,
        options: StepOptions<TOutput> = {},
      ): Promise<TOutput> => {
        if (!name.trim()) {
          throw new ValidationError("Step name cannot be empty.");
        }
        if (seenStepNames.has(name)) {
          throw new ValidationError(
            `Duplicate step name "${name}" in workflow "${workflow.name}". Step names must be unique per execution.`,
          );
        }
        seenStepNames.add(name);

        const registerCompensate = (output: TOutput): void => {
          if (options.compensate !== undefined) {
            const compFn = options.compensate;
            const compCtx: CompensationContext = {
              executionId: execution.id,
              stepName: name,
            };
            compensations.push({
              stepName: name,
              run: () => compFn(output, compCtx),
            });
          }
        };

        // Deterministic replay: return cached output without re-executing side effects
        if (completedSteps.has(name)) {
          const cached = completedSteps.get(name) as TOutput;
          registerCompensate(cached);
          return cached;
        }

        // If the execution already entered compensation, never run new forward steps
        if (compensationOnly) {
          throw new CompensationResumeSignal();
        }

        const policy = resolveRetryPolicy(options.retry);
        const startAttempt = Math.min(policy.maxAttempts, (priorAttempts.get(name) ?? 0) + 1);
        let lastError: unknown;

        for (let attempt = startAttempt; attempt <= policy.maxAttempts; attempt += 1) {
          checkCancelled();
          this.store.appendEvent({
            executionId: execution.id,
            eventType: "STEP_STARTED",
            stepName: name,
            attempt,
            payload: { maxAttempts: policy.maxAttempts },
          });

          try {
            const rawOutput = await runWithTimeout(name, options.timeoutMs, (signal) =>
              fn({
                executionId: execution.id,
                stepName: name,
                attempt,
                signal,
              }),
            );

            let validatedOutput: unknown = rawOutput;
            if (options.outputSchema !== undefined) {
              const check = options.outputSchema.safeParse(rawOutput);
              if (!check.success) {
                throw new NonRetryableError(
                  `Step "${name}" produced invalid output: ${check.error.message}`,
                );
              }
              validatedOutput = check.data;
            }

            this.store.appendEvent({
              executionId: execution.id,
              eventType: "STEP_COMPLETED",
              stepName: name,
              attempt,
              payload: { output: validatedOutput },
            });
            completedSteps.set(name, validatedOutput);
            registerCompensate(validatedOutput as TOutput);
            return validatedOutput as TOutput;
          } catch (err: unknown) {
            if (err instanceof ProcessCrashSimulationError) {
              // Simulate abrupt crash: do not record failure or run compensations
              throw err;
            }
            if (err instanceof WorkflowCancelledError) {
              throw err;
            }

            lastError = err;
            const nonRetryable = err instanceof NonRetryableError;
            const hasMoreAttempts = !nonRetryable && attempt < policy.maxAttempts;

            this.store.appendEvent({
              executionId: execution.id,
              eventType: "STEP_FAILED",
              stepName: name,
              attempt,
              payload: {
                error: errorMessageOf(err),
                retryable: hasMoreAttempts,
              },
            });

            if (!hasMoreAttempts) {
              throw err;
            }

            const delayMs = computeRetryDelayMs(attempt, policy, this.randomFn);
            this.store.appendEvent({
              executionId: execution.id,
              eventType: "STEP_RETRY_SCHEDULED",
              stepName: name,
              attempt: attempt + 1,
              payload: { delayMs },
            });
            await this.sleepFn(delayMs);
          }
        }

        throw lastError;
      },

      parallel: async <const TBranches extends readonly (() => Promise<unknown>)[]>(
        branches: TBranches,
      ): Promise<{ -readonly [K in keyof TBranches]: Awaited<ReturnType<TBranches[K]>> }> => {
        checkCancelled();
        const results = await Promise.allSettled(branches.map((branch) => branch()));
        const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        if (rejected !== undefined) {
          throw rejected.reason;
        }
        const values = results.map((r) => (r as PromiseFulfilledResult<unknown>).value);
        return values as {
          -readonly [K in keyof TBranches]: Awaited<ReturnType<TBranches[K]>>;
        };
      },

      when: async <TThen, TElse = undefined>(
        name: string,
        condition: boolean | (() => boolean),
        onTrue: () => Promise<TThen>,
        onFalse?: () => Promise<TElse>,
      ): Promise<TThen | TElse> => {
        checkCancelled();
        let decision: boolean;
        if (evaluatedBranches.has(name)) {
          decision = evaluatedBranches.get(name) ?? false;
        } else {
          decision = typeof condition === "function" ? condition() : condition;
          evaluatedBranches.set(name, decision);
          this.store.appendEvent({
            executionId: execution.id,
            eventType: "BRANCH_EVALUATED",
            stepName: name,
            payload: { result: decision },
          });
        }

        if (decision) {
          return onTrue();
        }
        if (onFalse !== undefined) {
          return onFalse();
        }
        return undefined as TElse;
      },

      sleep: async (name: string, durationMs: number): Promise<void> => {
        checkCancelled();
        if (completedTimers.has(name)) {
          return;
        }
        if (compensationOnly) {
          throw new CompensationResumeSignal();
        }
        if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 60_000) {
          throw new ValidationError(
            `sleep durationMs for "${name}" must be between 0 and 60000ms (got ${durationMs}).`,
          );
        }
        const totalMs = Math.floor(durationMs);
        const sliceMs = 25;
        let remaining = totalMs;
        while (remaining > 0) {
          checkCancelled();
          const stepMs = Math.min(sliceMs, remaining);
          await this.sleepFn(stepMs);
          remaining -= stepMs;
        }
        checkCancelled();
        completedTimers.add(name);
        this.store.appendEvent({
          executionId: execution.id,
          eventType: "TIMER_COMPLETED",
          stepName: name,
          payload: { durationMs: totalMs },
        });
      },
    };

    try {
      if (!compensationOnly) {
        checkCancelled();
      }
      const output = await workflow.run(ctx, typedInput);
      if (compensationOnly) {
        throw new CompensationResumeSignal();
      }
      checkCancelled();
      this.store.appendEvent({
        executionId: execution.id,
        eventType: "WORKFLOW_COMPLETED",
        payload: { output },
      });
      return this.store.updateExecutionStatus(execution.id, "COMPLETED", {
        output,
        errorMessage: null,
        completed: true,
      });
    } catch (err: unknown) {
      if (err instanceof ProcessCrashSimulationError) {
        // Leave execution in RUNNING state so a subsequent resume() recovers from SQLite events
        throw err;
      }

      const isCancelled = err instanceof WorkflowCancelledError;
      const errMsg =
        err instanceof CompensationResumeSignal
          ? (execution.errorMessage ?? "Resumed pending compensations")
          : errorMessageOf(err);

      // Run saga compensations in LIFO order
      if (compensations.length > 0) {
        this.store.updateExecutionStatus(execution.id, "COMPENSATING", {
          errorMessage: errMsg,
        });

        let compensationFailed = false;
        for (let i = compensations.length - 1; i >= 0; i -= 1) {
          const comp = compensations[i];
          if (comp === undefined || completedCompensations.has(comp.stepName)) {
            continue;
          }
          this.store.appendEvent({
            executionId: execution.id,
            eventType: "COMPENSATION_STARTED",
            stepName: comp.stepName,
            payload: {},
          });
          try {
            await comp.run();
            completedCompensations.add(comp.stepName);
            this.store.appendEvent({
              executionId: execution.id,
              eventType: "COMPENSATION_COMPLETED",
              stepName: comp.stepName,
              payload: {},
            });
          } catch (compErr: unknown) {
            if (compErr instanceof ProcessCrashSimulationError) {
              throw compErr;
            }
            compensationFailed = true;
            this.store.appendEvent({
              executionId: execution.id,
              eventType: "COMPENSATION_FAILED",
              stepName: comp.stepName,
              payload: { error: errorMessageOf(compErr) },
            });
          }
        }

        if (isCancelled) {
          this.store.appendEvent({
            executionId: execution.id,
            eventType: "WORKFLOW_CANCELLED",
            payload: { reason: errMsg, compensated: !compensationFailed },
          });
          return this.store.updateExecutionStatus(execution.id, "CANCELLED", {
            errorMessage: errMsg,
            completed: true,
          });
        }

        if (!compensationFailed) {
          this.store.appendEvent({
            executionId: execution.id,
            eventType: "WORKFLOW_COMPENSATED",
            payload: { reason: errMsg },
          });
          return this.store.updateExecutionStatus(execution.id, "COMPENSATED", {
            errorMessage: errMsg,
            completed: true,
          });
        }
      }

      if (isCancelled) {
        this.store.appendEvent({
          executionId: execution.id,
          eventType: "WORKFLOW_CANCELLED",
          payload: { reason: errMsg },
        });
        return this.store.updateExecutionStatus(execution.id, "CANCELLED", {
          errorMessage: errMsg,
          completed: true,
        });
      }

      this.store.appendEvent({
        executionId: execution.id,
        eventType: "WORKFLOW_FAILED",
        payload: { error: errMsg },
      });
      return this.store.updateExecutionStatus(execution.id, "FAILED", {
        errorMessage: errMsg,
        completed: true,
      });
    }
  }
}
