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
  const token = generateToken(owner);
  const api = (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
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
    staff: await connect(token),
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
