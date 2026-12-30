process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { createRefundSweep } from "../../src/jobs/refundSweep.js";
import { startJobs } from "../../src/server.js";

test("the refund sweep passes the time and its limit, and never overlaps itself", async () => {
  const now = new Date("2026-12-30T12:00:00Z");
  const asked = [];
  let finish;
  const sweep = createRefundSweep({
    now: () => now,
    settle: (query) => {
      asked.push(query);
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  });
  const first = sweep.runOnce();
  assert.deepEqual(await sweep.runOnce(), { skipped: true });
  finish(3);
  assert.deepEqual(await first, { skipped: false, asked: 3 });
  assert.deepEqual(asked, [{ now, limit: 20 }]);
});

test("jobs include the refund sweep, started and stopped with the others", async () => {
  const events = [];
  const idle = () => ({ start() {}, stop: async () => {} });
  const jobs = startJobs(
    { ENABLE_JOBS: "true" },
    {
      createSweep: idle,
      createCardReaderSweep: idle,
      createMenuImportSweep: idle,
      createRefundSweep: () => ({ start: () => events.push("started"), stop: async () => events.push("stopped") }),
    }
  );
  assert.deepEqual(events, ["started"]);
  await jobs.stop();
  assert.deepEqual(events, ["started", "stopped"]);
});
