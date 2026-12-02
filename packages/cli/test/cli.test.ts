import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d !== undefined) {
      rmSync(d, { recursive: true, force: true });
    }
  }
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: (line: string) => out.push(line),
      stderr: (line: string) => err.push(line),
    },
  };
}

describe("CLI (dwe)", () => {
  it("runs help, workflows, run, inspect, list, and error paths", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dwe-cli-"));
    dirs.push(dir);
    const dbPath = join(dir, "cli.db");
    const inputFile = join(dir, "order.json");
    writeFileSync(
      inputFile,
      JSON.stringify({
        orderId: "ORD-CLI-1",
        customerId: "cust-cli",
        currency: "BRL",
        items: [{ sku: "ITEM-1", quantity: 1, unitPriceCents: 9900 }],
      }),
      "utf-8",
    );

    const helpCap = capture();
    expect(await runCli(["help"], helpCap.io)).toBe(0);
    expect(helpCap.out.join("\n")).toContain("Durable Workflow Engine CLI");

    const wfCap = capture();
    expect(await runCli(["workflows"], wfCap.io)).toBe(0);
    expect(wfCap.out.join("\n")).toContain("order-fulfillment");

    const runCap = capture();
    expect(
      await runCli(
        [
          "run",
          "order-fulfillment",
          "--input",
          `@${inputFile}`,
          "--idempotency-key",
          "cli-key-1",
          "--db",
          dbPath,
        ],
        runCap.io,
      ),
    ).toBe(0);
    const parsedRun = JSON.parse(runCap.out.join("\n")) as {
      execution: { id: string; status: string };
    };
    expect(parsedRun.execution.status).toBe("COMPLETED");

    const inspectCap = capture();
    expect(await runCli(["inspect", parsedRun.execution.id, "--db", dbPath], inspectCap.io)).toBe(
      0,
    );
    expect(inspectCap.out.join("\n")).toContain("WORKFLOW_COMPLETED");

    const listCap = capture();
    expect(await runCli(["list", "--status", "COMPLETED", "--db", dbPath], listCap.io)).toBe(0);
    expect((JSON.parse(listCap.out.join("\n")) as { total: number }).total).toBe(1);

    const badCmdCap = capture();
    expect(await runCli(["nonexistent", "--db", dbPath], badCmdCap.io)).toBe(1);
    expect(badCmdCap.err.join("\n")).toContain("Unknown command");

    const missingInspect = capture();
    expect(await runCli(["inspect", "exec_nope", "--db", dbPath], missingInspect.io)).toBe(1);
    expect(missingInspect.err.join("\n")).toContain("Not Found");

    const badJson = capture();
    expect(
      await runCli(["run", "order-fulfillment", "--input", "{bad", "--db", dbPath], badJson.io),
    ).toBe(1);
    expect(badJson.err.join("\n")).toContain("Invalid JSON");

    const cancelCompleted = capture();
    expect(
      await runCli(["cancel", parsedRun.execution.id, "--db", dbPath], cancelCompleted.io),
    ).toBe(1);
    expect(cancelCompleted.err.join("\n")).toContain("Conflict");

    const resumeCompleted = capture();
    expect(
      await runCli(["resume", parsedRun.execution.id, "--db", dbPath], resumeCompleted.io),
    ).toBe(1);
    expect(resumeCompleted.err.join("\n")).toContain("Conflict");

    const badStatus = capture();
    expect(await runCli(["list", "--status", "BOGUS", "--db", dbPath], badStatus.io)).toBe(1);
    expect(badStatus.err.join("\n")).toContain("Invalid status");
  });
});
