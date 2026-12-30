process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { createOnlinePickupExpirySweep } from "../../src/jobs/onlinePickupExpirySweep.js";
import { startJobs } from "../../src/server.js";

test("a run goes on where the last one stopped, and never overlaps it", async () => {
  const asked = [];
  let release;
  const sweep = createOnlinePickupExpirySweep({
    batchSize: 2,
    expire: async ({ after, limit }) => {
      asked.push([after, limit]);
      if (asked.length === 1) await new Promise((resolve) => (release = resolve));
      return { ended: 1, next: asked.length === 1 ? "b" : null };
    },
  });
  const first = sweep.runOnce();
  assert.deepEqual(await sweep.runOnce(), { skipped: true });
  release();
  assert.deepEqual(await first, { skipped: false, ended: 1 });
  await sweep.runOnce();
  await sweep.runOnce();
  assert.deepEqual(asked, [[null, 2], ["b", 2], [null, 2]]);
});

test("jobs include the online Pickup expiry sweep, started and stopped with the others", async () => {
  const events = [];
  const fakeSweep = (name) => () => ({
    start: () => events.push(`${name} started`),
    stop: async () => events.push(`${name} stopped`),
  });
  const jobs = startJobs(
    { ENABLE_JOBS: "true" },
    {
      createSweep: fakeSweep("tse"),
      createCardReaderSweep: fakeSweep("card reader"),
      createMenuImportSweep: fakeSweep("menu import"),
      createOnlinePickupSweep: fakeSweep("online pickup"),
    }
  );
  assert.ok(events.includes("online pickup started"));
  await jobs.stop();
  assert.ok(events.includes("online pickup stopped"));
});
