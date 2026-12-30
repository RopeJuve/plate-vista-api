process.env.JWT_SECRET = "test-secret-online-pickup-limits";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
// Behind one proxy, as on Vercel and Render.
process.env.TRUST_PROXY = "1";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import Payment from "../../src/modules/payments/payment.model.js";
import { signing } from "../../src/modules/payments/signing.js";
import Order from "../../src/modules/ordering/order.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { setFiskalyClient, setupTse } from "../../src/modules/tse/tse.service.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";
import { createFakeStripe } from "../support/fakeStripe.js";

// When a guest can start an online Pickup (#160): not while it is paused, not
// outside Opening Hours, and not too often. Everything goes over HTTP and the
// WebSocket, as guests, staff and Stripe see it.

const WEBHOOK_SECRET = "whsec_online_pickup_test";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_online_pickup",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: "https://guest.example.com",
  STRIPE_APPLICATION_FEE_BPS: "100",
};

const LEGAL = {
  legalName: "Pizza Eck GmbH",
  address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin", country: "DE" },
  taxNumber: "27/123/45678",
};

let replset;
let app;
let request;
let server;
let sockets;
let port;
let stripe;
let fiskaly;
const realRequestSigning = signing.requestSigning;

const waitFor = async (messages, predicate, timeout = 3000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out; messages=${JSON.stringify(messages)}`);
};

const connect = (token) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    const messages = [];
    ws.on("message", (buf) => messages.push(JSON.parse(buf.toString())));
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        messages,
        events: () => messages.filter((message) => message.type === "event").map((message) => message.event),
        event: async (name, match = () => true) =>
          (await waitFor(messages, (message) => message.event === name && match(message.data))).data,
        ask: async (type, payload) => {
          const requestId = randomUUID();
          ws.send(JSON.stringify({ type, requestId, payload }));
          return waitFor(messages, (message) => message.type === "ack" && message.requestId === requestId);
        },
      })
    );
  });

// A restaurant that takes online Pickups, with a pizza (10.00 €, kitchen), a
// beer (4.50 €, bar), and a staff screen connected.
const place = async (settings = {}) => {
  const suffix = randomUUID().slice(0, 8);
  const slug = `r-${suffix}`;
  const stripeAccountId = `acct_${suffix}`;
  const restaurant = await Restaurant.create({
    name: `R${suffix}`,
    slug,
    legal: LEGAL,
    pickupEnabled: true,
    payoutAccount: { stripeAccountId, chargesEnabled: true, detailsSubmitted: true },
    ...settings,
  });
  const restaurantId = restaurant._id;
  await setupTse(restaurantId);
  const owner = await Employee.create({
    restaurantId,
    employee: `owner-${suffix}`,
    email: `owner-${suffix}@example.com`,
    password: "x".repeat(60),
    position: "owner",
    role: "owner",
  });
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", position: 1 });
  const drinks = await Category.create({ restaurantId, name: "drinks", station: "bar", position: 2 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: drinks._id, inStock: true });
  const table = await Table.create({ restaurantId, tableNumber: 1, capacity: 4 });
  // A new one each time: some tests move the clock past its expiry.
  const token = () => generateToken(owner);
  const api = (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token()}`).send(body);
  const pizzaAndBeer = [{ productId: String(pizza._id), quantity: 1 }, { productId: String(beer._id), quantity: 1 }];
  const guest = (method, path, body) => request(app)[method](`/api/v1/r/${slug}${path}`).send(body);
  return {
    restaurantId,
    slug,
    stripeAccountId,
    table,
    pizzaAndBeer,
    api,
    guest,
    staff: await connect(token()),
    // A guest without any token presses "Pay".
    start: (body = {}) =>
      guest("post", "/pickups", { clientOrderId: randomUUID(), guestName: "Ada", items: pizzaAndBeer, ...body }),
  };
};

const deliver = (account, type, object) => {
  const { body, signature } = stripe.signedEvent(
    {
      id: `evt_${randomUUID()}`,
      object: "event",
      type,
      account,
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: { object },
    },
    WEBHOOK_SECRET
  );
  return request(app)
    .post("/api/v1/webhooks/stripe")
    .set("Content-Type", "application/json")
    .set("Stripe-Signature", signature)
    .send(body);
};

// The Checkout Session behind the address the guest was sent to.
const checkoutIdOf = (url) => url.split("/").at(-1);

// The guest pays on Stripe, and Stripe tells us.
const pay = async (p, url) => {
  const id = checkoutIdOf(url);
  stripe.completeCheckoutSession(id);
  const paid = await stripe.checkout.sessions.retrieve(id, {}, { stripeAccount: p.stripeAccountId });
  const delivered = await deliver(p.stripeAccountId, "checkout.session.completed", paid);
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
};

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  await Promise.all([Payment.init(), TableSession.init(), Order.init()]);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  sockets = attachWebSocket(server);
}, { timeout: 180000 });

test.beforeEach(async () => {
  // The sweep looks across restaurants: leave it only this test's.
  for (const model of [Order, Payment]) await model.deleteMany({}).setOptions({ skipTenant: true });
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  fiskaly = createFakeFiskaly();
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));
  // The tests sign with the sweep.
  signing.requestSigning = async () => {};
});

test.afterEach(() => {
  for (const name of Object.keys(STRIPE_ENV)) delete process.env[name];
  setStripeClient(null);
  setFiskalyClient(null);
  signing.requestSigning = realRequestSigning;
});

test.after(async () => {
  for (const client of sockets?.clients || []) client.terminate();
  if (sockets) await new Promise((resolve) => sockets.close(() => resolve()));
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  await disconnectDatabase();
  await replset?.stop();
});

const settingsAre = async (p, change) => {
  const res = await p.api("patch", "/restaurant/settings", change);
  assert.equal(res.status, 200, JSON.stringify(res.body));
};

const availability = async (p) => (await p.guest("get", "/pickup")).body;

const AVAILABLE = { available: true, reason: null, nextOpensAt: null };

// Staff take an order at a table and one at the counter.
const takesOrdersInPerson = async (p) => {
  for (const place of [{ tableId: String(p.table._id) }, { pickup: { guestName: "Bo" } }]) {
    const ack = await p.staff.ask("order.create", { clientOrderId: randomUUID(), items: p.pizzaAndBeer, ...place });
    assert.equal(ack.ok, true, JSON.stringify(ack));
  }
};

test("while the owner has paused online Pickups guests cannot start one, and the counter and tables carry on", async () => {
  const p = await place();
  assert.deepEqual(await availability(p), AVAILABLE);
  await settingsAre(p, { onlinePickupPaused: true });

  assert.deepEqual(await availability(p), { available: false, reason: "ONLINE_PICKUP_PAUSED", nextOpensAt: null });
  const refused = await p.start();
  assert.deepEqual([refused.status, refused.body.code], [409, "ONLINE_PICKUP_PAUSED"]);
  assert.equal(stripe.checkoutSessionsCreated(), 0);
  await takesOrdersInPerson(p);

  await settingsAre(p, { onlinePickupPaused: false });
  assert.deepEqual(await availability(p), AVAILABLE);
  assert.equal((await p.start()).status, 201);
});

test("a guest already paying gets their order though online Pickups are paused meanwhile", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const started = await p.start({ clientOrderId });
  await settingsAre(p, { onlinePickupPaused: true });

  const again = await p.start({ clientOrderId });
  assert.deepEqual([again.status, again.body], [200, started.body]);
  await pay(p, started.body.url);
  assert.equal((await p.staff.event("bill.paid")).totalCents, 1450);
});

const hoursAre = async (p, openingHours) => {
  const res = await p.api("put", "/restaurant/profile", { openingHours });
  assert.equal(res.status, 200, JSON.stringify(res.body));
};

const closedUntil = (nextOpensAt) => ({ available: false, reason: "RESTAURANT_CLOSED", nextOpensAt });

// Asks at each moment whether a guest can order: `true`, or when it next opens.
const expectAt = async (t, p, moments) => {
  for (const [time, expected] of moments) {
    t.mock.timers.setTime(new Date(time).getTime());
    assert.deepEqual(await availability(p), expected === true ? AVAILABLE : closedUntil(expected), time);
  }
};

const placeAt = (t, time, settings) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(time) });
  return place(settings);
};

test("outside Opening Hours guests cannot start one and learn when it opens; the counter and tables carry on", async (t) => {
  // A Wednesday in winter: Berlin is one hour ahead of UTC.
  const p = await placeAt(t, "2027-01-13T08:00:00Z");
  await hoursAre(p, { wed: [{ open: "17:00", close: "22:00" }, { open: "11:00", close: "14:00" }] });

  const refused = await p.start();
  assert.deepEqual(
    [refused.status, refused.body.code, refused.body.details],
    [409, "RESTAURANT_CLOSED", { nextOpensAt: "2027-01-13T10:00:00.000Z" }]
  );
  assert.equal(stripe.checkoutSessionsCreated(), 0);
  await takesOrdersInPerson(p);

  await expectAt(t, p, [
    ["2027-01-13T09:59:59Z", "2027-01-13T10:00:00.000Z"],
    ["2027-01-13T10:00:00Z", true],
    ["2027-01-13T12:59:59Z", true],
    ["2027-01-13T13:00:00Z", "2027-01-13T16:00:00.000Z"],
    ["2027-01-13T20:59:59Z", true],
    // Closed for the day, and it only opens on Wednesdays.
    ["2027-01-13T21:00:00Z", "2027-01-20T10:00:00.000Z"],
  ]);
  t.mock.timers.setTime(new Date("2027-01-13T10:00:00Z").getTime());
  assert.equal((await p.start()).status, 201);
});

test("a guest who started before closing time still gets their order", async (t) => {
  const p = await placeAt(t, "2027-01-13T20:59:00Z");
  await hoursAre(p, { wed: [{ open: "11:00", close: "22:00" }] });
  const clientOrderId = randomUUID();
  const started = await p.start({ clientOrderId });
  assert.equal(started.status, 201, JSON.stringify(started.body));

  t.mock.timers.setTime(new Date("2027-01-13T21:05:00Z").getTime());
  assert.equal((await availability(p)).reason, "RESTAURANT_CLOSED");
  const again = await p.start({ clientOrderId });
  assert.deepEqual([again.status, again.body], [200, started.body]);
  await pay(p, started.body.url);
  assert.equal((await p.staff.event("bill.paid")).totalCents, 1450);
});

test("a range that closes before it opens runs past midnight, also from Sunday into Monday", async (t) => {
  const p = await placeAt(t, "2027-01-15T16:00:00Z");
  await hoursAre(p, { fri: [{ open: "18:00", close: "02:00" }], sun: [{ open: "20:00", close: "00:00" }, { open: "12:00", close: "15:00" }] });
  await expectAt(t, p, [
    ["2027-01-15T16:59:00Z", "2027-01-15T17:00:00.000Z"],
    ["2027-01-15T17:00:00Z", true],
    ["2027-01-15T23:30:00Z", true],
    ["2027-01-16T00:59:00Z", true],
    ["2027-01-16T01:00:00Z", "2027-01-17T11:00:00.000Z"],
    ["2027-01-17T22:59:00Z", true],
    ["2027-01-17T23:00:00Z", "2027-01-22T17:00:00.000Z"],
  ]);
  await hoursAre(p, { sun: [{ open: "20:00", close: "01:00" }] });
  await expectAt(t, p, [
    ["2027-01-17T23:59:00Z", true],
    ["2027-01-18T00:00:00Z", "2027-01-24T19:00:00.000Z"],
  ]);
});

test("Opening Hours are in the restaurant's own timezone", async (t) => {
  const p = await placeAt(t, "2027-01-13T12:00:00Z", { settings: { timezone: "America/New_York" } });
  await hoursAre(p, { wed: [{ open: "11:00", close: "22:00" }] });
  await expectAt(t, p, [
    ["2027-01-13T15:59:00Z", "2027-01-13T16:00:00.000Z"],
    ["2027-01-13T16:00:00Z", true],
    // Already Thursday in Berlin and UTC.
    ["2027-01-14T02:59:00Z", true],
    ["2027-01-14T03:00:00Z", "2027-01-20T16:00:00.000Z"],
  ]);
});

test("Opening Hours follow the clock on the night summer time starts", async (t) => {
  // In Berlin 02:00 becomes 03:00 at 01:00 UTC on Sunday 28 March 2027.
  const p = await placeAt(t, "2027-03-27T16:00:00Z");
  await hoursAre(p, { sat: [{ open: "18:00", close: "02:30" }], sun: [{ open: "11:00", close: "22:00" }] });
  await expectAt(t, p, [
    ["2027-03-27T17:00:00Z", true],
    ["2027-03-28T00:59:00Z", true],
    // The clock goes from 01:59 to 03:00, past closing time.
    ["2027-03-28T01:00:00Z", "2027-03-28T09:00:00.000Z"],
    ["2027-03-28T09:00:00Z", true],
    ["2027-03-28T20:00:00Z", "2027-04-03T16:00:00.000Z"],
  ]);
  // A range the clock skips altogether is next open a week later.
  await hoursAre(p, { sun: [{ open: "02:15", close: "02:45" }] });
  await expectAt(t, p, [
    ["2027-03-28T00:30:00Z", "2027-04-04T00:15:00.000Z"],
    ["2027-03-28T01:00:00Z", "2027-04-04T00:15:00.000Z"],
  ]);
});

test("Opening Hours follow the clock on the night summer time ends", async (t) => {
  // In Berlin 03:00 becomes 02:00 at 01:00 UTC on Sunday 31 October 2027.
  const p = await placeAt(t, "2027-10-30T12:00:00Z");
  await hoursAre(p, { sat: [{ open: "18:00", close: "02:30" }], sun: [{ open: "11:00", close: "22:00" }] });
  await expectAt(t, p, [
    ["2027-10-30T16:00:00Z", true],
    ["2027-10-31T00:29:00Z", true],
    // Closed the first time the clock shows 02:30, and still when it does again.
    ["2027-10-31T00:30:00Z", "2027-10-31T10:00:00.000Z"],
    ["2027-10-31T01:15:00Z", "2027-10-31T10:00:00.000Z"],
    ["2027-10-31T10:00:00Z", true],
  ]);
  // Open through the hour that comes twice.
  await hoursAre(p, { sat: [{ open: "22:00", close: "04:00" }] });
  await expectAt(t, p, [
    ["2027-10-31T00:30:00Z", true],
    ["2027-10-31T02:59:00Z", true],
    ["2027-10-31T03:00:00Z", "2027-11-06T21:00:00.000Z"],
  ]);
});

test("a restaurant with no Opening Hours, never set or cleared again, is never closed", async (t) => {
  const p = await placeAt(t, "2027-01-13T03:00:00Z");
  await expectAt(t, p, [["2027-01-13T03:00:00Z", true], ["2027-01-17T12:00:00Z", true]]);
  await hoursAre(p, { mon: [{ open: "11:00", close: "12:00" }] });
  assert.equal((await p.start()).body.code, "RESTAURANT_CLOSED");
  await hoursAre(p, {});
  assert.equal((await p.start()).status, 201);
});

test("paused is said before closed", async (t) => {
  const p = await placeAt(t, "2027-01-13T03:00:00Z");
  await hoursAre(p, { mon: [{ open: "11:00", close: "12:00" }] });
  await settingsAre(p, { onlinePickupPaused: true });
  assert.deepEqual(await availability(p), { available: false, reason: "ONLINE_PICKUP_PAUSED", nextOpensAt: null });
});

const LIMIT = 30;

// `client` is the X-Forwarded-For the app receives; the proxy adds the last address.
const startFrom = (p, client, body) => p.start(body).set("X-Forwarded-For", client);

// Starts `count` new checkouts and expects every one to be let through.
const startMany = async (p, client, count) => {
  for (let i = 0; i < count; i += 1) {
    const started = await startFrom(p, client);
    assert.equal(started.status, 201, `checkout ${i + 1}: ${JSON.stringify(started.body)}`);
  }
};

test("too many checkouts from one client are refused, for that client at that restaurant only", async (t) => {
  const p = await placeAt(t, "2027-01-13T12:00:00Z");
  const other = await place();
  const clientOrderId = randomUUID();
  const first = await startFrom(p, "203.0.113.1", { clientOrderId });
  assert.equal(first.status, 201);
  await startMany(p, "203.0.113.1", LIMIT - 1);
  const made = stripe.checkoutSessionsCreated();

  // Neither an address the client made up nor another spelling of the slug helps.
  const again = { clientOrderId: randomUUID() };
  for (const refused of [
    await startFrom(p, "203.0.113.1", again),
    await startFrom(p, "198.51.100.7, 203.0.113.1"),
    await request(app)
      .post(`/api/v1/r/${p.slug.toUpperCase()}/pickups`)
      .set("X-Forwarded-For", "203.0.113.1")
      .send({ clientOrderId: randomUUID(), guestName: "Ada", items: p.pizzaAndBeer }),
  ]) {
    assert.deepEqual([refused.status, refused.body.code], [429, "RATE_LIMITED"]);
    const { retryAfterMs } = refused.body.details;
    assert.ok(retryAfterMs > 0 && retryAfterMs <= 15 * 60_000, String(retryAfterMs));
  }
  assert.equal(stripe.checkoutSessionsCreated(), made);

  assert.equal((await startFrom(p, "203.0.113.2")).status, 201);
  assert.equal((await startFrom(other, "203.0.113.1")).status, 201);
  // A checkout they already have is still theirs.
  const repeat = await startFrom(p, "203.0.113.1", { clientOrderId });
  assert.deepEqual([repeat.status, repeat.body], [200, first.body]);

  t.mock.timers.tick(15 * 60_000);
  assert.equal((await startFrom(p, "203.0.113.1", again)).status, 201);
});

test("only new checkouts count: repeats, also at the same moment, and refused ones do not", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const sameMoment = await Promise.all(Array.from({ length: 5 }, () => startFrom(p, "203.0.113.9", { clientOrderId })));
  assert.deepEqual(sameMoment.map(({ status }) => status).sort(), [200, 200, 200, 200, 201]);
  for (let i = 0; i < LIMIT; i += 1) {
    assert.equal((await startFrom(p, "203.0.113.9", { clientOrderId })).status, 200);
    assert.equal((await startFrom(p, "203.0.113.9", { items: [] })).status, 400);
    assert.equal((await startFrom(p, "203.0.113.9", { items: [{ productId: randomUUID().replaceAll("-", "").slice(0, 24), quantity: 1 }] })).status, 409);
  }
  await startMany(p, "203.0.113.9", LIMIT - 1);
  assert.equal((await startFrom(p, "203.0.113.9")).status, 429);
});
