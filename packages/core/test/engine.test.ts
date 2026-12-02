import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ConflictError,
  createOrderFulfillmentWorkflow,
  defineWorkflow,
  invoiceSettlementWorkflow,
  NonRetryableError,
  orderFulfillmentWorkflow,
  ProcessCrashSimulationError,
  SQLiteEventStore,
  WorkflowEngine,
} from "../src/index.js";

const tempDirs: string[] = [];

function createTempDbPath(filename = "engine.db"): string {
  const dir = mkdtempSync(join(tmpdir(), "dwe-test-"));
  tempDirs.push(dir);
  return join(dir, filename);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("WorkflowEngine core & example workflows", () => {
  it("executes order-fulfillment with retries, parallel steps, and high-value branch", async () => {
    const store = new SQLiteEventStore(":memory:");
    const engine = new WorkflowEngine(store, {
      randomFn: () => 0.5,
      sleepFn: () => Promise.resolve(),
    }).register(orderFulfillmentWorkflow);

    const result = await engine.start("order-fulfillment", {
      orderId: "ORD-9001",
      customerId: "cust-01",
      currency: "BRL",
      items: [{ sku: "LAPTOP-PRO", quantity: 2, unitPriceCents: 300_000 }],
      simulatePaymentTransientFailures: 2,
      simulateDispatchFailure: false,
    });

    expect(result.replayed).toBe(false);
    expect(result.execution.status).toBe("COMPLETED");
    expect(result.execution.output).toMatchObject({
      orderId: "ORD-9001",
      totalCents: 600_000,
      highValueReviewed: true,
      paymentId: "pay_ORD-9001_3",
    });

    const events = engine.getEvents(result.execution.id);
    const retryEvents = events.filter((e) => e.eventType === "STEP_RETRY_SCHEDULED");
    expect(retryEvents).toHaveLength(2);
    expect(
      events.some((e) => e.eventType === "BRANCH_EVALUATED" && e.stepName === "high-value-review"),
    ).toBe(true);
    store.close();
  });

  it("executes LIFO saga compensations when dispatch fails", async () => {
    const store = new SQLiteEventStore(":memory:");
    const compensationLog: string[] = [];
    const wf = createOrderFulfillmentWorkflow({
      onCompensate: (stepName) => {
        compensationLog.push(stepName);
      },
    });
    const engine = new WorkflowEngine(store, {
      sleepFn: () => Promise.resolve(),
    }).register(wf);

    const { execution } = await engine.start("order-fulfillment", {
      orderId: "ORD-SAGA",
      customerId: "cust-02",
      currency: "BRL",
      items: [{ sku: "BOOK-01", quantity: 1, unitPriceCents: 12_000 }],
      simulateDispatchFailure: true,
    });

    expect(execution.status).toBe("COMPENSATED");
    expect(compensationLog).toEqual(["charge-payment", "reserve-inventory"]);

    const events = engine.getEvents(execution.id);
    const compCompleted = events
      .filter((e) => e.eventType === "COMPENSATION_COMPLETED")
      .map((e) => e.stepName);
    expect(compCompleted).toEqual(["charge-payment", "reserve-inventory"]);
    store.close();
  });

  it("executes invoice-settlement workflow with tax withholding and parallel notifications", async () => {
    const store = new SQLiteEventStore(":memory:");
    const engine = new WorkflowEngine(store).register(invoiceSettlementWorkflow);

    const { execution } = await engine.start("invoice-settlement", {
      invoiceId: "INV-500",
      merchantId: "loja-alpha",
      grossAmountCents: 100_000,
      currency: "BRL",
      feeBps: 250,
      taxExempt: false,
    });

    expect(execution.status).toBe("COMPLETED");
    expect(execution.output).toMatchObject({
      grossAmountCents: 100_000,
      feeCents: 2_500,
      taxWithheldCents: 1_500,
      netAmountCents: 96_000,
      notificationsSent: ["email", "webhook"],
    });

    const exemptAndFailed = await engine.start("invoice-settlement", {
      invoiceId: "INV-501",
      merchantId: "loja-beta",
      grossAmountCents: 50_000,
      currency: "BRL",
      feeBps: 200,
      taxExempt: true,
      simulateNotificationFailure: true,
    });
    expect(exemptAndFailed.execution.status).toBe("COMPENSATED");
    store.close();
  });

  it("enforces step timeout and output schema validation", async () => {
    const store = new SQLiteEventStore(":memory:");
    const slowWorkflow = defineWorkflow({
      name: "timeout-demo",
      version: "1.0.0",
      description: "Tests timeout enforcement",
      inputSchema: z.object({ mode: z.enum(["timeout", "bad-output"]) }),
      run: async (ctx, input) => {
        if (input.mode === "timeout") {
          return ctx.step(
            "slow-step",
            () =>
              new Promise((resolve) => {
                setTimeout(() => {
                  resolve("late");
                }, 200);
              }),
            { timeoutMs: 25, retry: { maxAttempts: 1 } },
          );
        }
        return ctx.step(
          "bad-schema-step",
          () => Promise.resolve({ count: "not-a-number" } as unknown as { count: number }),
          { outputSchema: z.object({ count: z.number().int() }), retry: { maxAttempts: 3 } },
        );
      },
    });

    const engine = new WorkflowEngine(store).register(slowWorkflow);

    const timedOut = await engine.start("timeout-demo", { mode: "timeout" });
    expect(timedOut.execution.status).toBe("FAILED");
    expect(timedOut.execution.errorMessage).toContain("timed out");

    const badSchema = await engine.start("timeout-demo", { mode: "bad-output" });
    expect(badSchema.execution.status).toBe("FAILED");
    expect(badSchema.execution.errorMessage).toContain("invalid output");
    // Output schema mismatch is NonRetryable -> only 1 attempt
    const attempts = engine
      .getEvents(badSchema.execution.id)
      .filter((e) => e.eventType === "STEP_STARTED");
    expect(attempts).toHaveLength(1);
    store.close();
  });

  it("recovers deterministically after a simulated mid-execution crash without re-running completed steps", async () => {
    const dbPath = createTempDbPath("crash-recovery.db");
    let step1Calls = 0;
    let step2Calls = 0;
    let step3Calls = 0;
    let shouldCrash = true;

    const buildCrashWorkflow = () =>
      defineWorkflow({
        name: "crash-test",
        version: "1.0.0",
        description: "Crash recovery test workflow",
        inputSchema: z.object({ payload: z.string() }),
        run: async (ctx, input) => {
          const a = await ctx.step("step-1", () => {
            step1Calls += 1;
            return Promise.resolve({ first: input.payload.toUpperCase() });
          });
          await ctx.sleep("pause-1", 1);
          const b = await ctx.step("step-2", () => {
            step2Calls += 1;
            return Promise.resolve({ second: `${a.first}-ok` });
          });
          const c = await ctx.step("step-3", () => {
            step3Calls += 1;
            if (shouldCrash) {
              throw new ProcessCrashSimulationError("Simulated SIGKILL during step-3");
            }
            return Promise.resolve({ final: `${b.second}-done` });
          });
          return c;
        },
      });

    // Run 1: crashes abruptly during step-3
    const store1 = new SQLiteEventStore(dbPath);
    const engine1 = new WorkflowEngine(store1, {
      sleepFn: () => Promise.resolve(),
    }).register(buildCrashWorkflow());

    await expect(engine1.start("crash-test", { payload: "alpha" })).rejects.toThrow(
      ProcessCrashSimulationError,
    );

    const runningList = engine1.listExecutions({ status: "RUNNING" });
    expect(runningList.total).toBe(1);
    const crashedExecId = runningList.items[0]?.id;
    expect(crashedExecId).toBeDefined();
    store1.close();

    // Run 2: brand-new store & engine instance opens the same SQLite file and resumes
    shouldCrash = false;
    const store2 = new SQLiteEventStore(dbPath);
    const engine2 = new WorkflowEngine(store2, {
      sleepFn: () => Promise.resolve(),
    }).register(buildCrashWorkflow());

    const resumed = await engine2.resume(crashedExecId ?? "");
    expect(resumed.status).toBe("COMPLETED");
    expect(resumed.output).toEqual({ final: "ALPHA-ok-done" });

    // Crucial durability proof: steps 1 and 2 were replayed from SQLite, NEVER re-executed
    expect(step1Calls).toBe(1);
    expect(step2Calls).toBe(1);
    expect(step3Calls).toBe(2);

    // Resuming an already completed execution throws 409 Conflict
    await expect(engine2.resume(resumed.id)).rejects.toThrow(ConflictError);
    store2.close();
  });

  it("compensates pre-crash steps in LIFO order if a post-crash step fails permanently", async () => {
    const dbPath = createTempDbPath("crash-saga.db");
    const compensated: string[] = [];
    let crashNow = true;

    const buildSagaCrashWf = () =>
      defineWorkflow({
        name: "crash-saga",
        version: "1.0.0",
        description: "Saga compensation across crash boundary",
        inputSchema: z.object({ id: z.string() }),
        run: async (ctx, input) => {
          await ctx.step("debit-wallet", () => Promise.resolve({ tx: `tx_${input.id}` }), {
            compensate: () => {
              compensated.push("debit-wallet");
              return Promise.resolve();
            },
          });
          await ctx.step("lock-stock", () => Promise.resolve({ lock: `lk_${input.id}` }), {
            compensate: () => {
              compensated.push("lock-stock");
              return Promise.resolve();
            },
          });
          await ctx.step("confirm-external", () => {
            if (crashNow) {
              throw new ProcessCrashSimulationError();
            }
            return Promise.reject(new NonRetryableError("External provider permanently rejected"));
          });
          return { ok: true };
        },
      });

    const store1 = new SQLiteEventStore(dbPath);
    const engine1 = new WorkflowEngine(store1).register(buildSagaCrashWf());
    await expect(engine1.start("crash-saga", { id: "42" })).rejects.toThrow(
      ProcessCrashSimulationError,
    );
    const execId = engine1.listExecutions({ status: "RUNNING" }).items[0]?.id ?? "";
    store1.close();

    crashNow = false;
    const store2 = new SQLiteEventStore(dbPath);
    const engine2 = new WorkflowEngine(store2).register(buildSagaCrashWf());
    const finalExec = await engine2.resume(execId);

    expect(finalExec.status).toBe("COMPENSATED");
    expect(compensated).toEqual(["lock-stock", "debit-wallet"]);
    store2.close();
  });

  it("supports cooperative cancellation with compensation", async () => {
    const store = new SQLiteEventStore(":memory:");
    const compensated: string[] = [];
    const engineRef: { current?: WorkflowEngine } = {};

    const cancellableWf = defineWorkflow({
      name: "cancel-demo",
      version: "1.0.0",
      description: "Cooperative cancel test",
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step(
          "first-step",
          () => {
            engineRef.current?.cancel(ctx.executionId);
            return Promise.resolve("done");
          },
          {
            compensate: () => {
              compensated.push("first-step");
              return Promise.resolve();
            },
          },
        );
        await ctx.step("second-step", () => Promise.resolve("should-not-run"));
        return { ok: true };
      },
    });

    const engine = new WorkflowEngine(store).register(cancellableWf);
    engineRef.current = engine;
    const { execution } = await engine.start("cancel-demo", {});

    expect(execution.status).toBe("CANCELLED");
    expect(compensated).toEqual(["first-step"]);
    store.close();
  });

  it("rejects concurrent resume() calls with ConflictError without duplicating side effects (A1)", async () => {
    const store = new SQLiteEventStore(":memory:");
    let crashFirst = true;
    let step2Calls = 0;

    const wf = defineWorkflow({
      name: "concurrent-resume",
      version: "1.0.0",
      description: "Tests concurrent resume locking",
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step("s1", () => Promise.resolve("ok"));
        await ctx.step("s2", async () => {
          if (crashFirst) {
            throw new ProcessCrashSimulationError();
          }
          step2Calls += 1;
          await new Promise((resolve) => {
            setTimeout(resolve, 60);
          });
          return "done";
        });
        return { ok: true };
      },
    });

    const engine = new WorkflowEngine(store).register(wf);
    await expect(engine.start("concurrent-resume", {})).rejects.toThrow(
      ProcessCrashSimulationError,
    );
    const execId = engine.listExecutions({ status: "RUNNING" }).items[0]?.id ?? "";

    crashFirst = false;
    const [r1, r2] = await Promise.allSettled([engine.resume(execId), engine.resume(execId)]);
    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(ConflictError);
    expect(step2Calls).toBe(1);
    store.close();
  });

  it("prevents forward execution after compensation failure or mid-compensation crash (A2)", async () => {
    // Part 1: compensation fails -> FAILED is terminal and cannot resume forward
    const store1 = new SQLiteEventStore(":memory:");
    const wfCompFail = defineWorkflow({
      name: "comp-fail-wf",
      version: "1.0.0",
      description: "Compensation failure terminal test",
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.step("a", () => Promise.resolve("a"), {
          compensate: () => Promise.resolve(),
        });
        await ctx.step("b", () => Promise.resolve("b"), {
          compensate: () => Promise.reject(new Error("compB failed")),
        });
        await ctx.step("c", () => Promise.reject(new NonRetryableError("c failed")));
        return { ok: true };
      },
    });

    const engine1 = new WorkflowEngine(store1).register(wfCompFail);
    const res1 = await engine1.start("comp-fail-wf", {});
    expect(res1.execution.status).toBe("FAILED");
    await expect(engine1.resume(res1.execution.id)).rejects.toThrow(ConflictError);
    store1.close();

    // Part 2: crash during compensation -> status COMPENSATING -> resume finishes pending compensations ONLY
    const dbPath = createTempDbPath("crash-during-comp.db");
    let crashInCompA = true;
    let stepCCalls = 0;
    const compRan: string[] = [];

    const buildWf = () =>
      defineWorkflow({
        name: "crash-in-comp",
        version: "1.0.0",
        description: "Crash mid-compensation test",
        inputSchema: z.object({}),
        run: async (ctx) => {
          await ctx.step("a", () => Promise.resolve("a"), {
            compensate: () => {
              if (crashInCompA) {
                throw new ProcessCrashSimulationError("Crash during compA");
              }
              compRan.push("a");
              return Promise.resolve();
            },
          });
          await ctx.step("b", () => Promise.resolve("b"), {
            compensate: () => {
              compRan.push("b");
              return Promise.resolve();
            },
          });
          await ctx.step("c", () => {
            stepCCalls += 1;
            return Promise.reject(new NonRetryableError("c failed"));
          });
          return { ok: true };
        },
      });

    const store2a = new SQLiteEventStore(dbPath);
    const engine2a = new WorkflowEngine(store2a).register(buildWf());
    await expect(engine2a.start("crash-in-comp", {})).rejects.toThrow(ProcessCrashSimulationError);
    const compensatingId = engine2a.listExecutions({ status: "COMPENSATING" }).items[0]?.id ?? "";
    expect(compensatingId).not.toBe("");
    store2a.close();

    crashInCompA = false;
    const store2b = new SQLiteEventStore(dbPath);
    const engine2b = new WorkflowEngine(store2b).register(buildWf());
    const resumed = await engine2b.resume(compensatingId);

    expect(resumed.status).toBe("COMPENSATED");
    // b was compensated before crash (not re-run), a was compensated on resume, c never re-ran
    expect(compRan).toEqual(["b", "a"]);
    expect(stepCCalls).toBe(1);
    store2b.close();
  });

  it("waits for parallel siblings to settle on failure and compensates completed siblings (A3)", async () => {
    const store = new SQLiteEventStore(":memory:");
    const compensated: string[] = [];

    const parallelFailWf = defineWorkflow({
      name: "parallel-sibling-fail",
      version: "1.0.0",
      description: "Parallel sibling settlement test",
      inputSchema: z.object({}),
      run: async (ctx) => {
        await ctx.parallel([
          () =>
            ctx.step("fast-fail", async () => {
              await new Promise((resolve) => {
                setTimeout(resolve, 10);
              });
              throw new NonRetryableError("fast branch failed");
            }),
          () =>
            ctx.step(
              "slow-sibling",
              async () => {
                await new Promise((resolve) => {
                  setTimeout(resolve, 60);
                });
                return { reserved: true };
              },
              {
                compensate: () => {
                  compensated.push("slow-sibling");
                  return Promise.resolve();
                },
              },
            ),
        ]);
        return { ok: true };
      },
    });

    const engine = new WorkflowEngine(store).register(parallelFailWf);
    const { execution } = await engine.start("parallel-sibling-fail", {});
    expect(execution.status).toBe("COMPENSATED");
    expect(compensated).toEqual(["slow-sibling"]);

    // Wait briefly to confirm no stray events are appended after terminal event
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    const events = engine.getEvents(execution.id);
    expect(events.at(-1)?.eventType).toBe("WORKFLOW_COMPENSATED");
    store.close();
  });

  it("interrupts ctx.sleep on cancel and rejects durations above 60000ms (M2, M3)", async () => {
    const store = new SQLiteEventStore(":memory:");
    const sleepWf = defineWorkflow({
      name: "sleep-cancel-wf",
      version: "1.0.0",
      description: "Sleep cancellation and bounds test",
      inputSchema: z.object({ ms: z.number() }),
      run: async (ctx, input) => {
        await ctx.sleep("nap", input.ms);
        return { woke: true };
      },
    });

    const engine = new WorkflowEngine(store).register(sleepWf);

    // M3: reject > 60_000ms
    const tooLong = await engine.start("sleep-cancel-wf", { ms: 3_600_000 });
    expect(tooLong.execution.status).toBe("FAILED");
    expect(tooLong.execution.errorMessage).toContain("60000ms");

    // M2: cancel during 5000ms sleep finishes quickly as CANCELLED
    const startedAt = Date.now();
    const runPromise = engine.start("sleep-cancel-wf", { ms: 5_000 });
    await new Promise((resolve) => {
      setTimeout(resolve, 40);
    });
    const runningId = engine.listExecutions({ status: "RUNNING" }).items[0]?.id ?? "";
    expect(runningId).not.toBe("");
    engine.cancel(runningId);

    const { execution } = await runPromise;
    const elapsedMs = Date.now() - startedAt;
    expect(execution.status).toBe("CANCELLED");
    expect(elapsedMs).toBeLessThan(1_000);
    store.close();
  });
});
