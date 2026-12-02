import { existsSync } from "node:fs";
import { resolve } from "node:path";

import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";

import {
  invoiceSettlementWorkflow,
  orderFulfillmentWorkflow,
  SQLiteEventStore,
  ValidationError,
  WorkflowEngine,
  WorkflowError,
} from "@dwe/core";

export interface BuildServerOptions {
  readonly dbPath?: string;
  readonly engine?: WorkflowEngine;
  readonly store?: SQLiteEventStore;
  readonly staticWebDir?: string;
  readonly logger?: boolean;
}

const StartExecutionBodySchema = z
  .object({
    workflowName: z.string().min(1).max(64),
    input: z.unknown(),
  })
  .strict();

const ListExecutionsQuerySchema = z
  .object({
    status: z
      .enum([
        "PENDING",
        "RUNNING",
        "COMPLETED",
        "COMPENSATING",
        "COMPENSATED",
        "FAILED",
        "CANCELLED",
      ])
      .optional(),
    workflowName: z.string().min(1).max(64).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(100_000).default(0),
  })
  .strict();

const ExecutionIdParamSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/, "Invalid execution id format"),
  })
  .strict();

export async function buildServer(options: BuildServerOptions = {}): Promise<FastifyInstance> {
  const ownsStore = options.store === undefined;
  const store =
    options.store ??
    new SQLiteEventStore(options.dbPath ?? process.env["DWE_DB_PATH"] ?? "./workflows.db");

  const engine = options.engine ?? new WorkflowEngine(store);
  if (options.engine === undefined) {
    engine.register(orderFulfillmentWorkflow).register(invoiceSettlementWorkflow);
  }

  const app = Fastify({
    logger: options.logger ?? false,
    bodyLimit: 1_048_576,
  });

  await app.register(cors, { origin: true });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Durable Workflow Engine API",
        version: "0.1.0",
        description:
          "Event-sourced durable workflow execution API with typed steps, retries, saga compensations, and crash recovery.",
      },
      tags: [
        { name: "system", description: "Health and metadata" },
        { name: "workflows", description: "Registered workflow definitions" },
        { name: "executions", description: "Workflow execution lifecycle and event timeline" },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
  });

  if (options.staticWebDir !== undefined && existsSync(options.staticWebDir)) {
    await app.register(fastifyStatic, {
      root: resolve(options.staticWebDir),
      prefix: "/",
    });
  }

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof WorkflowError) {
      return reply.code(error.statusCode).type("application/problem+json").send({
        type: error.errorType,
        title: error.title,
        status: error.statusCode,
        detail: error.message,
        instance: request.url,
      });
    }

    const fastifyErr = error as { statusCode?: number; message?: string };
    const status =
      typeof fastifyErr.statusCode === "number" &&
      fastifyErr.statusCode >= 400 &&
      fastifyErr.statusCode < 500
        ? fastifyErr.statusCode
        : 500;

    return reply
      .code(status)
      .type("application/problem+json")
      .send({
        type: "urn:durable-workflow:error:http",
        title: status === 500 ? "Internal Server Error" : "Bad Request",
        status,
        detail:
          status === 500
            ? "An unexpected internal error occurred."
            : (fastifyErr.message ?? "Request failed."),
        instance: request.url,
      });
  });

  app.get(
    "/health",
    {
      schema: {
        tags: ["system"],
        summary: "Service health and applied database migrations",
      },
    },
    () => ({
      status: "ok",
      migrations: store.getAppliedMigrations(),
      workflowsRegistered: engine.listWorkflows().length,
    }),
  );

  app.get(
    "/api/v1/workflows",
    {
      schema: {
        tags: ["workflows"],
        summary: "List all registered durable workflows",
      },
    },
    () => ({
      items: engine.listWorkflows(),
    }),
  );

  app.post(
    "/api/v1/executions",
    {
      schema: {
        tags: ["executions"],
        summary: "Start a durable workflow execution (supports Idempotency-Key)",
      },
    },
    async (request, reply) => {
      const parsed = StartExecutionBodySchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ValidationError(
          parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
        );
      }

      const rawIdemHeader = request.headers["idempotency-key"];
      const idempotencyKey =
        typeof rawIdemHeader === "string"
          ? rawIdemHeader
          : Array.isArray(rawIdemHeader)
            ? rawIdemHeader[0]
            : undefined;

      const result = await engine.start(
        parsed.data.workflowName,
        parsed.data.input,
        idempotencyKey !== undefined ? { idempotencyKey } : {},
      );

      return reply.code(result.replayed ? 200 : 201).send({
        replayed: result.replayed,
        execution: result.execution,
      });
    },
  );

  app.get(
    "/api/v1/executions",
    {
      schema: {
        tags: ["executions"],
        summary: "List workflow executions with optional filtering and pagination",
      },
    },
    (request) => {
      const parsed = ListExecutionsQuerySchema.safeParse(request.query);
      if (!parsed.success) {
        throw new ValidationError(
          parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; "),
        );
      }

      const { items, total } = engine.listExecutions({
        status: parsed.data.status,
        workflowName: parsed.data.workflowName,
        limit: parsed.data.limit,
        offset: parsed.data.offset,
      });

      return {
        total,
        limit: parsed.data.limit,
        offset: parsed.data.offset,
        items,
      };
    },
  );

  app.get(
    "/api/v1/executions/:id",
    {
      schema: {
        tags: ["executions"],
        summary: "Get a workflow execution by ID",
      },
    },
    (request) => {
      const params = ExecutionIdParamSchema.safeParse(request.params);
      if (!params.success) {
        throw new ValidationError("Invalid execution id.");
      }
      return engine.getExecution(params.data.id);
    },
  );

  app.get(
    "/api/v1/executions/:id/events",
    {
      schema: {
        tags: ["executions"],
        summary: "Get the complete event-sourced timeline for a workflow execution",
      },
    },
    (request) => {
      const params = ExecutionIdParamSchema.safeParse(request.params);
      if (!params.success) {
        throw new ValidationError("Invalid execution id.");
      }
      const events = engine.getEvents(params.data.id);
      return {
        executionId: params.data.id,
        total: events.length,
        items: events,
      };
    },
  );

  app.post(
    "/api/v1/executions/:id/resume",
    {
      schema: {
        tags: ["executions"],
        summary: "Resume a non-terminal workflow execution using deterministic event replay",
      },
    },
    async (request) => {
      const params = ExecutionIdParamSchema.safeParse(request.params);
      if (!params.success) {
        throw new ValidationError("Invalid execution id.");
      }
      const execution = await engine.resume(params.data.id);
      return { execution };
    },
  );

  app.post(
    "/api/v1/executions/:id/cancel",
    {
      schema: {
        tags: ["executions"],
        summary: "Request cooperative cancellation of a non-terminal workflow execution",
      },
    },
    (request) => {
      const params = ExecutionIdParamSchema.safeParse(request.params);
      if (!params.success) {
        throw new ValidationError("Invalid execution id.");
      }
      const execution = engine.cancel(params.data.id);
      return { execution };
    },
  );

  app.addHook("onClose", () => {
    if (ownsStore) {
      store.close();
    }
  });

  return app;
}
