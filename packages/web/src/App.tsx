import { useCallback, useEffect, useState } from "react";

import {
  getEventTone,
  summarizeTimeline,
  type ExecutionStatus,
  type ExecutionSummary,
  type TimelineEvent,
} from "./lib/timeline.js";

const API_BASE = "";

interface ExecutionsResponse {
  readonly total: number;
  readonly items: ExecutionSummary[];
}

interface EventsResponse {
  readonly total: number;
  readonly items: TimelineEvent[];
}

export function App() {
  const [executions, setExecutions] = useState<ExecutionSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [events, setEvents] = useState<TimelineEvent[]>([]);
  const [statusFilter, setStatusFilter] = useState<ExecutionStatus | "ALL">("ALL");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadExecutions = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = statusFilter === "ALL" ? "" : `?status=${statusFilter}`;
      const res = await fetch(`${API_BASE}/api/v1/executions${qs}`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as ExecutionsResponse;
      setExecutions(data.items);
      if (selectedId === null && data.items[0] !== undefined) {
        setSelectedId(data.items[0].id);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load executions");
    } finally {
      setLoading(false);
    }
  }, [selectedId, statusFilter]);

  const loadEvents = useCallback(async (executionId: string) => {
    try {
      const res = await fetch(`${API_BASE}/api/v1/executions/${executionId}/events`);
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as EventsResponse;
      setEvents(data.items);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load timeline");
    }
  }, []);

  useEffect(() => {
    void loadExecutions();
  }, [loadExecutions]);

  useEffect(() => {
    if (selectedId !== null) {
      void loadEvents(selectedId);
    } else {
      setEvents([]);
    }
  }, [selectedId, loadEvents]);

  const triggerSample = async (kind: "order-ok" | "order-saga" | "invoice-ok") => {
    setError(null);
    const idSuffix = Date.now().toString().slice(-5);
    const body =
      kind === "invoice-ok"
        ? {
            workflowName: "invoice-settlement",
            input: {
              invoiceId: `INV-${idSuffix}`,
              merchantId: "loja-sul",
              grossAmountCents: 250000,
              currency: "BRL",
              feeBps: 250,
            },
          }
        : {
            workflowName: "order-fulfillment",
            input: {
              orderId: `ORD-${idSuffix}`,
              customerId: "cust-42",
              currency: "BRL",
              items: [{ sku: "SKU-100", quantity: 2, unitPriceCents: 300000 }],
              simulatePaymentTransientFailures: 1,
              simulateDispatchFailure: kind === "order-saga",
            },
          };

    try {
      const res = await fetch(`${API_BASE}/api/v1/executions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const created = (await res.json()) as { execution: ExecutionSummary };
      setSelectedId(created.execution.id);
      await loadExecutions();
      await loadEvents(created.execution.id);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to start workflow");
    }
  };

  const selected = executions.find((item) => item.id === selectedId) ?? null;
  const stats = summarizeTimeline(events);

  return (
    <div className="layout">
      <header className="topbar">
        <div>
          <h1>Durable Workflow Engine</h1>
          <p className="subtitle">Event-Sourced Execution Inspector &amp; Saga Timeline</p>
        </div>
        <div className="actions">
          <button type="button" onClick={() => void triggerSample("order-ok")}>
            + Pedido (sucesso + retry)
          </button>
          <button type="button" className="warn" onClick={() => void triggerSample("order-saga")}>
            + Pedido (rollback saga)
          </button>
          <button type="button" onClick={() => void triggerSample("invoice-ok")}>
            + Liquidação de fatura
          </button>
          <button type="button" className="ghost" onClick={() => void loadExecutions()}>
            Atualizar
          </button>
        </div>
      </header>

      {error !== null && <div className="alert">{error}</div>}

      <main className="grid">
        <section className="panel">
          <div className="panel-header">
            <h2>Execuções ({executions.length})</h2>
            <select
              aria-label="Filtrar por status"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as ExecutionStatus | "ALL");
              }}
            >
              <option value="ALL">Todos</option>
              <option value="COMPLETED">COMPLETED</option>
              <option value="COMPENSATED">COMPENSATED</option>
              <option value="RUNNING">RUNNING</option>
              <option value="FAILED">FAILED</option>
              <option value="CANCELLED">CANCELLED</option>
            </select>
          </div>

          {loading && executions.length === 0 ? (
            <p className="muted">Carregando...</p>
          ) : executions.length === 0 ? (
            <p className="muted">Nenhuma execução registrada. Dispare um exemplo acima.</p>
          ) : (
            <ul className="exec-list">
              {executions.map((exec) => (
                <li key={exec.id}>
                  <button
                    type="button"
                    className={`exec-card ${exec.id === selectedId ? "active" : ""}`}
                    onClick={() => {
                      setSelectedId(exec.id);
                    }}
                  >
                    <div className="row">
                      <strong>{exec.workflowName}</strong>
                      <span className={`badge status-${exec.status.toLowerCase()}`}>
                        {exec.status}
                      </span>
                    </div>
                    <div className="meta">
                      <span>{exec.id}</span>
                      <span>v{exec.workflowVersion}</span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <h2>Linha do Tempo de Eventos</h2>
            {selected !== null && (
              <div className="metrics">
                <span>Eventos: {stats.totalEvents}</span>
                <span>Steps OK: {stats.completedSteps}</span>
                <span>Retries: {stats.retriesScheduled}</span>
                <span>Compensações: {stats.compensationsCompleted}</span>
              </div>
            )}
          </div>

          {selected === null ? (
            <p className="muted">Selecione uma execução à esquerda para inspecionar os eventos.</p>
          ) : (
            <>
              <div className="summary-box">
                <div>
                  <strong>ID:</strong> {selected.id} &nbsp;|&nbsp; <strong>Status:</strong>{" "}
                  {selected.status}
                </div>
                {selected.errorMessage !== null && (
                  <div className="error-line">Erro: {selected.errorMessage}</div>
                )}
              </div>

              <ol className="timeline">
                {events.map((evt) => (
                  <li key={evt.seq} className={`timeline-item tone-${getEventTone(evt.eventType)}`}>
                    <div className="row">
                      <strong>
                        #{evt.eventIndex} {evt.eventType}
                      </strong>
                      <span className="meta">
                        {evt.stepName !== null ? `step=${evt.stepName}` : ""}
                        {evt.attempt !== null ? ` attempt=${evt.attempt}` : ""}
                      </span>
                    </div>
                    <pre className="payload">{JSON.stringify(evt.payload, null, 2)}</pre>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </main>
    </div>
  );
}
