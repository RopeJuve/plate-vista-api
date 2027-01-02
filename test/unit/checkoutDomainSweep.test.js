process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { startJobs } from "../../src/server.js";

test("jobs include the Checkout domain sweep, started and stopped with the others", async () => {
  const events = [];
  const idle = () => ({ start() {}, stop: async () => {} });
  const jobs = startJobs(
    { ENABLE_JOBS: "true" },
    {
      createSweep: idle,
      createCardReaderSweep: idle,
      createMenuImportSweep: idle,
      createOnlinePickupSweep: idle,
      createGuestNameSweep: idle,
      createRefundSweep: idle,
      createCheckoutDomainSweep: () => ({ start: () => events.push("started"), stop: async () => events.push("stopped") }),
    }
  );
  assert.deepEqual(events, ["started"]);
  await jobs.stop();
  assert.deepEqual(events, ["started", "stopped"]);
});
