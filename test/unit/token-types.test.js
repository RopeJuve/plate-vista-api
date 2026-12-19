// HTTP routes accept the tokens that sign a person in (staff, owner and
// customer access tokens) and guest table tokens. A realtime ticket only
// opens a WebSocket: it must not authenticate an HTTP route, or it could be
// traded for a fresh ticket forever.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";

import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";

import { requireAuth } from "../../src/modules/staff/auth.middleware.js";
import { generateTableToken, generateToken, generateWsTicket, verifyToken } from "../../src/shared/auth.js";

const RESTAURANT = "507f1f77bcf86cd799439011";
const TABLE = "507f1f77bcf86cd799439012";
const SESSION = "507f1f77bcf86cd799439013";
const ADMIN = "507f1f77bcf86cd799439014";
const CUSTOMER = "507f1f77bcf86cd799439015";

const app = express();
app.get("/protected", requireAuth, (req, res) => res.json({ id: req.user.id ?? null, role: req.user.role }));

const get = (token) => request(app).get("/protected").set("Authorization", `Bearer ${token}`);

const staffToken = () => generateToken({ _id: ADMIN, position: "admin", restaurantId: RESTAURANT });
const customerToken = () => generateToken({ _id: CUSTOMER });
const guestToken = () =>
  generateTableToken({ restaurantId: RESTAURANT, tableId: TABLE, sessionId: SESSION });

test("a realtime ticket made from a staff token does not authenticate an HTTP route", async () => {
  const ticket = generateWsTicket(verifyToken(staffToken()));
  const res = await get(ticket);
  assert.equal(res.status, 401);
});

test("every token the API issues names its kind", () => {
  assert.equal(verifyToken(staffToken()).typ, "access");
  assert.equal(verifyToken(customerToken()).typ, "access");
  assert.equal(verifyToken(guestToken()).typ, "guest");
  assert.equal(verifyToken(generateWsTicket(verifyToken(guestToken()))).typ, "ws");
});

test("staff, customer and guest tokens authenticate an HTTP route", async () => {
  assert.deepEqual((await get(staffToken())).body, { id: ADMIN, role: "employee" });
  assert.deepEqual((await get(customerToken())).body, { id: CUSTOMER, role: "user" });
  assert.deepEqual((await get(guestToken())).body, { id: null, role: "guest" });
});

test("a realtime ticket made from a guest token does not authenticate an HTTP route", async () => {
  const ticket = generateWsTicket(verifyToken(guestToken()));
  assert.equal((await get(ticket)).status, 401);
});

// Signs exactly the given claims, as the API's secret would.
const signed = (claims) =>
  jwt.sign(claims, process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: 60 });

test("a token of an unknown kind does not authenticate an HTTP route", async () => {
  const token = signed({ typ: "refresh", id: ADMIN, role: "employee" });
  assert.equal((await get(token)).status, 401);
});

// Tokens signed before tokens named their kind stay valid until they expire
// (at most 4 hours), so a deploy signs nobody out mid-shift.

test("access and guest tokens issued before the token kind existed still authenticate", async () => {
  const access = signed({ id: ADMIN, role: "employee", position: "admin", restaurantId: RESTAURANT });
  const guest = signed({ role: "guest", restaurantId: RESTAURANT, tableId: TABLE, sessionId: SESSION });
  assert.equal((await get(access)).status, 200);
  assert.equal((await get(guest)).status, 200);
});

test("a realtime ticket issued before the token kind existed does not authenticate", async () => {
  const ticket = signed({ id: ADMIN, role: "employee", position: "admin", restaurantId: RESTAURANT, purpose: "ws" });
  assert.equal((await get(ticket)).status, 401);
});
