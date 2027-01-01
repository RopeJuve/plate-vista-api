process.env.JWT_SECRET = "test-secret-socket-lifetime";
process.env.INTERNAL_SECRET = "internal-secret-value";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { generateTableToken, generateToken } from "../../src/shared/auth.js";
import { ACCOUNT_CHANGES, closeEmployeeSocketsLocal } from "../../src/realtime/accountSockets.js";
import { publish } from "../../src/realtime/events.js";
import { openOrJoinSessionSafe } from "../../src/modules/ordering/session.service.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import { connectSocket, settle, startServer } from "../support/orderingServer.js";

// How long a socket lives: no longer than the access token it came from, and
// no longer than the staff account stays as that token says.

let api;

test.before(async () => {
  api = await startServer([Table, Employee, Restaurant]);
}, { timeout: 180000 });

test.after(() => api?.stop());

const createStaff = (restaurant, position) => {
  const name = `${position}-${randomUUID().slice(0, 8)}`;
  return Employee.create({
    restaurantId: restaurant._id,
    employee: name,
    email: `${name}@example.com`,
    password: "x".repeat(60),
    position,
    role: position,
  });
};

const fixture = async () => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({ name: `R${suffix}`, slug: `r-${suffix}` });
  const owner = await createStaff(restaurant, "owner");
  const waiter = await createStaff(restaurant, "waiter");
  return { restaurant, owner, waiter };
};

const http = (token, method, path, body = {}) =>
  api.request(api.app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);

// The same token, but with `seconds` left to live.
const expiringIn = (seconds, token) => {
  const claims = jwt.decode(token);
  return jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) + seconds }, process.env.JWT_SECRET);
};

const ticketFor = async (token) => {
  const res = await http(token, "post", "/ws-ticket");
  assert.equal(res.status, 200);
  return res.body.ticket;
};

const connectWithTicket = async (token) => connectSocket(api.port, await ticketFor(token), { as: "ticket" });

// An answered message proves the server has admitted the socket.
const admitted = async (socket) => {
  await socket.ask("nope", {});
  return socket;
};

const closeCode = (socket, ms = 4000) =>
  Promise.race([socket.closed, new Promise((resolve) => setTimeout(() => resolve("still open"), ms).unref())]);

const announce = (restaurant, name) =>
  publish({ restaurantId: String(restaurant._id), fanout: true, message: { type: "event", event: name, data: {} } });

test("a staff socket opened with a ticket closes with 4001 when the access token expires", async () => {
  const { restaurant, waiter } = await fixture();
  const socket = await admitted(await connectWithTicket(expiringIn(3, generateToken(waiter))));
  announce(restaurant, "before");
  await socket.event("before");

  assert.equal(await closeCode(socket), 4001);
});

test("a guest's socket closes with 4001 when the guest token expires", async () => {
  const { restaurant } = await fixture();
  const table = await Table.create({ restaurantId: restaurant._id, tableNumber: 1, capacity: 4 });
  const session = await openOrJoinSessionSafe(restaurant._id, table._id);
  const token = generateTableToken({ restaurantId: restaurant._id, tableId: table._id, sessionId: session._id });
  const socket = await connectWithTicket(expiringIn(2, token));

  assert.equal(await closeCode(socket), 4001);
});

test("a silent ?token= socket stops receiving room events once its token expires", async () => {
  const { restaurant, waiter } = await fixture();
  const socket = await admitted(await connectSocket(api.port, expiringIn(2, generateToken(waiter))));

  assert.equal(await closeCode(socket), 4001);
  announce(restaurant, "after");
  await settle();
  assert.equal(socket.events().includes("after"), false);
});

test("a ticket does not connect after the access token it came from expired", async () => {
  const { waiter } = await fixture();
  const ticket = await ticketFor(expiringIn(1, generateToken(waiter)));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const socket = await connectSocket(api.port, ticket, { as: "ticket" });

  assert.equal(await closeCode(socket, 1000), 4001);
});

test("a socket stays open past its ticket's 60 seconds while the access token is valid", async (t) => {
  const { waiter } = await fixture();
  const socket = await admitted(await connectWithTicket(generateToken(waiter)));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  const ack = await socket.ask("nope", {});
  t.mock.timers.reset();

  assert.equal(ack.error.code, "VALIDATION");
  socket.close();
});

test("deleting an employee closes all their sockets with 4003, and nobody else's", async () => {
  const { restaurant, owner, waiter } = await fixture();
  const colleague = await admitted(await connectWithTicket(generateToken(await createStaff(restaurant, "waiter"))));
  const byTicket = await admitted(await connectWithTicket(generateToken(waiter)));
  const byToken = await admitted(await connectSocket(api.port, generateToken(waiter)));

  const res = await http(generateToken(owner), "delete", `/employee/${waiter._id}`);
  assert.equal(res.status, 200);

  assert.equal(await closeCode(byTicket, 1000), 4003);
  assert.equal(await closeCode(byToken, 1000), 4003);
  announce(restaurant, "after");
  await colleague.event("after");
  assert.equal(byTicket.events().includes("after"), false);
  colleague.close();
});

test("changing an employee's position closes their sockets with 4001, so they refresh their token", async () => {
  const { owner, waiter } = await fixture();
  const socket = await admitted(await connectWithTicket(generateToken(waiter)));

  const res = await http(generateToken(owner), "put", `/employee/${waiter._id}`, { position: "kitchen" });
  assert.equal(res.status, 200);

  assert.equal(await closeCode(socket, 1000), 4001);
});

test("an employee update that keeps the position leaves their sockets open", async () => {
  const { owner, waiter } = await fixture();
  const socket = await admitted(await connectWithTicket(generateToken(waiter)));

  const res = await http(generateToken(owner), "put", `/employee/${waiter._id}`, {
    position: "waiter",
    email: `new-${randomUUID().slice(0, 8)}@example.com`,
  });
  assert.equal(res.status, 200);

  assert.equal(await closeCode(socket, 200), "still open");
  socket.close();
});

test("an access token from before the account changed does not open a new socket", async () => {
  const { owner, waiter } = await fixture();
  const old = generateToken(waiter);

  await http(generateToken(owner), "put", `/employee/${waiter._id}`, { position: "kitchen" });
  assert.equal(await closeCode(await connectWithTicket(old), 1000), 4001);
  const renewed = generateToken(await Employee.findOne({ _id: waiter._id, restaurantId: waiter.restaurantId }));
  const socket = await admitted(await connectWithTicket(renewed));
  socket.close();

  await http(generateToken(owner), "delete", `/employee/${waiter._id}`);
  assert.equal(await closeCode(await connectWithTicket(renewed), 1000), 4003);
});

test("on Vercel an account change closes the sockets on Render", async (t) => {
  const { owner, waiter } = await fixture();
  const socket = await admitted(await connectWithTicket(generateToken(waiter)));
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push({ url: new URL(url), init });
    return new Response(null, { status: 202 });
  });
  process.env.DEPLOY_TARGET = "vercel";
  process.env.RENDER_INTERNAL_URL = "https://render.example";
  try {
    const res = await http(generateToken(owner), "delete", `/employee/${waiter._id}`);
    assert.equal(res.status, 200);
  } finally {
    process.env.DEPLOY_TARGET = "local";
    delete process.env.RENDER_INTERNAL_URL;
  }
  assert.equal(sent.length, 1);
  assert.equal(await closeCode(socket, 200), "still open");

  const { url, init } = sent[0];
  const deliver = (headers) =>
    api.request(api.app).post(url.pathname).set(headers).send(JSON.parse(init.body));
  assert.equal((await deliver({})).status, 401);
  assert.equal((await deliver(init.headers)).status, 202);
  assert.equal(await closeCode(socket, 1000), 4003);
});

// Holds the next account lookup until the returned function is called, which
// answers it with the account as it was before.
const holdNextLookup = async (t, employee) => {
  const before = await Employee.findOne({ _id: employee._id, restaurantId: employee.restaurantId }).lean();
  let release;
  const held = new Promise((resolve) => (release = () => resolve(before)));
  t.mock.method(Employee, "findOne", () => ({ select: () => ({ lean: () => held }) }), { times: 1 });
  return release;
};

test("deleting an employee while their socket is still connecting keeps it out of the staff room", async (t) => {
  const { restaurant, owner, waiter } = await fixture();
  const ticket = await ticketFor(generateToken(waiter));
  const release = await holdNextLookup(t, waiter);
  const socket = await connectSocket(api.port, ticket, { as: "ticket" });

  await http(generateToken(owner), "delete", `/employee/${waiter._id}`);
  assert.equal(await closeCode(socket, 1000), 4003);
  release();
  await settle();
  announce(restaurant, "after");
  await settle();
  assert.deepEqual(socket.events(), []);
});

test("a staff socket closes with 1011, not a logout code, when the account lookup fails", async (t) => {
  const { waiter } = await fixture();
  const ticket = await ticketFor(generateToken(waiter));
  t.mock.method(
    Employee,
    "findOne",
    () => ({ select: () => ({ lean: () => Promise.reject(new Error("database down")) }) }),
    { times: 1 }
  );

  assert.equal(await closeCode(await connectSocket(api.port, ticket, { as: "ticket" }), 1000), 1011);
});

test("a command sent after the server closed the socket is not carried out", async () => {
  const { restaurant, owner, waiter } = await fixture();
  const table = await Table.create({ restaurantId: restaurant._id, tableNumber: 1, capacity: 4 });
  const session = await openOrJoinSessionSafe(restaurant._id, table._id);
  const guest = await connectWithTicket(
    generateTableToken({ restaurantId: restaurant._id, tableId: table._id, sessionId: session._id })
  );
  assert.equal((await guest.ask("waiter.call", {})).ok, true);
  const colleague = await admitted(await connectWithTicket(generateToken(owner)));
  const socket = await admitted(await connectWithTicket(generateToken(waiter)));

  // The client has not read the close frame yet, so it can still send.
  closeEmployeeSocketsLocal({
    restaurantId: String(restaurant._id),
    employeeId: String(waiter._id),
    change: ACCOUNT_CHANGES.DELETED,
  });
  socket.ask("waiter.dismiss", { sessionId: String(session._id) }).catch(() => {});

  assert.equal(await closeCode(socket, 1000), 4003);
  await settle();
  assert.equal(colleague.events().includes("waiter.dismissed"), false);
  colleague.close();
  guest.close();
});
