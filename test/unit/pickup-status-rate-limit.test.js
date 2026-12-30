// The limiter of a Pickup's status page, exactly: 120 requests a minute per
// IP, over both of its routes. Malformed tokens are rejected before any
// database read, so this needs no database.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import pickupStatusRouter from "../../src/modules/ordering/pickupStatus.routes.js";
import { AppError } from "../../src/shared/errors.js";

const app = express();
app.set("trust proxy", 1);
app.use("/api/v1/pickups", pickupStatusRouter);
app.use((err, _req, res, _next) => {
  if (err instanceof AppError) return res.status(err.status).json({ code: err.code });
  return res.status(500).json({ code: "INTERNAL" });
});

const read = (ip) => request(app).get("/api/v1/pickups/not-a-token").set("X-Forwarded-For", ip);
const exchange = (ip) => request(app).post("/api/v1/pickups/not-a-token/guest-token").set("X-Forwarded-For", ip);

test("the 121st request in a minute from one IP is the first one limited, on both routes", async () => {
  for (let i = 1; i <= 120; i += 1) {
    const res = await (i % 2 ? read : exchange)("203.0.113.1");
    assert.equal(res.status, 404, `request ${i} is not limited`);
  }
  for (const res of [await read("203.0.113.1"), await exchange("203.0.113.1")]) {
    assert.deepEqual([res.status, res.body.code], [429, "RATE_LIMITED"]);
  }
  assert.equal((await read("203.0.113.2")).status, 404, "another IP keeps its own allowance");
});
