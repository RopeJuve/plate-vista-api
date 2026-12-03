// Service simulation: one restaurant through a whole evening, end to end.
//
// It runs the real app (HTTP + /ws) against an in-memory MongoDB replica set.
// Only the two outside services are swapped for the repo's fakes: Stripe
// (test/support/fakeStripe.js) and fiskaly's TSE (test/support/fakeFiskaly.js).
// Everything else happens the way the apps do it: the owner registers and sets
// the restaurant up over REST, guests scan QR codes, everyone orders, edits,
// cancels and calls the waiter over the socket, the kitchen and bar screens
// work their tickets, and every table pays its bill a different way, all at
// the same time. The TSE then signs every order and payment, guests open their
// receipts, and staff close every table.
//
// Run: npm run test:simulation
// Tune: SIM_TABLES (default 6), SIM_ROUNDS (rounds of ordering, default 2),
//       SIM_SEED (which dishes guests pick, default 42).
// With GITHUB_STEP_SUMMARY set, a summary table is written there.
process.env.JWT_SECRET = "test-secret-service-simulation";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
process.env.INTERNAL_SECRET = "internal-secret-service-simulation";

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import { setStripeClient } from "../../src/modules/payouts/stripe.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { setFiskalyClient } from "../../src/modules/tse/tse.service.js";
import { createFakeStripe } from "../support/fakeStripe.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";
import { Device, eventually, expectStatus, httpAs } from "./clients.js";

const TABLES = Number.parseInt(process.env.SIM_TABLES || "6", 10);
const ROUNDS = Number.parseInt(process.env.SIM_ROUNDS || "2", 10);
const SEED = Number.parseInt(process.env.SIM_SEED || "42", 10);

const WEBHOOK_SECRET = "whsec_service_simulation";
const STRIPE_ENV = {
  STRIPE_SECRET_KEY: "sk_test_service_simulation",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: "https://dashboard.example.com",
  GUEST_APP_URL: "https://guest.example.com",
  STRIPE_APPLICATION_FEE_BPS: "0",
};
const LEGAL = {
  legalName: "Trattoria Simulazione GmbH",
  address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin", country: "DE" },
  taxNumber: "27/123/45678",
};
const PASSWORD = "supersecret1";
const TICKET_STEPS = ["accepted", "preparing", "ready", "served"];

// The menu, by Default Category name. Kitchen categories go to the kitchen
// ticket, drinks to the bar ticket.
const MENU = [
  { title: "Margherita", priceCents: 1050, category: "Pizza" },
  { title: "Diavola", priceCents: 1290, category: "Pizza" },
  { title: "Carbonara", priceCents: 1190, category: "Pasta" },
  { title: "Bruschetta", priceCents: 690, category: "Starters" },
  { title: "Tiramisu", priceCents: 650, category: "Desserts" },
  { title: "Pils 0.5", priceCents: 450, category: "Beer" },
  { title: "Cola", priceCents: 320, category: "Soft Drinks" },
  { title: "Primitivo", priceCents: 590, category: "Wine" },
  { title: "Espresso", priceCents: 250, category: "Hot Drinks" },
];

// How each table's evening goes. Tables beyond six repeat the list.
const PLANS = [
  { payment: "CASH", twist: "waiter adds a round of drinks from the pad" },
  { payment: "CARD_TERMINAL", twist: "guest edits a pending order" },
  { payment: "ONLINE", twist: "guest cancels an order before the kitchen starts" },
  { payment: "CARD_READER", twist: "guest calls the waiter" },
  { payment: "CASH", twist: "kitchen cancels a ticket; dessert lands while the waiter takes payment" },
  { payment: "ONLINE_POLLED", twist: "Stripe's webhook arrives only after the guest polled for the receipt" },
];

// A small seeded PRNG (mulberry32), so a run can be repeated exactly.
const prng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

let replset;
let server;
let sockets;
let port;
let stripe;
let fiskaly;
const devices = [];
const summary = [];

const connect = async (name, token) => {
  const device = await Device.connect(name, { server, port, token });
  devices.push(device);
  return device;
};

test.before(async () => {
  Object.assign(process.env, STRIPE_ENV);
  stripe = createFakeStripe();
  setStripeClient(stripe);
  fiskaly = createFakeFiskaly();
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));

  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  const { default: app } = await import("../../src/app.js");
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  sockets = attachWebSocket(server);
}, { timeout: 180_000 });

test.after(async () => {
  for (const device of devices) device.close();
  for (const client of sockets?.clients || []) client.terminate();
  if (sockets) await new Promise((resolve) => sockets.close(() => resolve()));
  if (server) await new Promise((resolve) => server.close(() => resolve()));
  setStripeClient(null);
  setFiskalyClient(null);
  await disconnectDatabase();
  await replset?.stop();
});

// ---------------------------------------------------------------------------
// Opening: the owner sets up the restaurant the way the dashboard does.
// ---------------------------------------------------------------------------

const openRestaurant = async () => {
  const slug = `trattoria-${randomUUID().slice(0, 6)}`;
  const registered = await expectStatus(
    httpAs(server).post("/auth/register", {
      restaurantName: "Trattoria Simulazione",
      slug,
      employee: "Owner Olga",
      email: `owner-${slug}@example.com`,
      password: PASSWORD,
    }),
    201,
    "register"
  );
  const owner = httpAs(server, registered.accessToken);
  const restaurantId = registered.restaurant.id;

  // Legal details, then the TSE (fiskaly, faked).
  await expectStatus(owner.put("/restaurant/legal", LEGAL), 200, "legal");
  const tse = await expectStatus(owner.post("/tse/setup"), 200, "tse setup");
  assert.equal(tse.active, true, JSON.stringify(tse));

  // Payout Account: the owner starts Stripe onboarding; finishing it happens
  // on Stripe's hosted page, which this simulation stands in for.
  await expectStatus(owner.post("/restaurant/payout-account"), 200, "payout account");
  await Restaurant.updateOne(
    { _id: restaurantId },
    { $set: { "payoutAccount.chargesEnabled": true, "payoutAccount.detailsSubmitted": true } }
  );
  const { payoutAccount } = await Restaurant.findById(restaurantId).lean();
  const stripeAccountId = payoutAccount.stripeAccountId;
  assert.ok(stripeAccountId, "the Payout Account has a Stripe account id");

  // Menu, in the Default Categories.
  const categories = await expectStatus(owner.get("/categories"), 200, "categories");
  const categoryList = Array.isArray(categories) ? categories : categories.categories || categories.items;
  const categoryByName = new Map(categoryList.map((category) => [category.name, category]));
  const menu = [];
  for (const dish of MENU) {
    const category = categoryByName.get(dish.category);
    assert.ok(category, `default category ${dish.category} exists`);
    const created = await expectStatus(
      owner.post("/menu-items", {
        title: dish.title,
        priceCents: dish.priceCents,
        categoryId: String(category._id || category.id),
        inStock: true,
      }),
      201,
      `menu item ${dish.title}`
    );
    menu.push({ ...dish, id: String(created._id || created.id), station: category.station });
  }

  // Tables, each with its QR code.
  const tables = [];
  for (let number = 1; number <= TABLES; number += 1) {
    const table = await expectStatus(owner.post("/table", { tableNumber: number, capacity: 4 }), 201, `table ${number}`);
    assert.ok(table.qrCode, `table ${number} has a QR code`);
    tables.push({ id: String(table._id || table.id), number, qrCode: table.qrCode });
  }

  // Staff, who then log in on their own devices.
  const login = async (employee, position) => {
    await expectStatus(owner.post("/employee", { employee, password: PASSWORD, position }), 201, `hire ${employee}`);
    const res = await expectStatus(
      httpAs(server).post("/auth/employee/login", { restaurant: slug, employee, password: PASSWORD }),
      200,
      `login ${employee}`
    );
    return res.accessToken;
  };
  const waiterToken = await login("Waiter Walter", "waiter");
  const kitchenToken = await login("Chef Carla", "kitchen");
  const barToken = await login("Barkeeper Bruno", "bar");

  // One Simulated Reader per table that pays at a card reader.
  const readers = new Map();
  for (const table of tables) {
    if (planOf(table.number).payment !== "CARD_READER") continue;
    const reader = await expectStatus(
      owner.post("/restaurant/card-readers/simulated", { name: `Reader T${table.number}` }),
      201,
      "simulated reader"
    );
    readers.set(table.number, reader.id);
  }

  return {
    slug,
    restaurantId,
    stripeAccountId,
    menu,
    tables,
    readers,
    owner,
    waiter: httpAs(server, waiterToken),
    tokens: { waiter: waiterToken, kitchen: kitchenToken, bar: barToken },
  };
};

const planOf = (tableNumber) => PLANS[(tableNumber - 1) % PLANS.length];

// ---------------------------------------------------------------------------
// One table's evening.
// ---------------------------------------------------------------------------

const deliverWebhook = (event) => {
  const { body, signature } = stripe.signedEvent(event, WEBHOOK_SECRET);
  return request(server)
    .post("/api/v1/webhooks/stripe")
    .set("Content-Type", "application/json")
    .set("Stripe-Signature", signature)
    .send(body);
};

const stripeEvent = (type, account, object) => ({
  id: `evt_${randomUUID()}`,
  object: "event",
  type,
  account,
  livemode: false,
  created: Math.floor(Date.now() / 1000),
  data: { object },
});

const serveTable = async (place, table, screens) => {
  const plan = planOf(table.number);
  const started = Date.now();
  const random = prng(SEED * 1000 + table.number);
  const pick = (station) => {
    const dishes = place.menu.filter((dish) => !station || dish.station === station);
    return dishes[Math.floor(random() * dishes.length)];
  };
  const tag = `T${table.number}`;

  // What we expect the bill to be, worked out here from menu prices, never
  // read back from the server: orderId -> cents still on the bill.
  const expected = new Map();
  const priceOf = (items) =>
    items.reduce((sum, { productId, quantity }) => sum + place.menu.find((d) => d.id === productId).priceCents * quantity, 0);
  const expectedTotal = () => [...expected.values()].reduce((a, b) => a + b, 0);

  // --- Guests arrive: the host scans the QR code, a friend joins with the code.
  const scan = (body = {}) => httpAs(server).post(`/auth/table/${table.qrCode}`, body);
  const host = await expectStatus(scan(), 200, `${tag} host scan`);
  assert.equal(host.opened, true, `${tag}: the first scan opens the table`);
  const sessionId = String(host.sessionId);
  const noCode = await scan();
  assert.equal(noCode.body.code, "JOIN_CODE_REQUIRED", `${tag}: a second guest needs the join code`);
  const wrongCode = await scan({ joinCode: "ZZZZ" });
  assert.equal(wrongCode.body.code, "JOIN_CODE_INVALID", `${tag}: a wrong join code is refused`);
  const friend = await expectStatus(scan({ joinCode: host.joinCode }), 200, `${tag} friend scan`);
  assert.equal(String(friend.sessionId), sessionId, `${tag}: both guests share one bill`);

  const hostPhone = await connect(`${tag} host`, host.token);
  const friendPhone = await connect(`${tag} friend`, friend.token);
  const hostHttp = httpAs(server, host.token);
  const { kitchen, bar, waiterPad } = screens;
  const screenFor = (station) => (station === "kitchen" ? kitchen : bar);

  const order = async (device, items) => {
    const { order: placed } = await device.must("order.create", { clientOrderId: randomUUID(), items });
    assert.equal(placed.totalCents, priceOf(items), `${tag}: order total is priced from the menu`);
    assert.equal(String(placed.sessionId), sessionId);
    expected.set(placed._id, placed.totalCents);
    return placed;
  };
  const meal = () => [
    { productId: pick("kitchen").id, quantity: 1 + Math.floor(random() * 2) },
    { productId: pick("bar").id, quantity: 1 + Math.floor(random() * 2) },
  ];

  // Kitchen and bar each move their ticket of the order to served.
  const work = async (placed, { skip = [] } = {}) => {
    await Promise.all(
      placed.tickets
        .filter((ticket) => ticket.status !== "cancelled" && !skip.includes(ticket.station))
        .map(async ({ station }) => {
          for (const status of TICKET_STEPS) {
            await screenFor(station).must("order.status", { orderId: placed._id, status, station });
          }
        })
    );
  };

  const stats = { orders: 0, twist: plan.twist };
  for (let round = 0; round < ROUNDS; round += 1) {
    const placed = await Promise.all([order(hostPhone, meal()), order(friendPhone, meal())]);

    if (round === 0 && plan.twist.startsWith("guest edits")) {
      const items = [{ productId: pick("kitchen").id, quantity: 3 }];
      const { order: edited } = await hostPhone.must("order.update", { orderId: placed[0]._id, items });
      assert.equal(edited.totalCents, priceOf(items), `${tag}: the edit reprices the order`);
      expected.set(edited._id, edited.totalCents);
      placed[0] = edited;
    }
    if (round === 0 && plan.twist.startsWith("guest cancels")) {
      const extra = await order(friendPhone, [{ productId: pick("kitchen").id, quantity: 1 }]);
      await friendPhone.must("order.cancel", { orderId: extra._id, reason: "changed my mind" });
      expected.delete(extra._id);
      stats.orders += 1;
    }
    if (round === 0 && plan.twist.startsWith("waiter adds")) {
      const items = [{ productId: pick("bar").id, quantity: 2 }];
      const { order: drinks } = await waiterPad.must("order.create", {
        clientOrderId: randomUUID(),
        tableId: table.id,
        items,
      });
      assert.equal(String(drinks.sessionId), sessionId, `${tag}: the waiter's order joins the guests' bill`);
      expected.set(drinks._id, priceOf(items));
      await hostPhone.waitForEvent("order.created", (data) => data.order._id === drinks._id);
      placed.push(drinks);
    }
    if (round === 0 && plan.twist.startsWith("kitchen cancels")) {
      const target = placed[1];
      await kitchen.must("order.status", { orderId: target._id, status: "accepted", station: "kitchen" });
      await kitchen.must("order.cancel", { orderId: target._id, station: "kitchen", reason: "out of dough" });
      const kitchenCents = target.items.filter((line) => line.station === "kitchen")
        .reduce((sum, line) => sum + line.lineTotalCents, 0);
      expected.set(target._id, target.totalCents - kitchenCents);
      await friendPhone.waitForEvent("order.statusChanged", (data) => data.orderId === target._id && data.reason);
      await work(target, { skip: ["kitchen"] });
      placed.splice(1, 1);
    }

    stats.orders += placed.length;
    await Promise.all(placed.map((p) => work(p)));
    for (const p of placed) {
      await hostPhone.waitForEvent("order.statusChanged", (data) => data.orderId === p._id && data.status === "served");
    }
  }

  if (plan.twist.startsWith("guest calls")) {
    await hostPhone.must("waiter.call", {});
    await waiterPad.waitForEvent("waiter.called", (data) => data.sessionId === sessionId);
    await waiterPad.must("waiter.dismiss", { sessionId });
    await friendPhone.waitForEvent("waiter.dismissed", (data) => data.sessionId === sessionId);
  }

  // --- The bill, as both the guest and the waiter see it.
  const guestBill = await expectStatus(hostHttp.get(`/sessions/${sessionId}/bill`), 200, `${tag} guest bill`);
  assert.equal(guestBill.totalCents, expectedTotal(), `${tag}: the bill adds up`);
  assert.equal(guestBill.payment, null);
  let total = guestBill.totalCents;

  // --- Paying.
  const pay = (method, expectedTotalCents) =>
    place.waiter.post(`/sessions/${sessionId}/payments`, { method, clientPaymentId: randomUUID(), expectedTotalCents });

  if (plan.payment === "CASH" || plan.payment === "CARD_TERMINAL") {
    if (plan.twist.includes("dessert lands")) {
      // The waiter read the total; a guest orders dessert before the cash is in.
      const dessert = await order(hostPhone, [{ productId: place.menu.find((d) => d.title === "Tiramisu").id, quantity: 2 }]);
      stats.orders += 1;
      const stale = await pay(plan.payment, total);
      assert.equal(stale.status, 409, `${tag}: a stale total is refused`);
      assert.equal(stale.body.code, "BILL_CHANGED");
      assert.equal(stale.body.details?.totalCents ?? stale.body.totalCents, expectedTotal());
      await work(dessert);
      total = expectedTotal();
    }
    const payment = await expectStatus(pay(plan.payment, total), 201, `${tag} pay`);
    assert.equal(payment.method, plan.payment);
    assert.equal(payment.amountCents, expectedTotal());
  }

  if (plan.payment === "ONLINE" || plan.payment === "ONLINE_POLLED") {
    assert.equal(guestBill.canPayOnline, true, `${tag}: the guest may pay online`);
    const checkout = await expectStatus(hostHttp.post(`/sessions/${sessionId}/online-payment`), 200, `${tag} online`);
    const checkoutUrl = checkout.url || checkout.checkoutUrl;
    const checkoutSessionId = String(checkoutUrl).split("/").pop();
    assert.match(checkoutSessionId, /^cs_test_/, JSON.stringify(checkout));
    const frozen = await friendPhone.waitForEvent("bill.frozen", (data) => data.sessionId === sessionId);
    assert.equal(frozen.kind, "ONLINE");
    assert.equal(frozen.totalCents, expectedTotal());
    const blocked = await friendPhone.ask("order.create", {
      clientOrderId: randomUUID(),
      items: [{ productId: pick("bar").id, quantity: 1 }],
    });
    assert.equal(blocked.error?.code, "BILL_FROZEN", `${tag}: no orders while the bill is being paid`);

    // The guest pays on Stripe's page.
    stripe.completeCheckoutSession(checkoutSessionId);
    const completed = async () =>
      deliverWebhook(stripeEvent(
        "checkout.session.completed",
        place.stripeAccountId,
        await stripe.checkout.sessions.retrieve(checkoutSessionId, {}, { stripeAccount: place.stripeAccountId })
      ));

    if (plan.payment === "ONLINE") {
      await expectStatus(completed(), 200, `${tag} webhook`);
    } else {
      // No webhook yet: the guest's app polls and the API asks Stripe itself.
      const token = await eventually(async () => {
        const res = await hostHttp.get(`/sessions/${sessionId}/receipt-token`);
        return res.status === 200 && res.body.receiptToken;
      }, { what: `${tag} receipt token` });
      assert.ok(token);
      // The webhook comes late and must not record a second Payment.
      await expectStatus(completed(), 200, `${tag} late webhook`);
    }
  }

  if (plan.payment === "CARD_READER") {
    const readerId = place.readers.get(table.number);
    await expectStatus(
      place.waiter.post(`/sessions/${sessionId}/card-reader-payment`, { readerId, expectedTotalCents: total }),
      200,
      `${tag} card reader`
    );
    const frozen = await hostPhone.waitForEvent("bill.frozen", (data) => data.sessionId === sessionId);
    assert.equal(frozen.kind, "CARD_READER");
    await expectStatus(
      place.waiter.post(`/sessions/${sessionId}/card-reader-payment/test-card`, { card: "APPROVED" }),
      200,
      `${tag} tap card`
    );
    const [, intentParams] = stripe.calls.find(
      ([op, params]) => op === "paymentIntents.create" && params.metadata?.sessionId === sessionId
    );
    const intentId = stripe.calls.find(
      ([op, , params]) => op === "terminal.readers.processPaymentIntent" &&
        stripe.paymentIntent(params.payment_intent).metadata?.sessionId === sessionId
    )[2].payment_intent;
    assert.equal(intentParams.amount, expectedTotal());
    await expectStatus(
      deliverWebhook(stripeEvent("payment_intent.amount_capturable_updated", place.stripeAccountId, stripe.paymentIntent(intentId))),
      200,
      `${tag} card webhook`
    );
  }

  // --- Paid: everyone at the table sees it, and the bill takes nothing more.
  const paid = await hostPhone.waitForEvent("bill.paid", (data) => data.sessionId === sessionId);
  const method = plan.payment === "ONLINE_POLLED" ? "ONLINE" : plan.payment;
  assert.equal(paid.method, method);
  assert.equal(paid.totalCents, expectedTotal());
  const late = await friendPhone.ask("order.create", {
    clientOrderId: randomUUID(),
    items: [{ productId: pick("bar").id, quantity: 1 }],
  });
  assert.equal(late.error?.code, "BILL_PAID", `${tag}: a paid bill takes no more orders`);

  // --- The TSE signs the payment; the guest opens the receipt without logging in.
  await hostPhone.waitForEvent("payment.signed", (data) => data.receiptToken === paid.receiptToken, 15_000);
  const bill = await expectStatus(place.waiter.get(`/sessions/${sessionId}/bill`), 200, `${tag} staff bill`);
  assert.equal(bill.payment.signature.status, "SIGNED");
  assert.equal(bill.payment.amountCents, expectedTotal());
  const receipt = await expectStatus(httpAs(server).get(`/receipts/${paid.receiptToken}`), 200, `${tag} receipt`);
  assert.equal(receipt.totalCents, expectedTotal(), `${tag}: the receipt shows the bill's total`);
  assert.equal(receipt.method, method);
  assert.ok(receipt.signature?.value, `${tag}: the receipt carries the TSE signature`);

  // --- Staff close the table; the guests' phones are told and disconnected.
  await expectStatus(place.waiter.post(`/sessions/${sessionId}/close`), 200, `${tag} close`);
  await hostPhone.waitForEvent("session.closed", (data) => String(data.sessionId) === sessionId);
  assert.equal(await hostPhone.waitForClose(), 4004);
  assert.equal(await friendPhone.waitForClose(), 4004);

  summary.push({
    table: table.number,
    orders: stats.orders,
    twist: stats.twist,
    method,
    totalCents: expectedTotal(),
    signed: bill.payment.signature.status,
    seconds: ((Date.now() - started) / 1000).toFixed(1),
  });
  return { sessionId, method, totalCents: expectedTotal(), paymentId: bill.payment.id };
};

// ---------------------------------------------------------------------------
// The evening.
// ---------------------------------------------------------------------------

// A table takes about 10s a round; give a slow CI runner plenty of room.
const TIMEOUT_MS = 120_000 + TABLES * ROUNDS * 20_000;

test(`service night: ${TABLES} tables order, eat and pay at the same time`, { timeout: TIMEOUT_MS }, async () => {
  assert.ok(TABLES >= 1 && TABLES <= 50, "SIM_TABLES must be between 1 and 50");
  assert.ok(ROUNDS >= 1 && ROUNDS <= 10, "SIM_ROUNDS must be between 1 and 10");
  const place = await openRestaurant();

  // Staff devices. Each screen serves at most two tables, as a real
  // restaurant's would, and stays under the socket's message limit.
  const screensNeeded = Math.ceil(TABLES / 2);
  const kitchens = [];
  const bars = [];
  const pads = [];
  for (let i = 0; i < screensNeeded; i += 1) {
    kitchens.push(await connect(`kitchen screen ${i + 1}`, place.tokens.kitchen));
    bars.push(await connect(`bar screen ${i + 1}`, place.tokens.bar));
    pads.push(await connect(`waiter pad ${i + 1}`, place.tokens.waiter));
  }

  const results = await Promise.all(
    place.tables.map((table, i) =>
      serveTable(place, table, {
        kitchen: kitchens[i % screensNeeded],
        bar: bars[i % screensNeeded],
        waiterPad: pads[i % screensNeeded],
      })
    )
  );

  // --- Closing time: the board is empty and every table is free again.
  const board = await expectStatus(place.waiter.get("/staff/board"), 200, "board");
  assert.equal(board.sessions.length, 0, "no table is still open");
  assert.equal(board.tables.filter((t) => t.status !== "vacant").length, 0, "every table is vacant");
  const closed = new Map(board.recentlyClosed.map((s) => [String(s._id), s]));
  for (const result of results) {
    assert.equal(closed.get(result.sessionId)?.totalCents, result.totalCents, "closed table keeps its total");
  }

  // Every payment is distinct (no double payment) and signed; nothing failed at the TSE.
  assert.equal(new Set(results.map((r) => r.paymentId)).size, TABLES);
  const failed = await expectStatus(place.owner.get("/tse/failed"), 200, "tse failed");
  assert.deepEqual(failed.items, [], "no failed TSE signatures");
  assert.ok(fiskaly.calls.filter((call) => call.op === "finishTx").length >= TABLES, "the TSE finished a transaction per payment");

  // The day's takings by payment method match what the tables paid.
  const groups = await expectStatus(place.owner.get("/statistics/sales/payment-methods"), 200, "stats");
  const reported = Object.fromEntries(groups.flatMap((group) => group.methods).map((row) => [row.method, row]));
  const takings = results.reduce((sum, r) => sum + r.totalCents, 0);
  for (const method of new Set(results.map((r) => r.method))) {
    const paidThisWay = results.filter((r) => r.method === method);
    assert.equal(reported[method]?.count, paidThisWay.length, `${method} payments counted`);
    assert.equal(reported[method]?.totalCents, paidThisWay.reduce((sum, r) => sum + r.totalCents, 0), `${method} takings`);
  }
  assert.equal(groups.reduce((sum, group) => sum + group.totalCents, 0), takings, "statistics add up to the takings");

  writeSummary(takings);
});

const euros = (cents) => `${(cents / 100).toFixed(2)} €`;

const writeSummary = (takings) => {
  summary.sort((a, b) => a.table - b.table);
  const lines = [
    `### Service simulation: ${TABLES} tables, ${ROUNDS} rounds, seed ${SEED}`,
    "",
    "| Table | Orders | Paid by | Total | TSE | Took | What happened |",
    "|---|---|---|---|---|---|---|",
    ...summary.map((row) =>
      `| ${row.table} | ${row.orders} | ${row.method} | ${euros(row.totalCents)} | ${row.signed} | ${row.seconds}s | ${row.twist} |`
    ),
    "",
    `**Takings:** ${euros(takings)}`,
    "",
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
};
