process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { createGuestNameSweep } from "../../src/jobs/guestNameSweep.js";
import { startJobs } from "../../src/server.js";

test("the guest name sweep never overlaps itself, and stop waits for the current run", async () => {
  let finish;
  let runs = 0;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const sweep = createGuestNameSweep({
    intervalMs: 5,
    deleteNames: async () => {
      runs += 1;
      await gate;
      return 3;
    },
  });
  sweep.start();
  while (runs === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(await sweep.runOnce(), { skipped: true });
  let stopped = false;
  const stopping = sweep.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stopped, false);
  finish();
  await stopping;
  assert.equal(runs, 1);
  assert.deepEqual(await sweep.runOnce(), { skipped: false, deleted: 3 });
});

test("the jobs include the guest name sweep, only where jobs are enabled", async () => {
  const events = [];
  const idle = () => ({ start() {}, stop: async () => {} });
  const sweeps = {
    createSweep: idle,
    createCardReaderSweep: idle,
    createMenuImportSweep: idle,
    createGuestNameSweep: () => ({ start: () => events.push("started"), stop: async () => events.push("stopped") }),
  };
  assert.equal(startJobs({ ENABLE_JOBS: "false" }, sweeps), null);
  assert.deepEqual(events, []);
  await startJobs({ ENABLE_JOBS: "true" }, sweeps).stop();
  assert.deepEqual(events, ["started", "stopped"]);
});
