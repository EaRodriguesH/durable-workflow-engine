import { describe, expect, it } from "vitest";

import { getEventTone, summarizeTimeline, type TimelineEvent } from "../src/lib/timeline.js";

describe("Web timeline helpers", () => {
  it("maps event types to semantic tones and summarizes counts", () => {
    expect(getEventTone("STEP_COMPLETED")).toBe("success");
    expect(getEventTone("STEP_RETRY_SCHEDULED")).toBe("warning");
    expect(getEventTone("WORKFLOW_FAILED")).toBe("danger");
    expect(getEventTone("WORKFLOW_STARTED")).toBe("neutral");

    const sample: TimelineEvent[] = [
      {
        seq: 1,
        executionId: "exec_1",
        eventIndex: 0,
        eventType: "WORKFLOW_STARTED",
        stepName: null,
        attempt: null,
        payload: {},
        createdAt: "2026-12-02T00:00:00.000Z",
      },
      {
        seq: 2,
        executionId: "exec_1",
        eventIndex: 1,
        eventType: "STEP_COMPLETED",
        stepName: "reserve-inventory",
        attempt: 1,
        payload: {},
        createdAt: "2026-12-02T00:00:01.000Z",
      },
      {
        seq: 3,
        executionId: "exec_1",
        eventIndex: 2,
        eventType: "STEP_RETRY_SCHEDULED",
        stepName: "charge-payment",
        attempt: 2,
        payload: { delayMs: 15 },
        createdAt: "2026-12-02T00:00:02.000Z",
      },
      {
        seq: 4,
        executionId: "exec_1",
        eventIndex: 3,
        eventType: "COMPENSATION_COMPLETED",
        stepName: "reserve-inventory",
        attempt: null,
        payload: {},
        createdAt: "2026-12-02T00:00:03.000Z",
      },
    ];

    expect(summarizeTimeline(sample)).toEqual({
      totalEvents: 4,
      completedSteps: 1,
      retriesScheduled: 1,
      compensationsCompleted: 1,
    });
  });
});
