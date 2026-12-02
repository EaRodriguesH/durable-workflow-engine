import { readFileSync } from "node:fs";

import { buildServer } from "@dwe/api";
import {
  invoiceSettlementWorkflow,
  orderFulfillmentWorkflow,
  SQLiteEventStore,
  ValidationError,
  WorkflowEngine,
  WorkflowError,
  type ExecutionStatus,
} from "@dwe/core";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
}

const DEFAULT_IO: CliIo = {
  stdout: (line) => {
    process.stdout.write(`${line}\n`);
  },
  stderr: (line) => {
    process.stderr.write(`${line}\n`);
  },
};

function parseFlags(args: readonly string[]): {
  positionals: string[];
  flags: Map<string, string>;
} {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) {
      continue;
    }
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, "true");
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function parseJsonInput(raw: string): unknown {
  const content = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf-8") : raw;
  try {
    return JSON.parse(content) as unknown;
  } catch (err: unknown) {
    throw new ValidationError(
      `Invalid JSON input: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function createDefaultEngine(dbPath: string): {
  store: SQLiteEventStore;
  engine: WorkflowEngine;
} {
  const store = new SQLiteEventStore(dbPath);
  const engine = new WorkflowEngine(store)
    .register(orderFulfillmentWorkflow)
    .register(invoiceSettlementWorkflow);
  return { store, engine };
}

const HELP_TEXT = [
  "Durable Workflow Engine CLI (dwe)",
  "",
  "Commands:",
  "  workflows                                    List registered workflows",
  "  run <workflow> --input <json|@file> [--db]   Start a durable execution",
  "  inspect <executionId> [--db]                 Show execution status and event timeline",
  "  list [--status <STATUS>] [--db]              List persisted executions",
  "  resume <executionId> [--db]                  Resume a non-terminal execution via replay",
  "  cancel <executionId> [--db]                  Request cancellation for an execution",
  "  serve [--host 127.0.0.1] [--port 3000] [--db] Start Fastify OpenAPI server",
].join("\n");

export async function runCli(argv: readonly string[], io: CliIo = DEFAULT_IO): Promise<number> {
  const { positionals, flags } = parseFlags(argv);
  const command = positionals[0];

  if (command === undefined || command === "help" || flags.has("help")) {
    io.stdout(HELP_TEXT);
    return 0;
  }

  const dbPath = flags.get("db") ?? process.env["DWE_DB_PATH"] ?? "./workflows.db";

  try {
    if (command === "workflows") {
      const { store, engine } = createDefaultEngine(":memory:");
      try {
        io.stdout(JSON.stringify({ workflows: engine.listWorkflows() }, null, 2));
        return 0;
      } finally {
        store.close();
      }
    }

    if (command === "serve") {
      const host = flags.get("host") ?? "127.0.0.1";
      const port = Number(flags.get("port") ?? "3000");
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ValidationError(`Invalid port: ${flags.get("port") ?? ""}`);
      }
      const webDir = flags.get("web-dir");
      const server = await buildServer(
        webDir !== undefined
          ? { dbPath, staticWebDir: webDir, logger: true }
          : { dbPath, logger: true },
      );
      await server.listen({ host, port });
      io.stdout(`Durable Workflow Engine listening on http://${host}:${port}`);
      return 0;
    }

    const { store, engine } = createDefaultEngine(dbPath);
    try {
      if (command === "run") {
        const workflowName = positionals[1];
        const rawInput = flags.get("input");
        if (workflowName === undefined || rawInput === undefined) {
          throw new ValidationError("Usage: dwe run <workflow> --input <json|@file> [--db path]");
        }
        const parsedInput = parseJsonInput(rawInput);
        const idemKey = flags.get("idempotency-key");
        const result = await engine.start(
          workflowName,
          parsedInput,
          idemKey !== undefined ? { idempotencyKey: idemKey } : {},
        );
        io.stdout(JSON.stringify(result, null, 2));
        return 0;
      }

      if (command === "inspect") {
        const execId = positionals[1];
        if (execId === undefined) {
          throw new ValidationError("Usage: dwe inspect <executionId> [--db path]");
        }
        const execution = engine.getExecution(execId);
        const events = engine.getEvents(execId);
        io.stdout(JSON.stringify({ execution, events }, null, 2));
        return 0;
      }

      if (command === "list") {
        const rawStatus = flags.get("status");
        const validStatuses = new Set<ExecutionStatus>([
          "PENDING",
          "RUNNING",
          "COMPLETED",
          "COMPENSATING",
          "COMPENSATED",
          "FAILED",
          "CANCELLED",
        ]);
        if (rawStatus !== undefined && !validStatuses.has(rawStatus as ExecutionStatus)) {
          throw new ValidationError(
            `Invalid status "${rawStatus}". Expected one of: ${Array.from(validStatuses).join(", ")}.`,
          );
        }
        const status = rawStatus as ExecutionStatus | undefined;
        const workflowName = flags.get("workflow");
        const result = engine.listExecutions({ status, workflowName });
        io.stdout(JSON.stringify(result, null, 2));
        return 0;
      }

      if (command === "resume") {
        const execId = positionals[1];
        if (execId === undefined) {
          throw new ValidationError("Usage: dwe resume <executionId> [--db path]");
        }
        const execution = await engine.resume(execId);
        io.stdout(JSON.stringify({ execution }, null, 2));
        return 0;
      }

      if (command === "cancel") {
        const execId = positionals[1];
        if (execId === undefined) {
          throw new ValidationError("Usage: dwe cancel <executionId> [--db path]");
        }
        const execution = engine.cancel(execId);
        io.stdout(JSON.stringify({ execution }, null, 2));
        return 0;
      }

      io.stderr(`Unknown command "${command}". Run "dwe help" for usage.`);
      return 1;
    } finally {
      store.close();
    }
  } catch (err: unknown) {
    if (err instanceof WorkflowError) {
      io.stderr(`Error [${err.title}]: ${err.message}`);
    } else {
      io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return 1;
  }
}
