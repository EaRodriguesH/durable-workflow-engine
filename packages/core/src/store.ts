import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

import Database from "better-sqlite3";

import { ConflictError, NotFoundError, ValidationError } from "./errors.js";
import type {
  ExecutionRecord,
  ExecutionStatus,
  WorkflowEvent,
  WorkflowEventType,
} from "./types.js";

interface ExecutionRow {
  id: string;
  workflow_name: string;
  workflow_version: string;
  idempotency_key: string | null;
  input_hash: string;
  input_json: string;
  status: ExecutionStatus;
  output_json: string | null;
  error_message: string | null;
  cancel_requested: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

interface EventRow {
  seq: number;
  execution_id: string;
  event_index: number;
  event_type: WorkflowEventType;
  step_name: string | null;
  attempt: number | null;
  payload_json: string;
  created_at: string;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  const body = entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",");
  return `{${body}}`;
}

export function computeInputHash(workflowName: string, input: unknown): string {
  return createHash("sha256")
    .update(`${workflowName}|${canonicalJson(input)}`)
    .digest("hex");
}

function mapExecutionRow(row: ExecutionRow): ExecutionRecord {
  return {
    id: row.id,
    workflowName: row.workflow_name,
    workflowVersion: row.workflow_version,
    idempotencyKey: row.idempotency_key,
    inputHash: row.input_hash,
    input: JSON.parse(row.input_json) as unknown,
    status: row.status,
    output: row.output_json !== null ? (JSON.parse(row.output_json) as unknown) : null,
    errorMessage: row.error_message,
    cancelRequested: row.cancel_requested === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}

function mapEventRow(row: EventRow): WorkflowEvent {
  return {
    seq: row.seq,
    executionId: row.execution_id,
    eventIndex: row.event_index,
    eventType: row.event_type,
    stepName: row.step_name,
    attempt: row.attempt,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

export interface CreateExecutionParams {
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly input: unknown;
  readonly idempotencyKey?: string | undefined;
}

export interface ListExecutionsFilter {
  readonly status?: ExecutionStatus | undefined;
  readonly workflowName?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export class SQLiteEventStore {
  private readonly db: Database.Database;
  private closed = false;

  public constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      const resolved = resolve(dbPath);
      mkdirSync(dirname(resolved), { recursive: true });
      this.db = new Database(resolved);
      this.db.pragma("journal_mode = WAL");
    } else {
      this.db = new Database(":memory:");
    }
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);

    const applied = new Set(
      (this.db.prepare("SELECT version FROM schema_migrations").all() as { version: string }[]).map(
        (r) => r.version,
      ),
    );

    if (!applied.has("0001_initial")) {
      const tx = this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS workflow_executions (
            id TEXT PRIMARY KEY,
            workflow_name TEXT NOT NULL,
            workflow_version TEXT NOT NULL,
            idempotency_key TEXT UNIQUE,
            input_hash TEXT NOT NULL,
            input_json TEXT NOT NULL,
            status TEXT NOT NULL,
            output_json TEXT,
            error_message TEXT,
            cancel_requested INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            completed_at TEXT
          );

          CREATE INDEX IF NOT EXISTS ix_executions_status_created
            ON workflow_executions (status, created_at DESC);

          CREATE INDEX IF NOT EXISTS ix_executions_workflow_created
            ON workflow_executions (workflow_name, created_at DESC);

          CREATE TABLE IF NOT EXISTS workflow_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            execution_id TEXT NOT NULL REFERENCES workflow_executions(id) ON DELETE CASCADE,
            event_index INTEGER NOT NULL,
            event_type TEXT NOT NULL,
            step_name TEXT,
            attempt INTEGER,
            payload_json TEXT NOT NULL,
            created_at TEXT NOT NULL,
            UNIQUE (execution_id, event_index)
          );

          CREATE INDEX IF NOT EXISTS ix_events_execution_index
            ON workflow_events (execution_id, event_index ASC);
        `);

        this.db
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run("0001_initial", new Date().toISOString());
      });
      tx();
    }
  }

  public getAppliedMigrations(): string[] {
    const rows = this.db
      .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
      .all() as { version: string }[];
    return rows.map((r) => r.version);
  }

  public createExecution(params: CreateExecutionParams): {
    execution: ExecutionRecord;
    replayed: boolean;
  } {
    const cleanedKey =
      params.idempotencyKey !== undefined ? params.idempotencyKey.trim() : undefined;
    if (cleanedKey !== undefined) {
      if (cleanedKey.length === 0 || cleanedKey.length > 128 || cleanedKey.includes("\0")) {
        throw new ValidationError(
          "Idempotency-Key must be 1-128 non-whitespace characters without NUL bytes.",
        );
      }
    }

    const inputHash = computeInputHash(params.workflowName, params.input);
    const inputJson = JSON.stringify(params.input);

    const runTx = this.db.transaction(() => {
      if (cleanedKey !== undefined) {
        const existing = this.db
          .prepare("SELECT * FROM workflow_executions WHERE idempotency_key = ?")
          .get(cleanedKey) as ExecutionRow | undefined;

        if (existing !== undefined) {
          if (existing.workflow_name !== params.workflowName || existing.input_hash !== inputHash) {
            throw new ConflictError(
              `Idempotency-Key "${cleanedKey}" was already used with a different workflow or input.`,
            );
          }
          return { execution: mapExecutionRow(existing), replayed: true };
        }
      }

      const id = `exec_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const now = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO workflow_executions (
            id, workflow_name, workflow_version, idempotency_key,
            input_hash, input_json, status, output_json, error_message,
            cancel_requested, created_at, updated_at, completed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, NULL)`,
        )
        .run(
          id,
          params.workflowName,
          params.workflowVersion,
          cleanedKey ?? null,
          inputHash,
          inputJson,
          "PENDING",
          now,
          now,
        );

      const created = this.db
        .prepare("SELECT * FROM workflow_executions WHERE id = ?")
        .get(id) as ExecutionRow;
      return { execution: mapExecutionRow(created), replayed: false };
    });

    return runTx();
  }

  public getExecution(executionId: string): ExecutionRecord {
    const row = this.db
      .prepare("SELECT * FROM workflow_executions WHERE id = ?")
      .get(executionId) as ExecutionRow | undefined;
    if (row === undefined) {
      throw new NotFoundError(`Workflow execution "${executionId}" not found.`);
    }
    return mapExecutionRow(row);
  }

  public listExecutions(filter: ListExecutionsFilter = {}): {
    items: ExecutionRecord[];
    total: number;
  } {
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (filter.status !== undefined) {
      conditions.push("status = ?");
      values.push(filter.status);
    }
    if (filter.workflowName !== undefined) {
      conditions.push("workflow_name = ?");
      values.push(filter.workflowName);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
    const offset = Math.max(0, Math.min(100_000, filter.offset ?? 0));

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS count FROM workflow_executions ${where}`)
      .get(...values) as { count: number };

    const rows = this.db
      .prepare(
        `SELECT * FROM workflow_executions ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset) as ExecutionRow[];

    return {
      items: rows.map(mapExecutionRow),
      total: totalRow.count,
    };
  }

  public updateExecutionStatus(
    executionId: string,
    status: ExecutionStatus,
    details: { output?: unknown; errorMessage?: string | null; completed?: boolean } = {},
  ): ExecutionRecord {
    const now = new Date().toISOString();
    const outputJson = details.output !== undefined ? JSON.stringify(details.output) : undefined;
    const completedAt = details.completed === true ? now : null;

    const current = this.getExecution(executionId);
    const nextOutputJson =
      outputJson ?? (current.output !== null ? JSON.stringify(current.output) : null);
    const nextError =
      "errorMessage" in details ? (details.errorMessage ?? null) : current.errorMessage;
    const nextCompletedAt = completedAt ?? current.completedAt;

    this.db
      .prepare(
        `UPDATE workflow_executions
         SET status = ?, output_json = ?, error_message = ?, updated_at = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(status, nextOutputJson, nextError, now, nextCompletedAt, executionId);

    return this.getExecution(executionId);
  }

  public requestCancellation(executionId: string): ExecutionRecord {
    const exec = this.getExecution(executionId);
    const terminal: ReadonlySet<ExecutionStatus> = new Set([
      "COMPLETED",
      "COMPENSATED",
      "FAILED",
      "CANCELLED",
    ]);
    if (terminal.has(exec.status)) {
      throw new ConflictError(
        `Execution "${executionId}" is already in terminal state "${exec.status}".`,
      );
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE workflow_executions
         SET cancel_requested = 1, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, executionId);

    return this.getExecution(executionId);
  }

  public isCancelRequested(executionId: string): boolean {
    const row = this.db
      .prepare("SELECT cancel_requested FROM workflow_executions WHERE id = ?")
      .get(executionId) as { cancel_requested: number } | undefined;
    return row?.cancel_requested === 1;
  }

  public appendEvent(params: {
    readonly executionId: string;
    readonly eventType: WorkflowEventType;
    readonly stepName?: string | undefined;
    readonly attempt?: number | undefined;
    readonly payload?: Record<string, unknown> | undefined;
  }): WorkflowEvent {
    const insertTx = this.db.transaction(() => {
      const nextIndexRow = this.db
        .prepare(
          "SELECT COALESCE(MAX(event_index), -1) + 1 AS next_idx FROM workflow_events WHERE execution_id = ?",
        )
        .get(params.executionId) as { next_idx: number };

      const now = new Date().toISOString();
      const payloadJson = JSON.stringify(params.payload ?? {});

      const result = this.db
        .prepare(
          `INSERT INTO workflow_events (
            execution_id, event_index, event_type, step_name, attempt, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          params.executionId,
          nextIndexRow.next_idx,
          params.eventType,
          params.stepName ?? null,
          params.attempt ?? null,
          payloadJson,
          now,
        );

      const inserted = this.db
        .prepare("SELECT * FROM workflow_events WHERE seq = ?")
        .get(result.lastInsertRowid) as EventRow;

      return mapEventRow(inserted);
    });

    return insertTx();
  }

  public getEvents(executionId: string): WorkflowEvent[] {
    // Verify execution exists first
    this.getExecution(executionId);
    const rows = this.db
      .prepare("SELECT * FROM workflow_events WHERE execution_id = ? ORDER BY event_index ASC")
      .all(executionId) as EventRow[];
    return rows.map(mapEventRow);
  }

  public close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
