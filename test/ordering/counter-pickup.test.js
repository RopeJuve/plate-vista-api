process.env.JWT_SECRET = "test-secret-counter-pickup";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import { createTseSweep } from "../../src/jobs/tseSweep.js";
import Payment from "../../src/modules/payments/payment.model.js";
import { signing } from "../../src/modules/payments/signing.js";
import Order from "../../src/modules/ordering/order.model.js";
import PickupCounter from "../../src/modules/ordering/pickupCounter.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { setFiskalyClient, setupTse } from "../../src/modules/tse/tse.service.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";

// A Pickup entered by staff at the counter (#155): its order is held until it is
// paid, then released to the stations. Everything goes over HTTP and the
// WebSocket, as staff screens and guests see it.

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

// A restaurant with pickup on, an active TSE, table 4, a pizza (10.00 €,
// kitchen), a beer (4.50 €, bar), and a bar and a kitchen screen connected.
const place = async (settings = {}) => {
  const suffix = randomUUID().slice(0, 8);
  const restaurant = await Restaurant.create({
    name: `R${suffix}`,
    slug: `r-${suffix}`,
    legal: LEGAL,
    pickupEnabled: true,
    ...settings,
  });
  const restaurantId = restaurant._id;
  await setupTse(restaurantId);
  const hire = (position) =>
    Employee.create({
      restaurantId,
      employee: `${position}-${suffix}`,
      email: `${position}-${suffix}@example.com`,
      password: "x".repeat(60),
      position,
      role: position === "bar" ? "staff" : position,
    });
  const table = await Table.create({ restaurantId, tableNumber: 4, capacity: 4 });
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", position: 1 });
  const drinks = await Category.create({ restaurantId, name: "drinks", station: "bar", position: 2 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: drinks._id, inStock: true });
  const owner = await hire("owner");
  const barToken = generateToken(await hire("bar"));
  const bar = await connect(barToken);
  const kitchen = await connect(generateToken(await hire("kitchen")));
  const api = (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${generateToken(owner)}`).send(body);
  const pizzaAndBeer = [{ productId: String(pizza._id), quantity: 1 }, { productId: String(beer._id), quantity: 1 }];
  const enter = (payload = {}, screen = bar) =>
    screen.ask("order.create", { clientOrderId: randomUUID(), items: pizzaAndBeer, pickup: {}, ...payload });
  const pay = (sessionId, body = {}) =>
    api("post", `/sessions/${sessionId}/payments`, {
      method: "CASH",
      clientPaymentId: randomUUID(),
      expectedTotalCents: 1450,
      ...body,
    });
  return {
    restaurantId,
    table,
    pizza,
    beer,
    bar,
    kitchen,
    api,
    enter,
    pay,
    // Another bar screen: one socket takes 10 messages in 10 seconds.
    screen: () => connect(barToken),
    // The held order of a new Pickup with a pizza and a beer (14.50 €).
    pickup: async (guestName, screen) => {
      const ack = await enter({ pickup: guestName ? { guestName } : {} }, screen);
      assert.equal(ack.ok, true, JSON.stringify(ack));
      return ack.data.order;
    },
    board: async () => (await api("get", "/staff/board")).body,
    // What this restaurant sold, wherever staff and owners can see it.
    sales: async () => {
      const [history, summary, byItem, byDate, byCategory] = await Promise.all([
        api("get", "/orders"),
        api("get", "/statistics/summary"),
        api("get", "/statistics/sales/menu-items"),
        api("get", "/statistics/orders/by-date"),
        api("get", "/statistics/sales/categories"),
      ]);
      const items = await MenuItem.find({ restaurantId }).lean();
      return {
        history: history.body.orders.map((order) => order._id),
        total: history.body.total,
        summary: summary.body.totalCents,
        byItem: byItem.body.length,
        byDate: byDate.body.length,
        byCategory: byCategory.body.length,
        itemsSold: items.reduce((sum, item) => sum + item.numSold, 0),
      };
    },
  };
};

const NO_SALES = { history: [], total: 0, summary: 0, byItem: 0, byDate: 0, byCategory: 0, itemsSold: 0 };

// Longer than any event takes to arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const eventsOf = (screen, { _id, sessionId }) =>
  screen.messages
    .filter((message) => message.type === "event")
    .filter(({ data }) => [data.sessionId, data.session?._id, data.order?.sessionId].includes(sessionId) || data.orderId === _id)
    .map((message) => message.event);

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

let asked;
test.beforeEach(async () => {
  // The sweep looks across restaurants: leave it only this test's.
  for (const model of [Order, Payment]) await model.deleteMany({}).setOptions({ skipTenant: true });
  fiskaly = createFakeFiskaly();
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));
  // The tests sign with the sweep.
  asked = [];
  signing.requestSigning = async ({ kind, id }) => {
    asked.push({ kind, id: String(id) });
  };
});

test.afterEach(() => {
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

test("a counter order gets its Pickup Number and reaches the stations when it is paid", async () => {
  const p = await place();
  const held = await p.pickup("Ada");
  assert.equal(held.held, true);
  const paid = await p.pay(held.sessionId);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  assert.equal(paid.body.pickupNumber, 1);

  for (const screen of [p.bar, p.kitchen]) {
    const { order } = await screen.event("order.created");
    assert.equal(order._id, held._id);
    assert.equal(order.held, false);
    assert.deepEqual(order.tickets.map(({ station, status }) => [station, status]), [["kitchen", "pending"], ["bar", "pending"]]);
    const { session } = await screen.event("pickup.updated");
    assert.equal(session.pickupNumber, 1);
    assert.equal(session.guestName, "Ada");
    assert.equal(session.heldOrder, null);
    // The number is known before the ticket arrives.
    assert.deepEqual(eventsOf(screen, held).slice(0, 3), ["session.opened", "pickup.updated", "order.created"]);
  }
  const board = await p.board();
  assert.deepEqual(board.orders, [(await p.kitchen.event("order.created")).order]);
  assert.equal(board.sessions[0].pickupNumber, 1);
  assert.equal(board.sessions[0].payment.id, paid.body.id);
});

const walk = async (screen, orderId, station, statuses = ["accepted", "preparing", "ready", "served"]) => {
  for (const status of statuses) {
    const moved = await screen.ask("order.status", { orderId, status, station });
    assert.equal(moved.ok, true, JSON.stringify(moved));
  }
};
const failsWith = (ack, code) => {
  assert.equal(ack.ok, false, JSON.stringify(ack));
  assert.equal(ack.error.code, code, JSON.stringify(ack));
};

test("before payment a counter order is on its Pickup only: no ticket, sale or signature", async () => {
  const p = await place();
  const held = await p.pickup(" Ada ");
  await settle();

  for (const screen of [p.bar, p.kitchen]) {
    assert.deepEqual(eventsOf(screen, held), ["session.opened"]);
    const { session } = await screen.event("session.opened");
    assert.equal(session.kind, "pickup");
    assert.equal(session.guestName, "Ada");
    assert.equal(session.pickupNumber, null);
    assert.equal(session.joinCode, null);
    assert.deepEqual(session.heldOrder, held);
  }
  const board = await p.board();
  assert.deepEqual(board.orders, []);
  assert.deepEqual(board.sessions, [(await p.bar.event("session.opened")).session]);
  assert.equal(board.sessions[0].payment, null);
  assert.deepEqual(await p.sales(), NO_SALES);
  assert.equal((await p.api("get", `/orders/${held._id}`)).status, 404);

  assert.equal((await createTseSweep().runOnce()).attempted, 0);
  assert.deepEqual(asked, []);

  // No ticket of it moves, alone or together, and none is cancelled alone.
  failsWith(await p.kitchen.ask("order.status", { orderId: held._id, status: "accepted" }), "BILL_UNPAID");
  failsWith(await p.kitchen.ask("order.status", { orderId: held._id, status: "accepted", station: "kitchen" }), "BILL_UNPAID");
  failsWith(await p.kitchen.ask("order.status", { orderId: held._id, status: "cancelled", station: "kitchen" }), "BILL_UNPAID");
  failsWith(await p.kitchen.ask("order.cancel", { orderId: held._id, station: "kitchen" }), "BILL_UNPAID");
  // And the bill to pay is there.
  const bill = await p.api("get", `/sessions/${held.sessionId}/bill`);
  assert.equal(bill.body.totalCents, 1450);
  assert.deepEqual(bill.body.orders, [held]);
});

for (const method of ["CASH", "CARD_TERMINAL"]) {
  test(`a ${method} payment releases the order; only then is it sold and signed, once`, async () => {
    const p = await place();
    const held = await p.pickup();
    const body = { method, clientPaymentId: randomUUID() };
    const answers = await Promise.all(Array.from({ length: 4 }, () => p.pay(held.sessionId, body)));
    answers.push(await p.pay(held.sessionId, body));
    assert.deepEqual(answers.map((res) => res.status).sort(), [200, 200, 200, 200, 201]);
    for (const res of answers) assert.equal(res.body.pickupNumber, 1);
    assert.equal(new Set(answers.map((res) => res.body.id)).size, 1);
    const paymentId = answers[0].body.id;

    await settle();
    assert.deepEqual(eventsOf(p.kitchen, held), ["session.opened", "pickup.updated", "order.created", "bill.paid"]);
    assert.deepEqual(asked, [{ kind: "ORDER", id: held._id }, { kind: "PAYMENT", id: paymentId }]);
    assert.deepEqual(await p.sales(), {
      history: [held._id], total: 1, summary: 1450, byItem: 2, byDate: 1, byCategory: 2, itemsSold: 2,
    });
    assert.equal((await createTseSweep().runOnce()).attempted, 2);
    assert.equal((await createTseSweep().runOnce()).attempted, 0);
    const receipt = await request(app).get(`/api/v1/receipts/${answers[0].body.receiptToken}`);
    assert.equal(receipt.body.signature.status, "SIGNED");
    assert.equal((await p.api("get", "/tse")).body.failedSignatures, 0);

    // Paid: today's rule for a paid Bill.
    failsWith(await p.bar.ask("order.cancel", { orderId: held._id }), "BILL_PAID");
    failsWith(
      await p.bar.ask("order.update", { orderId: held._id, items: [{ productId: String(p.beer._id), quantity: 1 }] }),
      "BILL_PAID"
    );
    assert.equal((await p.pay(held.sessionId)).body.code, "BILL_PAID");
  });
}

test("two different payments of one Pickup at the same moment release it once", async () => {
  const p = await place();
  const held = await p.pickup();
  const answers = await Promise.all([p.pay(held.sessionId), p.pay(held.sessionId, { method: "CARD_TERMINAL" })]);
  assert.deepEqual(answers.map((res) => res.status).sort(), [201, 409]);
  assert.equal(answers.find((res) => res.status === 409).body.code, "BILL_PAID");
  await settle();
  assert.equal(eventsOf(p.bar, held).filter((name) => name === "order.created").length, 1);
  assert.equal((await p.sales()).itemsSold, 2);
});

test("only staff enter a Pickup, only with pickup on, and never on a table's session", async () => {
  const p = await place();
  const scan = await request(app).post(`/api/v1/auth/table/${p.table.qrCode}`).send({});
  assert.equal(scan.status, 200, JSON.stringify(scan.body));
  const guest = await connect(scan.body.token);
  failsWith(await p.enter({}, guest), "FORBIDDEN");
  failsWith(await p.enter({ tableId: String(p.table._id) }), "VALIDATION");
  failsWith(await p.enter({ sessionId: scan.body.sessionId }), "VALIDATION");
  failsWith(await p.enter({ pickup: { guestName: "x".repeat(61) } }), "VALIDATION");
  assert.equal((await p.board()).sessions.filter((session) => session.kind === "pickup").length, 0);

  const off = await place({ pickupEnabled: false });
  failsWith(await off.enter(), "PICKUP_DISABLED");
  assert.deepEqual((await off.board()).sessions, []);
});

test("a Pickup already placed continues when pickup is switched off", async () => {
  const p = await place();
  const held = await p.pickup();
  const off = await p.api("patch", "/restaurant/settings", { pickupEnabled: false });
  assert.equal(off.status, 200, JSON.stringify(off.body));
  assert.equal((await p.pay(held.sessionId)).status, 201);
  await walk(p.bar, held._id);
  await p.bar.event("session.closed");
});

test("resending the same client order id gives the same Pickup, also when both arrive at once", async () => {
  const p = await place();
  const clientOrderId = randomUUID();
  const [first, second] = await Promise.all([p.enter({ clientOrderId }), p.enter({ clientOrderId }, p.kitchen)]);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(first.data.order, second.data.order);
  assert.equal((await p.board()).sessions.length, 1);

  await p.pay(first.data.order.sessionId);
  const again = await p.enter({ clientOrderId });
  assert.equal(again.data.order._id, first.data.order._id);
  assert.equal(again.data.order.held, false);
  assert.equal((await p.board()).sessions.length, 1);
  await settle();
  assert.equal(eventsOf(p.bar, first.data.order).filter((name) => name === "session.opened").length, 1);
});

test("a Pickup has exactly one order", async () => {
  const p = await place();
  const held = await p.pickup();
  const more = () => p.enter({ pickup: undefined, sessionId: held.sessionId });
  failsWith(await more(), "VALIDATION");
  await p.pay(held.sessionId);
  failsWith(await more(), "BILL_PAID");
});

test("Pickups paid at the same moment get different numbers, counted per restaurant", async () => {
  const [p, other] = await Promise.all([place(), place()]);
  const helds = [];
  for (let i = 0; i < 6; i += 1) helds.push(await p.pickup());
  const theirs = await other.pickup();
  const answers = await Promise.all([...helds.map((held) => p.pay(held.sessionId)), other.pay(theirs.sessionId)]);
  for (const res of answers) assert.equal(res.status, 201, JSON.stringify(res.body));
  const numbers = answers.map((res) => res.body.pickupNumber);
  assert.equal(numbers.pop(), 1);
  assert.deepEqual(numbers.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
});

test("a number that is somehow taken already is skipped, and the payment still goes through", async () => {
  const p = await place();
  const first = await p.pickup();
  assert.equal((await p.pay(first.sessionId)).body.pickupNumber, 1);
  // The counter was lost; the paid Pickup still has number 1.
  await PickupCounter.deleteMany({ restaurantId: p.restaurantId });
  const second = await p.pickup();
  const paid = await p.pay(second.sessionId);
  assert.equal(paid.status, 201, JSON.stringify(paid.body));
  assert.equal(paid.body.pickupNumber, 2);
});

test("Pickup Numbers start again at 04:00 where the restaurant is, also when the clocks change", async (t) => {
  // Before and after 04:00 in Berlin: a winter day, and the night summer time starts.
  const nights = [
    ["2027-01-14T23:30:00Z", "2027-01-15T02:59:00Z", "2027-01-15T03:00:30Z"],
    ["2027-03-27T23:30:00Z", "2027-03-28T01:59:00Z", "2027-03-28T02:00:30Z"],
  ];
  for (const [evening, before, after] of nights) {
    t.mock.timers.enable({ apis: ["Date"], now: new Date(evening) });
    const p = await place();
    const held = [await p.pickup(), await p.pickup(), await p.pickup()];
    const payAt = async (time, { sessionId }) => {
      t.mock.timers.setTime(new Date(time).getTime());
      const paid = await p.pay(sessionId);
      assert.equal(paid.status, 201, JSON.stringify(paid.body));
      return paid.body.pickupNumber;
    };
    assert.equal(await payAt(evening, held[0]), 1);
    assert.equal(await payAt(before, held[1]), 2);
    assert.equal(await payAt(after, held[2]), 1);
    t.mock.timers.reset();
  }
});

test("handing over the last ticket closes the Pickup, whichever station is last", async () => {
  const p = await place();
  const held = await p.pickup();
  await p.pay(held.sessionId);
  await walk(p.kitchen, held._id, "kitchen", ["accepted", "preparing", "ready"]);
  await walk(p.bar, held._id, "bar", ["accepted", "preparing", "ready"]);
  await settle();
  assert.equal(eventsOf(p.bar, held).includes("session.closed"), false);
  // Both at the same moment.
  await Promise.all([walk(p.kitchen, held._id, "kitchen", ["served"]), walk(p.bar, held._id, "bar", ["served"])]);
  assert.deepEqual(await p.bar.event("session.closed"), { sessionId: held.sessionId, tableId: null });
  await settle();
  assert.deepEqual(eventsOf(p.bar, held).slice(-2), ["order.statusChanged", "session.closed"]);
  const board = await p.board();
  assert.deepEqual(board.sessions, []);
  assert.deepEqual(board.orders, []);
  assert.equal(board.recentlyClosed[0]._id, held.sessionId);
  assert.equal(board.recentlyClosed[0].pickupNumber, 1);
});

test("a table stays open when everything on it is paid and served", async () => {
  const p = await place();
  const seated = await p.enter({ pickup: undefined, tableId: String(p.table._id) });
  await p.pay(seated.data.order.sessionId);
  await walk(p.bar, seated.data.order._id);
  assert.deepEqual((await p.board()).sessions.map(({ _id }) => _id), [seated.data.order.sessionId]);
});

test("any staff member edits an unpaid Pickup, its items and its name, and the new total is paid", async () => {
  const p = await place();
  const held = await p.pickup("Ada");
  const edit = (payload) => p.kitchen.ask("order.update", { orderId: held._id, ...payload });
  const beers = [{ productId: String(p.beer._id), quantity: 3 }];
  const edited = await edit({ items: beers });
  assert.equal(edited.ok, true, JSON.stringify(edited));
  assert.equal(edited.data.order.totalCents, 1350);
  const updated = await p.bar.event("pickup.updated");
  assert.equal(updated.session.guestName, "Ada");
  assert.deepEqual(updated.session.heldOrder, edited.data.order);

  await edit({ items: beers, pickup: { guestName: "Grace" } });
  assert.equal((await p.board()).sessions[0].guestName, "Grace");
  await edit({ items: beers, pickup: { guestName: "" } });
  assert.equal((await p.board()).sessions[0].guestName, null);
  assert.deepEqual(await p.sales(), NO_SALES);
  assert.equal(eventsOf(p.bar, held).some((name) => name.startsWith("order.")), false);

  const stale = await p.pay(held.sessionId);
  assert.equal(stale.body.code, "BILL_CHANGED");
  assert.equal((await p.pay(held.sessionId, { expectedTotalCents: 1350 })).status, 201);
  const { order } = await p.kitchen.event("order.created");
  assert.deepEqual(order.tickets.map(({ station }) => station), ["bar"]);
  assert.equal((await p.sales()).itemsSold, 3);

  const seated = await p.enter({ pickup: undefined, tableId: String(p.table._id) });
  failsWith(await p.bar.ask("order.update", { orderId: seated.data.order._id, items: beers, pickup: { guestName: "Ada" } }), "VALIDATION");
});

// Nobody can find a discarded Pickup, or do anything more with it.
const assertDiscarded = async (p, held) => {
  const board = await p.board();
  assert.deepEqual([board.sessions, board.orders, board.recentlyClosed], [[], [], []]);
  assert.deepEqual(await p.sales(), NO_SALES);
  assert.equal((await p.api("get", `/orders/${held._id}`)).status, 404);
  assert.equal((await createTseSweep().runOnce()).attempted, 0);
  assert.deepEqual(asked, []);
  assert.equal((await p.pay(held.sessionId)).body.code, "SESSION_CLOSED");
};

test("any staff member discards an unpaid Pickup without a reason, and it leaves no trace", async () => {
  const p = await place();
  const held = await p.pickup();
  const gone = await p.kitchen.ask("order.cancel", { orderId: held._id });
  assert.equal(gone.ok, true, JSON.stringify(gone));
  assert.equal(gone.data.order.status, "cancelled");
  await p.bar.event("session.closed");
  await settle();
  assert.deepEqual(eventsOf(p.bar, held), ["session.opened", "session.closed"]);
  await assertDiscarded(p, held);
  failsWith(await p.kitchen.ask("order.cancel", { orderId: held._id }), "INVALID_TRANSITION");
  failsWith(
    await p.kitchen.ask("order.update", { orderId: held._id, items: [{ productId: String(p.beer._id), quantity: 1 }] }),
    "INVALID_TRANSITION"
  );
});

test("closing an unpaid Pickup needs a reason, and discards it", async () => {
  const p = await place();
  const held = await p.pickup();
  const close = (body) => p.api("post", `/sessions/${held.sessionId}/close`, body);
  assert.equal((await close({})).body.code, "BILL_UNPAID");
  assert.equal((await close({ unpaidReason: "left" })).status, 200);
  await assertDiscarded(p, held);
});

// A payment has more to read before it writes. Letting it start a little earlier
// each round makes the two overlap in different places, so that both get to win.
const headStart = (round) => new Promise((resolve) => setTimeout(resolve, round * 2));

test("a payment and a discard at the same moment never both succeed", async () => {
  const p = await place();
  let paidCount = 0;
  for (let round = 0; round < 12; round += 1) {
    const screen = await p.screen();
    const held = await p.pickup(undefined, screen);
    const [paid, gone] = await Promise.all([
      p.pay(held.sessionId),
      headStart(round).then(() => screen.ask("order.cancel", { orderId: held._id })),
    ]);
    assert.notEqual(paid.status === 201, gone.ok, JSON.stringify([paid.body, gone]));
    const shown = (await p.board()).sessions.some((session) => session._id === held.sessionId);
    assert.equal(shown, paid.status === 201);
    if (paid.status === 201) {
      paidCount += 1;
      assert.equal(gone.error.code, "BILL_PAID");
    } else {
      assert.equal(paid.body.code, "SESSION_CLOSED");
    }
    assert.equal((await p.sales()).itemsSold, paidCount * 2);
  }
  assert.equal(asked.length, paidCount * 2);
});

test("a payment and an edit at the same moment: what is paid is what the kitchen gets", async () => {
  const p = await place();
  for (let round = 0; round < 12; round += 1) {
    const screen = await p.screen();
    const held = await p.pickup(undefined, screen);
    const [paid, edited] = await Promise.all([
      p.pay(held.sessionId),
      headStart(round).then(() => screen.ask("order.update", { orderId: held._id, items: [{ productId: String(p.beer._id), quantity: 1 }] })),
    ]);
    assert.notEqual(paid.status === 201, edited.ok, JSON.stringify([paid.body, edited]));
    if (paid.status === 201) {
      assert.equal(edited.error.code, "BILL_PAID");
      const { order } = await p.kitchen.event("order.created", (data) => data.order._id === held._id);
      assert.equal(order.totalCents, 1450);
    } else {
      assert.deepEqual([paid.body.code, paid.body.details], ["BILL_CHANGED", { totalCents: 450 }]);
    }
  }
});

test("a paid Pickup is not closed by hand before it is handed over", async () => {
  const p = await place();
  const held = await p.pickup();
  assert.equal((await p.pay(held.sessionId)).status, 201);
  const close = (sessionId, body = {}) => p.api("post", `/sessions/${sessionId}/close`, body);
  const refused = async () => {
    for (const body of [{}, { unpaidReason: "left" }]) {
      const res = await close(held.sessionId, body);
      assert.deepEqual([res.status, res.body.code], [409, "PICKUP_IN_PROGRESS"]);
    }
    assert.deepEqual((await p.board()).sessions.map(({ _id }) => _id), [held.sessionId]);
  };
  await refused();
  await walk(p.bar, held._id, "bar");
  await refused();
  await walk(p.kitchen, held._id, "kitchen");
  await p.bar.event("session.closed");
  // Closed already: closing again is the no-op it was.
  assert.equal((await close(held.sessionId)).status, 200);
});

test("recently closed tables and Pickups do not push each other off the board", async () => {
  const p = await place();
  let minutes = 0;
  const closed = (count, fields) =>
    TableSession.insertMany(
      Array.from({ length: count }, (_, index) => ({
        restaurantId: p.restaurantId,
        code: randomUUID(),
        status: "closed",
        closedAt: new Date(Date.now() - (minutes += 1) * 60_000),
        ...fields(index),
      }))
    );
  const table = () => ({ tableId: p.table._id });
  const pickup = (index) => ({ kind: "pickup", pickup: { channel: "counter", number: index + 1 } });
  await closed(60, pickup);
  await closed(60, table);
  await closed(5, () => ({ kind: "pickup", pickup: { channel: "counter" } })); // discarded
  const { recentlyClosed } = await p.board();
  assert.deepEqual(
    recentlyClosed.map(({ kind, pickupNumber }) => [kind, pickupNumber]),
    [...Array.from({ length: 50 }, (_, index) => ["pickup", index + 1]), ...Array(50).fill(["table", null])]
  );
  const times = recentlyClosed.map(({ closedAt }) => closedAt);
  assert.deepEqual(times, [...times].sort().reverse());
});

test("a counter order that costs nothing is refused, entered or edited; a table's is not", async () => {
  const p = await place();
  const water = await MenuItem.create({ restaurantId: p.restaurantId, title: "Tap water", priceCents: 0, categoryId: p.beer.categoryId, inStock: true });
  const free = [{ productId: String(water._id), quantity: 2 }];
  const clientOrderId = randomUUID();
  const refused = await p.enter({ clientOrderId, items: free });
  failsWith(refused, "BILL_EMPTY");
  assert.match(refused.error.message, /costs nothing/);
  assert.deepEqual((await p.board()).sessions, []);
  assert.equal(p.bar.messages.some(({ event }) => event === "session.opened"), false);
  // The same try with something to pay for.
  const held = await p.enter({ clientOrderId, items: [...free, { productId: String(p.beer._id), quantity: 1 }] });
  assert.equal(held.ok, true, JSON.stringify(held));

  failsWith(await p.bar.ask("order.update", { orderId: held.data.order._id, items: free, pickup: { guestName: "Ada" } }), "BILL_EMPTY");
  const [session] = (await p.board()).sessions;
  assert.deepEqual([session.guestName, session.heldOrder], [null, held.data.order]);

  const seated = await p.enter({ items: free, pickup: undefined, tableId: String(p.table._id) });
  assert.equal(seated.ok, true, JSON.stringify(seated));
  assert.equal(seated.data.order.totalCents, 0);
});
