export type ExecutionStatus =
  "PENDING" | "RUNNING" | "COMPLETED" | "COMPENSATING" | "COMPENSATED" | "FAILED" | "CANCELLED";

export interface ExecutionSummary {
  readonly id: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly status: ExecutionStatus;
  readonly input: unknown;
  readonly output: unknown;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface TimelineEvent {
  readonly seq: number;
  readonly executionId: string;
  readonly eventIndex: number;
  readonly eventType: string;
  readonly stepName: string | null;
  readonly attempt: number | null;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export type EventTone = "neutral" | "success" | "warning" | "danger";

export function getEventTone(eventType: string): EventTone {
  if (
    eventType === "STEP_COMPLETED" ||
    eventType === "WORKFLOW_COMPLETED" ||
    eventType === "COMPENSATION_COMPLETED"
  ) {
    return "success";
  }
  if (
    eventType === "STEP_RETRY_SCHEDULED" ||
    eventType === "COMPENSATION_STARTED" ||
    eventType === "WORKFLOW_COMPENSATED"
  ) {
    return "warning";
  }
  if (
    eventType === "STEP_FAILED" ||
    eventType === "COMPENSATION_FAILED" ||
    eventType === "WORKFLOW_FAILED" ||
    eventType === "WORKFLOW_CANCELLED"
  ) {
    return "danger";
  }
  return "neutral";
}

export function summarizeTimeline(events: readonly TimelineEvent[]): {
  totalEvents: number;
  completedSteps: number;
  retriesScheduled: number;
  compensationsCompleted: number;
} {
  let completedSteps = 0;
  let retriesScheduled = 0;
  let compensationsCompleted = 0;

  for (const evt of events) {
    if (evt.eventType === "STEP_COMPLETED") {
      completedSteps += 1;
    } else if (evt.eventType === "STEP_RETRY_SCHEDULED") {
      retriesScheduled += 1;
    } else if (evt.eventType === "COMPENSATION_COMPLETED") {
      compensationsCompleted += 1;
    }
  }

  return {
    totalEvents: events.length,
    completedSteps,
    retriesScheduled,
    compensationsCompleted,
  };
}
