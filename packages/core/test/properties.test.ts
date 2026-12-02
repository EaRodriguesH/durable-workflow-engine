import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  canonicalJson,
  computeInputHash,
  computeRetryDelayMs,
  defineWorkflow,
  NonRetryableError,
  resolveRetryPolicy,
  SQLiteEventStore,
  WorkflowEngine,
} from "../src/index.js";

describe("Property-based invariants (fast-check)", () => {
  it("computeRetryDelayMs is always an integer strictly within [0, maxDelayMs]", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 60_000 }),
        fc.double({ min: 1, max: 5, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (attempt, initialDelayMs, extraMax, backoffMultiplier, jitterRatio, randVal) => {
          const policy = resolveRetryPolicy({
            maxAttempts: 10,
            initialDelayMs,
            maxDelayMs: initialDelayMs + extraMax,
            backoffMultiplier,
            jitterRatio,
          });
          const delay = computeRetryDelayMs(attempt, policy, () => randVal);
          expect(Number.isInteger(delay)).toBe(true);
          expect(delay).toBeGreaterThanOrEqual(0);
          expect(delay).toBeLessThanOrEqual(policy.maxDelayMs);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("canonicalJson and computeInputHash are invariant to object key insertion order", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ minLength: 1, maxLength: 12 }), fc.integer(), {
          minKeys: 1,
          maxKeys: 8,
        }),
        (obj) => {
          const reversed = Object.fromEntries(Object.entries(obj).reverse());
          expect(canonicalJson(obj)).toBe(canonicalJson(reversed));
          expect(computeInputHash("wf", obj)).toBe(computeInputHash("wf", reversed));
        },
      ),
      { numRuns: 150 },
    );
  });

  it("event log indices are strictly monotonic 0..N-1 and Idempotency-Key replays without duplicating events", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
        fc.stringMatching(/^[a-z0-9]{4,16}$/),
        async (stepOutcomes, idemKey) => {
          const store = new SQLiteEventStore(":memory:");
          try {
            const wf = defineWorkflow({
              name: "prop-wf",
              version: "1.0.0",
              description: "Property test workflow",
              inputSchema: z.object({ outcomes: z.array(z.boolean()) }),
              run: async (ctx, input) => {
                for (let i = 0; i < input.outcomes.length; i += 1) {
                  const ok = input.outcomes[i] ?? true;
                  await ctx.step(
                    `step-${i}`,
                    () =>
                      ok
                        ? Promise.resolve({ idx: i })
                        : Promise.reject(new NonRetryableError(`fail-${i}`)),
                    {
                      compensate: () => Promise.resolve(),
                    },
                  );
                }
                return { completed: input.outcomes.length };
              },
            });

            const engine = new WorkflowEngine(store).register(wf);
            const first = await engine.start(
              "prop-wf",
              { outcomes: stepOutcomes },
              { idempotencyKey: idemKey },
            );
            const eventsAfterFirst = engine.getEvents(first.execution.id);

            // Strictly contiguous event_index 0..N-1
            expect(eventsAfterFirst.map((e) => e.eventIndex)).toEqual(
              eventsAfterFirst.map((_e, idx) => idx),
            );

            // Replay with same Idempotency-Key must not append new events
            const second = await engine.start(
              "prop-wf",
              { outcomes: stepOutcomes },
              { idempotencyKey: idemKey },
            );
            expect(second.replayed).toBe(true);
            expect(second.execution.id).toBe(first.execution.id);
            expect(engine.getEvents(first.execution.id)).toHaveLength(eventsAfterFirst.length);
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
