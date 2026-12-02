import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  defineWorkflow,
  ProcessCrashSimulationError,
  SQLiteEventStore,
  WorkflowEngine,
} from "@dwe/core";

import { buildServer } from "../src/index.js";

describe("Fastify API integration", () => {
  it("handles health, OpenAPI docs, workflows, idempotent execution, timeline, and errors", async () => {
    const app = await buildServer({ dbPath: ":memory:" });
    try {
      const health = await app.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toMatchObject({ status: "ok", workflowsRegistered: 2 });

      const openapi = await app.inject({ method: "GET", url: "/docs/json" });
      expect(openapi.statusCode).toBe(200);
      const spec = openapi.json<{
        openapi: string;
        paths: Record<
          string,
          {
            post?: {
              requestBody?: unknown;
              parameters?: { name: string; in: string }[];
              responses?: Record<string, unknown>;
            };
          }
        >;
      }>();
      expect(spec.openapi).toBe("3.1.0");
      const postExec = spec.paths["/api/v1/executions"]?.post;
      expect(postExec?.requestBody).toBeDefined();
      expect(
        postExec?.parameters?.some((p) => p.in === "header" && p.name === "idempotency-key"),
      ).toBe(true);
      expect(postExec?.responses?.["201"]).toBeDefined();
      expect(postExec?.responses?.["200"]).toBeDefined();
      expect(postExec?.responses?.["409"]).toBeDefined();

      // Unknown route returns 404 in RFC 7807 (B1)
      const unknownRoute = await app.inject({ method: "GET", url: "/api/v1/does-not-exist" });
      expect(unknownRoute.statusCode).toBe(404);
      expect(unknownRoute.headers["content-type"]).toContain("application/problem+json");

      const wfList = await app.inject({ method: "GET", url: "/api/v1/workflows" });
      expect(wfList.statusCode).toBe(200);
      const wfNames = wfList.json<{ items: { name: string }[] }>().items.map((w) => w.name);
      expect(wfNames).toEqual(["invoice-settlement", "order-fulfillment"]);

      const payload = {
        workflowName: "order-fulfillment",
        input: {
          orderId: "ORD-API-1",
          customerId: "cust-api",
          currency: "BRL",
          items: [{ sku: "SKU-1", quantity: 1, unitPriceCents: 15_000 }],
        },
      };

      // First call -> 201 Created
      const created = await app.inject({
        method: "POST",
        url: "/api/v1/executions",
        headers: { "idempotency-key": "api-idem-1" },
        payload,
      });
      expect(created.statusCode).toBe(201);
      const createdBody = created.json<{
        replayed: boolean;
        execution: { id: string; status: string };
      }>();
      expect(createdBody.replayed).toBe(false);
      expect(createdBody.execution.status).toBe("COMPLETED");

      // Exact replay -> 200 OK
      const replayed = await app.inject({
        method: "POST",
        url: "/api/v1/executions",
        headers: { "idempotency-key": "api-idem-1" },
        payload,
      });
      expect(replayed.statusCode).toBe(200);
      expect(replayed.json<{ replayed: boolean }>().replayed).toBe(true);

      // Divergent payload with same key -> 409 Conflict (RFC 7807)
      const conflict = await app.inject({
        method: "POST",
        url: "/api/v1/executions",
        headers: { "idempotency-key": "api-idem-1" },
        payload: {
          workflowName: "order-fulfillment",
          input: {
            orderId: "ORD-API-DIFF",
            customerId: "cust-api",
            currency: "BRL",
            items: [{ sku: "SKU-1", quantity: 1, unitPriceCents: 15_000 }],
          },
        },
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.headers["content-type"]).toContain("application/problem+json");

      // Get execution + timeline events
      const execId = createdBody.execution.id;
      const detail = await app.inject({ method: "GET", url: `/api/v1/executions/${execId}` });
      expect(detail.statusCode).toBe(200);

      const events = await app.inject({
        method: "GET",
        url: `/api/v1/executions/${execId}/events`,
      });
      expect(events.statusCode).toBe(200);
      expect(events.json<{ total: number }>().total).toBeGreaterThanOrEqual(8);

      // List executions with filter
      const list = await app.inject({
        method: "GET",
        url: "/api/v1/executions?status=COMPLETED&workflowName=order-fulfillment",
      });
      expect(list.statusCode).toBe(200);
      expect(list.json<{ total: number }>().total).toBe(1);

      // Cancel completed execution -> 409
      const cancelTerminal = await app.inject({
        method: "POST",
        url: `/api/v1/executions/${execId}/cancel`,
      });
      expect(cancelTerminal.statusCode).toBe(409);

      // Not found -> 404
      const missing = await app.inject({ method: "GET", url: "/api/v1/executions/exec_missing" });
      expect(missing.statusCode).toBe(404);

      // Invalid body -> 400
      const invalid = await app.inject({
        method: "POST",
        url: "/api/v1/executions",
        payload: { unknownField: true },
      });
      expect(invalid.statusCode).toBe(400);

      // Invalid query and invalid execution id -> 400
      const badQuery = await app.inject({
        method: "GET",
        url: "/api/v1/executions?status=INVALID",
      });
      expect(badQuery.statusCode).toBe(400);

      const badId = await app.inject({
        method: "GET",
        url: "/api/v1/executions/x",
      });
      expect(badId.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("resumes a crashed execution through POST /api/v1/executions/:id/resume", async () => {
    const store = new SQLiteEventStore(":memory:");
    let crashFirst = true;
    const engine = new WorkflowEngine(store).register(
      defineWorkflow({
        name: "api-resume-wf",
        version: "1.0.0",
        description: "Resume via API test",
        inputSchema: z.object({ val: z.number().int() }),
        run: async (ctx, input) => {
          const s1 = await ctx.step("part-1", () => Promise.resolve(input.val * 2));
          const s2 = await ctx.step("part-2", () => {
            if (crashFirst) {
              throw new ProcessCrashSimulationError();
            }
            return Promise.resolve(s1 + 5);
          });
          return { result: s2 };
        },
      }),
    );

    await expect(engine.start("api-resume-wf", { val: 10 })).rejects.toThrow(
      ProcessCrashSimulationError,
    );
    const execId = engine.listExecutions({ status: "RUNNING" }).items[0]?.id ?? "";

    crashFirst = false;
    const app = await buildServer({ store, engine });
    try {
      const resumed = await app.inject({
        method: "POST",
        url: `/api/v1/executions/${execId}/resume`,
      });
      expect(resumed.statusCode).toBe(200);
      expect(resumed.json()).toMatchObject({
        execution: { id: execId, status: "COMPLETED", output: { result: 25 } },
      });
    } finally {
      await app.close();
      store.close();
    }
  });
});
