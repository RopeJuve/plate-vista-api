process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { createMenuImportSweep } from "../../src/jobs/menuImportSweep.js";
import { startJobs } from "../../src/server.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const outcome = { expired: 1, sourcesDeleted: 2, failed: 0, reread: 1 };

test("the menu import sweep runs the step for 20 drafts at a time, at the current time", async () => {
  let asked;
  const now = new Date("2026-12-11T12:00:00Z");
  const sweep = createMenuImportSweep({
    now: () => now,
    sweep: async (query) => {
      asked = query;
      return outcome;
    },
  });
  assert.deepEqual(await sweep.runOnce(), { skipped: false, ...outcome });
  assert.deepEqual(asked, { now, limit: 20 });
});

test("an overlapping menu import sweep run is skipped", async () => {
  const gate = deferred();
  let runs = 0;
  const sweep = createMenuImportSweep({
    sweep: async () => {
      runs += 1;
      await gate.promise;
      return outcome;
    },
  });
  const first = sweep.runOnce();
  assert.deepEqual(await sweep.runOnce(), { skipped: true });
  gate.resolve();
  assert.equal((await first).skipped, false);
  assert.equal((await sweep.runOnce()).skipped, false, "free again once the run finished");
  assert.equal(runs, 2);
});

test("the menu import sweep runs every interval and stop waits for the current run", async () => {
  let runs = 0;
  const gate = deferred();
  const sweep = createMenuImportSweep({
    intervalMs: 10,
    sweep: async () => {
      runs += 1;
      await gate.promise;
      return outcome;
    },
  });
  sweep.start();
  while (runs === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  let stopped = false;
  const stopping = sweep.stop().then(() => {
    stopped = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(stopped, false, "stop waits for the run in progress");
  gate.resolve();
  await stopping;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(runs, 1, "no runs after stop");
});

test("jobs include the menu import sweep, started and stopped with the others", async () => {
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
    }
  );
  assert.ok(events.includes("menu import started"));
  await jobs.stop();
  assert.ok(events.includes("menu import stopped"));
  assert.equal(startJobs({ ENABLE_JOBS: "false" }, { createMenuImportSweep: fakeSweep("menu import") }), null);
});
