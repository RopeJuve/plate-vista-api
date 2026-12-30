process.env.JWT_SECRET = "test-secret-pickup-refund";
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");

import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import { WebSocket } from "ws";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";
import { generateTableToken, generateToken } from "../../src/shared/auth.js";
import TableSession from "../../src/modules/ordering/session.model.js";
import { createTseSweep } from "../../src/jobs/tseSweep.js";
import Payment from "../../src/modules/payments/payment.model.js";
import Refund from "../../src/modules/payments/refund.model.js";
import { signing } from "../../src/modules/payments/signing.js";
import Order from "../../src/modules/ordering/order.model.js";
import MenuItem from "../../src/modules/menu/menuItem.model.js";
import Table from "../../src/modules/tables/table.model.js";
import Employee from "../../src/modules/staff/employee.model.js";
import Restaurant from "../../src/modules/restaurants/restaurant.model.js";
import Category from "../../src/modules/categories/category.model.js";
import { createFiskalyClient } from "../../src/modules/tse/fiskaly.client.js";
import { sign } from "../../src/modules/tse/signing.service.js";
import { setFiskalyClient, setupTse } from "../../src/modules/tse/tse.service.js";
import { createFakeFiskaly } from "../support/fakeFiskaly.js";

// An owner or admin refunds a paid Pickup in full (#161, ADR-0012). Everything
// goes over HTTP and the WebSocket; what the TSE recorded is read at the fake.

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
  const food = await Category.create({ restaurantId, name: "food", station: "kitchen", vatRate: "REDUCED_1", position: 1 });
  const drinks = await Category.create({ restaurantId, name: "drinks", station: "bar", vatRate: "NORMAL", position: 2 });
  const pizza = await MenuItem.create({ restaurantId, title: "Pizza", priceCents: 1000, categoryId: food._id, inStock: true });
  const beer = await MenuItem.create({ restaurantId, title: "Beer", priceCents: 450, categoryId: drinks._id, inStock: true });
  const tokens = {};
  for (const position of ["owner", "admin", "bar", "kitchen"]) tokens[position] = generateToken(await hire(position));
  const bar = await connect(tokens.bar);
  const kitchen = await connect(tokens.kitchen);
  const as = (token) => (method, path, body) =>
    request(app)[method](`/api/v1${path}`).set("Authorization", `Bearer ${token}`).send(body);
  const api = as(tokens.owner);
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
  // A paid Pickup with a pizza and a beer (14.50 €): its order, and its Payment.
  const paidPickup = async (body, payload) => {
    const ack = await enter(payload);
    assert.equal(ack.ok, true, JSON.stringify(ack));
    const paid = await pay(ack.data.order.sessionId, body);
    assert.equal(paid.status, 201, JSON.stringify(paid.body));
    return { order: ack.data.order, sessionId: ack.data.order.sessionId, payment: paid.body };
  };
  // 3 pizzas and 2 beers (39.00 €), so that some can be refunded and others not.
  const line = { pizza: String(pizza._id), beer: String(beer._id) };
  const bigPickup = (body) =>
    paidPickup(
      { expectedTotalCents: 3900, ...body },
      { items: [{ productId: line.pizza, quantity: 3 }, { productId: line.beer, quantity: 2 }] }
    );
  const some = (quantities) => Object.entries(quantities).map(([name, quantity]) => ({ productId: line[name], quantity }));
  const refund = (sessionId, body = {}, token = tokens.owner) =>
    as(token)("post", `/sessions/${sessionId}/refunds`, { reason: "Oven broke", clientRefundId: randomUUID(), ...body });
  const move = async (order, station, statuses) => {
    const screen = await connect(tokens.bar);
    for (const status of statuses) {
      const moved = await screen.ask("order.status", { orderId: order._id, status, station });
      assert.equal(moved.ok, true, JSON.stringify(moved));
    }
  };
  return {
    restaurantId,
    table,
    tokens,
    bar,
    kitchen,
    // Another bar screen: one socket takes 10 messages in 10 seconds.
    screen: () => connect(tokens.bar),
    as,
    api,
    enter,
    pay,
    paidPickup,
    bigPickup,
    some,
    refund,
    move,
    board: async () => (await api("get", "/staff/board")).body,
    bill: async (sessionId) => (await api("get", `/sessions/${sessionId}/bill`)).body,
    failed: async () => (await api("get", "/tse/failed")).body.items,
    // What this restaurant sold, as every statistic tells it.
    sales: async () => {
      const [total, summary, byItem, byDate, byCategory, byMethod] = await Promise.all(
        ["sales", "summary", "sales/menu-items", "orders/by-date", "sales/categories", "sales/payment-methods"].map(
          async (path) => (await api("get", `/statistics/${path}`)).body
        )
      );
      const items = await MenuItem.find({ restaurantId }).lean();
      return {
        total: total.totalCents,
        summary: [summary.ordersCount, summary.totalCents, summary.itemsSold],
        byItem: byItem.length,
        byDate: byDate.length,
        byCategory: byCategory.length,
        byMethod: byMethod.flatMap(({ methods }) => methods),
        itemsSold: items.reduce((sum, item) => sum + item.numSold, 0),
      };
    },
  };
};

// The token of a guest bound to this Pickup.
const guestOf = ({ restaurantId }, { sessionId }) => generateTableToken({ restaurantId, tableId: "", sessionId });

const STARTED = ["accepted", "preparing"];
const HANDED_OVER = ["accepted", "preparing", "ready", "served"];
const NO_SALES = { total: 0, summary: [0, 0, 0], byItem: 0, byDate: 0, byCategory: 0, byMethod: [], itemsSold: 0 };

// Longer than any event takes to arrive.
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));
const eventsOf = (screen, { order, sessionId }) =>
  screen.messages
    .filter((message) => message.type === "event")
    .filter(({ data }) =>
      [data.sessionId, data.session?._id, data.order?.sessionId, data.refund?.sessionId].includes(sessionId) || data.orderId === order._id
    )
    .map((message) => message.event);

const sweep = () => createTseSweep().runOnce();
// What the TSE recorded, oldest first: each finished transaction's receipt or
// order lines.
const recorded = () =>
  fiskaly.allTss().flatMap((tss) =>
    [...tss.transactions.values()]
      .filter((tx) => tx.state === "FINISHED")
      .map(({ schema }) => schema.standard_v1.receipt ?? schema.standard_v1.order.line_items)
  );
const lines = (quantity) => [
  { quantity, text: "Pizza", price_per_unit: "10.00" },
  { quantity, text: "Beer", price_per_unit: "4.50" },
];
const kassenbeleg = (sign, type = "CASH") => ({
  receipt_type: "RECEIPT",
  amounts_per_vat_rate: [
    { vat_rate: "NORMAL", amount: `${sign}4.50` },
    { vat_rate: "REDUCED_1", amount: `${sign}10.00` },
  ],
  amounts_per_payment_type: [{ payment_type: type, amount: `${sign}14.50` }],
});
const sortedRecord = () => recorded().map((entry) => JSON.stringify(entry)).sort();
const sorted = (entries) => entries.map((entry) => JSON.stringify(entry)).sort();

test.before(async () => {
  replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  ({ default: request } = await import("supertest"));
  ({ default: app } = await import("../../src/app.js"));
  await Promise.all([Payment.init(), Refund.init(), TableSession.init(), Order.init()]);
  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  port = server.address().port;
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  sockets = attachWebSocket(server);
}, { timeout: 180000 });

let asked;
test.beforeEach(async () => {
  // The sweep looks across restaurants: leave it only this test's.
  for (const model of [Order, Payment, Refund]) await model.deleteMany({}).setOptions({ skipTenant: true });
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

for (const method of ["CASH", "CARD_TERMINAL"]) {
  test(`the owner refunds a Pickup paid by ${method}: the tickets are cancelled live and it closes`, async () => {
    const p = await place();
    const pickup = await p.paidPickup({ method });
    // Also a ticket that is being made, which nobody can cancel otherwise.
    await p.move(pickup.order, "kitchen", STARTED);
    const res = await p.refund(pickup.sessionId, { reason: " Oven broke " });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { id, createdAt, refundedAt, receiptToken, refundedBy, lines: refunded, ...rest } = res.body;
    assert.deepEqual(rest, {
      sessionId: pickup.sessionId,
      paymentId: pickup.payment.id,
      status: "done",
      method,
      amountCents: 1450,
      reason: "Oven broke",
      // Its payment is not signed yet.
      signature: { status: "PENDING", waitsFor: "PAYMENT" },
      pendingReason: null,
      failure: null,
    });
    assert.ok(id && createdAt && refundedAt && refundedBy);
    assert.match(receiptToken, /^[0-9a-f]{32}$/);
    assert.notEqual(receiptToken, pickup.payment.receiptToken);
    assert.deepEqual(
      refunded.map(({ title, quantity, unitPriceCents, lineTotalCents, vatRate }) => [title, quantity, unitPriceCents, lineTotalCents, vatRate]),
      [["Pizza", 1, 1000, 1000, "REDUCED_1"], ["Beer", 1, 450, 450, "NORMAL"]]
    );

    for (const screen of [p.bar, p.kitchen]) {
      await screen.event("session.closed");
      assert.deepEqual(eventsOf(screen, pickup).slice(-4), ["order.updated", "bill.refunded", "refund.updated", "session.closed"]);
      const { order } = await screen.event("order.updated");
      assert.equal(order.status, "cancelled");
      assert.deepEqual(order.tickets, [
        { station: "kitchen", status: "cancelled", cancelReason: "Refunded" },
        { station: "bar", status: "cancelled", cancelReason: "Refunded" },
      ]);
      assert.deepEqual(order.items.map((item) => [item.quantity, item.refundedQuantity]), [[1, 1], [1, 1]]);
      assert.deepEqual(await screen.event("bill.refunded"), {
        sessionId: pickup.sessionId, refundId: id, amountCents: 1450, refundedCents: 1450, receiptToken,
      });
      assert.deepEqual((await screen.event("refund.updated")).refund, res.body);
    }
    const board = await p.board();
    assert.deepEqual([board.sessions, board.orders], [[], []]);
    assert.equal(board.recentlyClosed[0]._id, pickup.sessionId);
    assert.equal(board.recentlyClosed[0].refundedCents, 1450);
    const bill = await p.bill(pickup.sessionId);
    assert.deepEqual(bill.refunds, [res.body]);
    assert.equal(bill.payment.amountCents, 1450);
  });
}

test("only the owner and admins refund", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  const scan = await request(app).post(`/api/v1/auth/table/${p.table.qrCode}`).send({});
  const guestToken = guestOf(p, pickup);
  for (const token of [p.tokens.bar, p.tokens.kitchen, scan.body.token, guestToken]) {
    assert.equal((await p.refund(pickup.sessionId, {}, token)).status, 403);
  }
  assert.deepEqual((await p.bill(pickup.sessionId)).refunds, []);
  // Another restaurant's owner does not find it.
  assert.equal((await p.refund(pickup.sessionId, {}, (await place()).tokens.owner)).status, 404);
  assert.equal((await p.refund(pickup.sessionId, {}, p.tokens.admin)).status, 201);
});

test("a refund needs a reason and an id of its own", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  for (const [body, field] of [
    [{ reason: undefined }, "reason"],
    [{ reason: "  " }, "reason"],
    [{ reason: "x".repeat(501) }, "reason"],
    [{ clientRefundId: undefined }, "clientRefundId"],
    [{ clientRefundId: "x".repeat(101) }, "clientRefundId"],
  ]) {
    const res = await p.refund(pickup.sessionId, body);
    assert.equal(res.status, 400);
    assert.equal(res.body.code, "VALIDATION");
    assert.ok(res.body.details.fields[field], JSON.stringify(res.body));
  }
  const clientRefundId = randomUUID();
  assert.equal((await p.refund(pickup.sessionId, { clientRefundId })).status, 201);
  const other = await p.paidPickup();
  assert.equal((await p.refund(other.sessionId, { clientRefundId })).body.code, "VALIDATION");
});

test("a table's bill, an unpaid Pickup and a payment Stripe took are not refunded", async () => {
  const p = await place();
  const seated = await p.enter({ pickup: undefined, tableId: String(p.table._id) });
  const tableSession = seated.data.order.sessionId;
  const refused = async (sessionId, code, details) => {
    const res = await p.refund(sessionId);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.deepEqual([res.body.code, res.body.details], [code, details]);
  };
  await refused(tableSession, "REFUND_UNAVAILABLE", { reason: "TABLE_BILL" });
  assert.equal((await p.pay(tableSession)).status, 201);
  await refused(tableSession, "REFUND_UNAVAILABLE", { reason: "TABLE_BILL" });
  assert.equal((await p.bill(tableSession)).totalCents, 1450);

  const held = (await p.enter()).data.order;
  await refused(held.sessionId, "BILL_UNPAID", undefined);
  assert.equal((await p.board()).sessions.find(({ _id }) => _id === held.sessionId).heldOrder._id, held._id);

  const byReader = await p.paidPickup();
  await Payment.updateOne({ _id: byReader.payment.id, restaurantId: p.restaurantId }, { $set: { method: "CARD_READER" } });
  await refused(byReader.sessionId, "REFUND_UNAVAILABLE", { reason: "PAYMENT_METHOD" });
});

test("a repeated request, also at the same moment, results in one refund", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  const body = { clientRefundId: randomUUID() };
  const answers = await Promise.all(Array.from({ length: 4 }, () => p.refund(pickup.sessionId, body)));
  answers.push(await p.refund(pickup.sessionId, body));
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 200, 200, 200, 201], JSON.stringify(answers.map((res) => res.body)));
  assert.equal(new Set(answers.map((res) => res.body.id)).size, 1);
  await settle();
  assert.equal(eventsOf(p.bar, pickup).filter((name) => name === "bill.refunded").length, 1);
  assert.equal((await p.bill(pickup.sessionId)).refunds.length, 1);
  assert.deepEqual(await p.sales(), NO_SALES);
});

test("two refunds at the same moment give the money back once", async () => {
  const p = await place();
  for (let round = 0; round < 6; round += 1) {
    const screen = await p.screen();
    const held = (await p.enter({}, screen)).data.order;
    await p.pay(held.sessionId);
    const answers = await Promise.all([p.refund(held.sessionId), p.refund(held.sessionId, {}, p.tokens.admin)]);
    assert.deepEqual(answers.map((res) => res.status).sort(), [201, 409]);
    assert.equal(answers.find((res) => res.status === 409).body.code, "NOTHING_TO_REFUND");
    assert.equal((await p.bill(held.sessionId)).refunds.length, 1);
  }
  assert.deepEqual(await p.sales(), NO_SALES);
});

test("a refund at the same moment as a hand-over: both see what the other did", async () => {
  const p = await place();
  for (let round = 0; round < 6; round += 1) {
    const screen = await p.screen();
    const held = (await p.enter({}, screen)).data.order;
    await p.pay(held.sessionId);
    await p.move(held, "kitchen", ["accepted", "preparing", "ready"]);
    const [res, moved] = await Promise.all([
      p.refund(held.sessionId),
      new Promise((resolve) => setTimeout(resolve, round * 3)).then(() =>
        screen.ask("order.status", { orderId: held._id, status: "served", station: "kitchen" })
      ),
    ]);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const { order } = await p.bar.event("order.updated", (data) => data.order._id === held._id);
    assert.equal(order.tickets[0].status, moved.ok ? "served" : "cancelled");
    assert.equal((await p.board()).recentlyClosed.some(({ _id }) => _id === held.sessionId), true);
  }
  assert.deepEqual(await p.sales(), NO_SALES);
});

test("the TSE gets the negative receipt and the order's correction, once", async () => {
  const p = await place();
  const pickup = await p.paidPickup({ method: "CARD_TERMINAL" });
  assert.equal((await sweep()).attempted, 2);
  asked.length = 0;
  const { body: refund } = await p.refund(pickup.sessionId);
  assert.deepEqual(asked, [{ kind: "ORDER", id: pickup.order._id }, { kind: "REFUND", id: refund.id }]);
  assert.equal((await sweep()).attempted, 2);
  assert.equal((await sweep()).attempted, 0);
  assert.deepEqual(sortedRecord(), sorted([
    lines("1"), kassenbeleg("", "NON_CASH"), lines("-1"), kassenbeleg("-", "NON_CASH"),
  ]));
  const [signed] = (await p.bill(pickup.sessionId)).refunds;
  assert.deepEqual(signed, { ...refund, signature: { status: "SIGNED" } });
  assert.deepEqual((await p.bar.event("refund.updated", ({ refund: shown }) => shown.signature.status === "SIGNED")).refund, signed);
  assert.deepEqual(await p.failed(), []);
});

test("a Pickup refunded before anything was signed is signed as it was paid, then corrected", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await p.refund(pickup.sessionId);
  await sweep();
  assert.equal((await sweep()).attempted, 0);
  assert.deepEqual(sortedRecord(), sorted([lines("1"), kassenbeleg(""), lines("-1"), kassenbeleg("-")]));
});

test("a refund that lands while the order is being signed is corrected by the same signer", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  let refunded;
  fiskaly.afterNext(({ op, body }) => op === "finishTx" && Boolean(body.schema.standard_v1.order), async () => {
    refunded = await p.refund(pickup.sessionId);
  });
  await sweep();
  assert.equal(refunded.status, 201, JSON.stringify(refunded.body));
  await sweep();
  assert.deepEqual(sortedRecord(), sorted([lines("1"), kassenbeleg(""), lines("-1"), kassenbeleg("-")]));
});

test("refund signatures that fail are listed and can be retried; the refund stands", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await sweep();
  const { body: refund } = await p.refund(pickup.sessionId);
  fiskaly.failNext("startTx", { status: 500, code: "E_DOWN", message: "down" });
  fiskaly.failNext("startTx", { status: 500, code: "E_DOWN", message: "down" });
  await sweep();
  const failed = await p.failed();
  assert.deepEqual(
    failed.map(({ kind, id, tableNumber, amountCents, error, retryCount }) => [kind, id, tableNumber, amountCents, error, retryCount]).sort(),
    [
      ["ORDER", pickup.order._id, null, -1450, "fiskaly 500 E_DOWN: down", 1],
      ["REFUND", refund.id, null, -1450, "fiskaly 500 E_DOWN: down", 1],
    ]
  );
  assert.equal(failed.find(({ kind }) => kind === "REFUND").at, refund.refundedAt);
  assert.deepEqual(failed.map(({ billKind, pickupNumber }) => [billKind, pickupNumber]), [["pickup", 1], ["pickup", 1]]);
  assert.equal((await p.api("get", "/tse")).body.failedSignatures, 2);
  await p.bar.event("refund.updated", (data) => data.refund.signature.status === "FAILED");
  const [shown] = (await p.bill(pickup.sessionId)).refunds;
  assert.deepEqual([shown.status, shown.signature.status], ["done", "FAILED"]);

  for (const { kind, id } of failed) {
    const retried = await p.api("post", `/tse/failed/${kind}/${id}/retry`);
    assert.deepEqual([retried.status, retried.body], [200, { status: "SIGNED" }]);
    assert.equal((await p.api("post", `/tse/failed/${kind}/${id}/retry`)).status, 404);
  }
  assert.deepEqual(await p.failed(), []);
  assert.deepEqual(sortedRecord(), sorted([lines("1"), kassenbeleg(""), lines("-1"), kassenbeleg("-")]));
});

const signatureOf = async (p, { sessionId }) => (await p.bill(sessionId)).refunds[0].signature;
const WAITING = { status: "PENDING", waitsFor: "PAYMENT" };

// A refund whose payment the TSE could not sign; the order's own signature is
// out of the way.
const refundOfUnsignedPayment = async (p) => {
  const pickup = await p.paidPickup();
  fiskaly.failNext("startTx", { status: 500, code: "E_DOWN", message: "down" });
  await sweep();
  const [{ kind, id }] = await p.failed();
  assert.deepEqual([kind, id], ["PAYMENT", pickup.payment.id]);
  const { body: refund } = await p.refund(pickup.sessionId);
  await sign({ kind: "ORDER", id: pickup.order._id });
  return { ...pickup, refund };
};

test("a refund is not signed before its payment, says why, and follows as soon as a retry signs the payment", async () => {
  const p = await place();
  const pickup = await refundOfUnsignedPayment(p);
  assert.deepEqual(pickup.refund.signature, WAITING);
  // However often it is asked for, it is neither tried nor counted as failed.
  for (let turn = 0; turn < 3; turn += 1) await sign({ kind: "REFUND", id: pickup.refund.id });
  assert.equal((await sweep()).attempted, 0);
  assert.deepEqual(sortedRecord(), sorted([lines("1"), lines("-1")]));
  assert.deepEqual(await signatureOf(p, pickup), WAITING);
  assert.deepEqual((await p.failed()).map(({ kind }) => kind), ["PAYMENT"]);
  assert.equal((await p.api("post", `/tse/failed/REFUND/${pickup.refund.id}/retry`)).status, 404);

  const retried = await p.api("post", `/tse/failed/PAYMENT/${pickup.payment.id}/retry`);
  assert.deepEqual([retried.status, retried.body], [200, { status: "SIGNED" }]);
  assert.deepEqual(recorded().slice(-2), [kassenbeleg(""), kassenbeleg("-")]);
  assert.deepEqual(await signatureOf(p, pickup), { status: "SIGNED" });
  await p.bar.event("refund.updated", ({ refund }) => refund.signature.status === "SIGNED");
  assert.deepEqual(await p.failed(), []);
  assert.equal((await sweep()).attempted, 0);
});

test("a refund whose payment was signed while nobody looked is signed by the sweep", async () => {
  const p = await place();
  const pickup = await refundOfUnsignedPayment(p);
  // The signer stopped right after it signed the payment.
  await Payment.updateOne({ _id: pickup.payment.id, restaurantId: p.restaurantId }, { $set: { "tse.status": "SIGNED" } });
  assert.equal((await sweep()).attempted, 1);
  assert.deepEqual(await signatureOf(p, pickup), { status: "SIGNED" });
});

test("when the TSE fails right after the payment, the refund is retried on its own", async () => {
  const p = await place();
  const pickup = await refundOfUnsignedPayment(p);
  fiskaly.afterNext(({ op }) => op === "finishTx", async () =>
    fiskaly.failNext("startTx", { status: 500, code: "E_DOWN", message: "down" }));
  const retried = await p.api("post", `/tse/failed/PAYMENT/${pickup.payment.id}/retry`);
  assert.deepEqual(retried.body, { status: "SIGNED" });
  assert.deepEqual(await signatureOf(p, pickup), { status: "FAILED" });
  assert.deepEqual((await p.failed()).map(({ kind }) => kind), ["REFUND"]);
  assert.equal((await p.api("post", `/tse/failed/REFUND/${pickup.refund.id}/retry`)).body.status, "SIGNED");
});

test("a refund of a payment from before the TSE waits for nothing", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await sign({ kind: "ORDER", id: pickup.order._id });
  await Payment.collection.updateOne({ sessionId: new mongoose.Types.ObjectId(pickup.sessionId) }, { $unset: { tse: 1 } });
  const { body: refund } = await p.refund(pickup.sessionId);
  assert.deepEqual(refund.signature, { status: "PENDING" });
  await sweep();
  assert.deepEqual(await signatureOf(p, pickup), { status: "SIGNED" });
  assert.deepEqual(recorded().filter(({ receipt_type }) => receipt_type), [kassenbeleg("-")]);
});

test("waiting refunds never keep the sweep from what it can sign", async () => {
  const p = await place();
  const waiting = [await refundOfUnsignedPayment(p), await refundOfUnsignedPayment(p)];
  const other = await p.paidPickup();
  await sign({ kind: "PAYMENT", id: other.payment.id });
  assert.equal((await createTseSweep({ batchSize: 1 }).runOnce()).attempted, 1);
  assert.equal(recorded().length, 6);
  for (const pickup of waiting) assert.deepEqual(await signatureOf(p, pickup), WAITING);
});

test("two signers at the same moment sign a refund once", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await sweep();
  await p.refund(pickup.sessionId);
  await Promise.all([sweep(), sweep(), sweep()]);
  assert.equal(recorded().length, 4);
});

const receipt = (path, token) => request(app).get(`/api/v1/${path}/${token}`);

test("the original Receipt stays as it was; the refund has its own, with VAT per rate", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await sweep();
  const before = (await receipt("receipts", pickup.payment.receiptToken)).body;
  const { body: refund } = await p.refund(pickup.sessionId);

  const unsigned = await receipt("refund-receipts", refund.receiptToken);
  assert.equal(unsigned.status, 200, JSON.stringify(unsigned.body));
  assert.equal(unsigned.body.receiptNumber, null);
  assert.deepEqual(unsigned.body.signature, { status: "PENDING" });
  await sweep();
  assert.deepEqual((await receipt("receipts", pickup.payment.receiptToken)).body, before);

  const { signature, receiptNumber, ...rest } = (await receipt("refund-receipts", refund.receiptToken)).body;
  assert.deepEqual(rest, {
    restaurant: before.restaurant,
    originalReceiptNumber: before.receiptNumber,
    pickupNumber: 1,
    lines: [
      { title: "Pizza", quantity: 1, unitPriceCents: 1000, lineTotalCents: 1000, vatRate: "REDUCED_1" },
      { title: "Beer", quantity: 1, unitPriceCents: 450, lineTotalCents: 450, vatRate: "NORMAL" },
    ],
    totalsByVat: [
      { vatRate: "NORMAL", netCents: 378, vatCents: 72, grossCents: 450 },
      { vatRate: "REDUCED_1", netCents: 935, vatCents: 65, grossCents: 1000 },
    ],
    totalCents: 1450,
    method: "CASH",
    paidAt: before.paidAt,
    refundedAt: refund.refundedAt,
  });
  assert.equal(signature.status, "SIGNED");
  assert.equal(signature.txNumber, receiptNumber);
  assert.ok(receiptNumber > before.receiptNumber && signature.value && signature.qrCodeData);

  // Neither token opens the other's receipt.
  assert.equal((await receipt("receipts", refund.receiptToken)).status, 404);
  assert.equal((await receipt("refund-receipts", pickup.payment.receiptToken)).status, 404);
  assert.equal((await receipt("refund-receipts", "not-a-token")).status, 404);
});

test("the Receipt is unchanged too when the payment was not signed yet", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  const before = (await receipt("receipts", pickup.payment.receiptToken)).body;
  await p.refund(pickup.sessionId);
  assert.deepEqual((await receipt("receipts", pickup.payment.receiptToken)).body, before);
  await sweep();
  assert.equal((await receipt("receipts", pickup.payment.receiptToken)).body.signature.status, "SIGNED");
});

test("every statistic takes the refund off, and leaves other sales alone", async () => {
  const p = await place();
  const kept = await p.paidPickup();
  const one = await p.sales();
  assert.deepEqual(one, {
    total: 1450, summary: [1, 1450, 2], byItem: 2, byDate: 1, byCategory: 2,
    byMethod: [{ method: "CASH", count: 1, totalCents: 1450 }], itemsSold: 2,
  });
  const cooking = await p.paidPickup({ method: "CARD_TERMINAL" });
  const handedOver = await p.paidPickup();
  await p.move(handedOver.order, "kitchen", HANDED_OVER);
  await p.move(handedOver.order, "bar", HANDED_OVER);
  assert.equal((await p.sales()).total, 4350);
  assert.equal((await p.refund(cooking.sessionId)).status, 201);
  assert.equal((await p.refund(handedOver.sessionId)).status, 201);
  assert.deepEqual(await p.sales(), one);
  assert.equal((await p.bill(kept.sessionId)).totalCents, 1450);
});

test("a Pickup that was handed over is refunded without touching its tickets or opening it again", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await p.move(pickup.order, "kitchen", HANDED_OVER);
  await p.move(pickup.order, "bar", HANDED_OVER);
  await p.bar.event("session.closed");
  await sweep();
  assert.equal((await p.refund(pickup.sessionId)).status, 201);
  await sweep();
  await settle();
  assert.deepEqual(eventsOf(p.bar, pickup).slice(-4), ["session.closed", "bill.refunded", "refund.updated", "refund.updated"]);
  const bill = await p.bill(pickup.sessionId);
  assert.deepEqual(bill.orders[0].tickets.map(({ status }) => status), ["served", "served"]);
  assert.deepEqual([bill.totalCents, bill.payment.amountCents, bill.session.refundedCents], [0, 1450, 1450]);
  assert.deepEqual(sortedRecord(), sorted([lines("1"), kassenbeleg(""), lines("-1"), kassenbeleg("-")]));
});

test("what was handed over stays so when only the rest is still being made", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  await p.move(pickup.order, "bar", HANDED_OVER);
  await p.refund(pickup.sessionId);
  const { order } = await p.kitchen.event("order.updated");
  assert.deepEqual(order.tickets.map(({ station, status }) => [station, status]), [["kitchen", "cancelled"], ["bar", "served"]]);
  assert.equal(order.totalCents, 0);
  await p.kitchen.event("session.closed");
  assert.deepEqual(await p.sales(), NO_SALES);
});

test("a guest of the Pickup sees the refund but never the reason", async () => {
  const p = await place();
  const pickup = await p.paidPickup();
  const token = guestOf(p, pickup);
  const guest = await connect(token);
  await settle();
  const { body: refund } = await p.refund(pickup.sessionId, { reason: "Guest was rude" });
  await guest.event("session.closed");
  assert.equal(JSON.stringify(guest.messages).includes("rude"), false);
  assert.deepEqual(eventsOf(guest, pickup), ["order.updated", "bill.refunded", "session.closed"]);
  const bill = await p.as(token)("get", `/sessions/${pickup.sessionId}/bill`);
  assert.equal(bill.status, 200, JSON.stringify(bill.body));
  const { reason, refundedBy, signature, pendingReason, failure, ...shown } = refund;
  assert.ok(reason && refundedBy && signature);
  assert.deepEqual(bill.body.refunds, [shown]);
});

// Single items (#163).

test("several partial refunds: tickets, sales, receipts and signatures are right after each, and the rest is handed over", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  await p.move(pickup.order, "kitchen", STARTED);
  await sweep();
  const paidReceipt = (await receipt("receipts", pickup.payment.receiptToken)).body;
  assert.equal(recorded().length, 2);
  const steps = [
    {
      lines: { pizza: 1 },
      amountCents: 1000,
      signed: "-10.00",
      refundedCents: 1000,
      tickets: ["preparing", "pending"],
      items: [[3, 1], [2, 0]],
      sales: { total: 2900, summary: [1, 2900, 4], byItem: 2, byDate: 1, byCategory: 2, itemsSold: 4 },
      vat: [{ vatRate: "REDUCED_1", netCents: 935, vatCents: 65, grossCents: 1000 }],
      correction: [{ quantity: "-1", text: "Pizza", price_per_unit: "10.00" }],
      signedVat: [{ vat_rate: "REDUCED_1", amount: "-10.00" }],
    },
    {
      lines: { pizza: 1, beer: 1 },
      amountCents: 1450,
      signed: "-14.50",
      refundedCents: 2450,
      tickets: ["preparing", "pending"],
      items: [[3, 2], [2, 1]],
      sales: { total: 1450, summary: [1, 1450, 2], byItem: 2, byDate: 1, byCategory: 2, itemsSold: 2 },
      vat: [
        { vatRate: "NORMAL", netCents: 378, vatCents: 72, grossCents: 450 },
        { vatRate: "REDUCED_1", netCents: 935, vatCents: 65, grossCents: 1000 },
      ],
      correction: [
        { quantity: "-1", text: "Pizza", price_per_unit: "10.00" },
        { quantity: "-1", text: "Beer", price_per_unit: "4.50" },
      ],
      signedVat: [{ vat_rate: "NORMAL", amount: "-4.50" }, { vat_rate: "REDUCED_1", amount: "-10.00" }],
    },
    {
      // The last pizza: nothing is left for the kitchen.
      lines: { pizza: 1 },
      amountCents: 1000,
      signed: "-10.00",
      refundedCents: 3450,
      tickets: ["cancelled", "pending"],
      items: [[3, 3], [2, 1]],
      sales: { total: 450, summary: [1, 450, 1], byItem: 1, byDate: 1, byCategory: 1, itemsSold: 1 },
      vat: [{ vatRate: "REDUCED_1", netCents: 935, vatCents: 65, grossCents: 1000 }],
      correction: [{ quantity: "-1", text: "Pizza", price_per_unit: "10.00" }],
      signedVat: [{ vat_rate: "REDUCED_1", amount: "-10.00" }],
    },
  ];
  for (const step of steps) {
    const res = await p.refund(pickup.sessionId, { lines: p.some(step.lines) });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.amountCents, step.amountCents);
    assert.deepEqual(
      res.body.lines.map(({ productId, quantity }) => ({ productId, quantity })),
      p.some(step.lines)
    );
    // The stations see it live.
    const isThis = ({ order }) => JSON.stringify(order.items.map((item) => [item.quantity, item.refundedQuantity])) === JSON.stringify(step.items);
    for (const screen of [p.bar, p.kitchen]) {
      const { order } = await screen.event("order.updated", isThis);
      assert.deepEqual(order.tickets.map(({ status }) => status), step.tickets);
      assert.equal(order.totalCents, 3900 - step.refundedCents);
      const told = await screen.event("bill.refunded", ({ refundId }) => refundId === res.body.id);
      assert.deepEqual([told.amountCents, told.refundedCents], [step.amountCents, step.refundedCents]);
    }
    const bill = await p.bill(pickup.sessionId);
    assert.deepEqual(
      [bill.session.status, bill.totalCents, bill.session.refundedCents, bill.payment.amountCents],
      ["open", 3900 - step.refundedCents, step.refundedCents, 3900]
    );
    assert.deepEqual(await p.sales(), {
      ...step.sales,
      byMethod: [{ method: "CASH", count: 1, totalCents: 3900 - step.refundedCents }],
    });

    const before = recorded().length;
    await sweep();
    const [first, second, ...more] = recorded().slice(before);
    const [correction, money] = Array.isArray(first) ? [first, second] : [second, first];
    assert.deepEqual(more, []);
    assert.deepEqual(correction, step.correction);
    assert.deepEqual(money, {
      receipt_type: "RECEIPT",
      amounts_per_vat_rate: step.signedVat,
      amounts_per_payment_type: [{ payment_type: "CASH", amount: step.signed }],
    });
    const own = (await receipt("refund-receipts", res.body.receiptToken)).body;
    assert.deepEqual([own.totalsByVat, own.totalCents, own.signature.status], [step.vat, step.amountCents, "SIGNED"]);
    assert.equal(own.originalReceiptNumber, paidReceipt.receiptNumber);
    assert.deepEqual((await receipt("receipts", pickup.payment.receiptToken)).body, paidReceipt);
  }
  assert.equal(p.bar.messages.some(({ event }) => event === "session.closed"), false);

  // One beer is left; handing it over closes the Pickup.
  await p.move(pickup.order, "bar", HANDED_OVER);
  await p.bar.event("session.closed");
  assert.deepEqual((await p.board()).sessions, []);
  // Afterwards the last item can still be refunded: the same as a full refund.
  const last = await p.refund(pickup.sessionId);
  assert.deepEqual([last.status, last.body.amountCents, last.body.lines.length], [201, 450, 1]);
  assert.deepEqual(await p.sales(), NO_SALES);
  await sweep();
  assert.equal(recorded().length, 10);
  assert.equal((await p.refund(pickup.sessionId)).body.code, "NOTHING_TO_REFUND");
  assert.deepEqual(await p.failed(), []);
});

test("a refund of single items is refused whole when an item, a quantity or what is left does not fit", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  const [pizza] = p.some({ pizza: 1 });
  const elsewhere = await place();
  for (const lines of [
    [],
    null,
    "all",
    [{ productId: pizza.productId }],
    [{ quantity: 1 }],
    [{ ...pizza, quantity: 0 }],
    [{ ...pizza, quantity: -1 }],
    [{ ...pizza, quantity: 0.5 }],
    [{ ...pizza, quantity: "1" }],
    [pizza, pizza],
    [pizza, ...elsewhere.some({ beer: 1 })],
  ]) {
    const res = await p.refund(pickup.sessionId, { lines });
    assert.deepEqual([res.status, res.body.code], [400, "VALIDATION"], JSON.stringify([lines, res.body]));
  }
  assert.equal((await p.refund(pickup.sessionId, { lines: p.some({ pizza: 2 }) })).status, 201);
  for (const [asked, left] of [
    [{ pizza: 2 }, { pizza: 1 }],
    [{ beer: 3, pizza: 1 }, { beer: 2 }],
    [{ pizza: 99, beer: 99 }, { pizza: 1, beer: 2 }],
  ]) {
    const res = await p.refund(pickup.sessionId, { lines: p.some(asked) });
    assert.deepEqual([res.status, res.body.code], [409, "NOTHING_TO_REFUND"]);
    assert.deepEqual(res.body.details, { lines: p.some(left).map(({ productId, quantity }) => ({ productId, quantityLeft: quantity })) });
  }
  const bill = await p.bill(pickup.sessionId);
  assert.deepEqual([bill.refunds.length, bill.totalCents, bill.session.refundedCents], [1, 1900, 2000]);
  // Without lines: all that is left.
  const rest = await p.refund(pickup.sessionId);
  assert.deepEqual(rest.body.lines.map(({ title, quantity }) => [title, quantity]), [["Pizza", 1], ["Beer", 2]]);
  assert.equal(rest.body.amountCents, 1900);
});

test("an amount in the request changes nothing: the server works it out from what was paid", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  await MenuItem.updateMany({ restaurantId: p.restaurantId }, { $set: { priceCents: 9900 } });
  const lines = p.some({ beer: 1 }).map((entry) => ({ ...entry, unitPriceCents: 5000, lineTotalCents: 5000 }));
  const res = await p.refund(pickup.sessionId, { lines, amountCents: 5000 });
  assert.deepEqual([res.status, res.body.amountCents, res.body.lines[0].unitPriceCents], [201, 450, 450]);
});

test("a repeated partial refund is a replay, also when it names other items", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  const clientRefundId = randomUUID();
  const ask = (quantities) => p.refund(pickup.sessionId, { clientRefundId, lines: p.some(quantities) });
  const answers = await Promise.all([ask({ pizza: 1 }), ask({ pizza: 1 }), ask({ pizza: 1 })]);
  assert.deepEqual(answers.map((res) => res.status).sort(), [200, 200, 201]);
  const other = await ask({ beer: 2 });
  assert.deepEqual([other.status, other.body.id, other.body.amountCents], [200, answers[0].body.id, 1000]);
  assert.equal((await p.bill(pickup.sessionId)).session.refundedCents, 1000);
});

test("refunding the last item one by one is the same as a full refund", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  for (const quantities of [{ beer: 2 }, { pizza: 2 }, { pizza: 1 }]) {
    assert.equal((await p.refund(pickup.sessionId, { lines: p.some(quantities) })).status, 201);
  }
  await p.bar.event("session.closed");
  const { order } = await p.bar.event("order.updated", (data) => data.order.status === "cancelled");
  assert.deepEqual(order.tickets.map(({ status, cancelReason }) => [status, cancelReason]), [["cancelled", "Refunded"], ["cancelled", "Refunded"]]);
  const bill = await p.bill(pickup.sessionId);
  assert.deepEqual([bill.session.status, bill.totalCents, bill.session.refundedCents], ["closed", 0, 3900]);
  assert.deepEqual(await p.sales(), NO_SALES);
});

test("refunding all that was still being made closes a Pickup whose rest was handed over", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  await p.move(pickup.order, "bar", HANDED_OVER);
  // A beer that was handed over: its ticket stays served and the kitchen goes on.
  await p.refund(pickup.sessionId, { lines: p.some({ beer: 1 }) });
  await p.refund(pickup.sessionId, { lines: p.some({ pizza: 2 }) });
  let bill = await p.bill(pickup.sessionId);
  assert.deepEqual([bill.session.status, bill.orders[0].tickets.map(({ status }) => status)], ["open", ["pending", "served"]]);
  await p.refund(pickup.sessionId, { lines: p.some({ pizza: 1 }) });
  await settle();
  assert.deepEqual(eventsOf(p.bar, pickup).slice(-4), ["order.updated", "bill.refunded", "refund.updated", "session.closed"]);
  bill = await p.bill(pickup.sessionId);
  assert.deepEqual([bill.session.status, bill.totalCents], ["closed", 450]);
  assert.deepEqual(bill.orders[0].tickets.map(({ status }) => status), ["cancelled", "served"]);
  assert.equal((await p.sales()).total, 450);
});

test("partial refunds before and during signing: the TSE has the order as paid, then only the refunded quantities", async () => {
  const p = await place();
  const pickup = await p.bigPickup();
  await p.refund(pickup.sessionId, { lines: p.some({ pizza: 1 }) });
  await p.refund(pickup.sessionId, { lines: p.some({ beer: 1 }) });
  let during;
  fiskaly.afterNext(({ op, body }) => op === "finishTx" && Boolean(body.schema.standard_v1.order), async () => {
    during = await p.refund(pickup.sessionId, { lines: p.some({ pizza: 1 }) });
  });
  await sweep();
  assert.equal(during.status, 201, JSON.stringify(during.body));
  await sweep();
  const orders = recorded().filter(Array.isArray);
  assert.deepEqual(orders[0], [
    { quantity: "3", text: "Pizza", price_per_unit: "10.00" },
    { quantity: "2", text: "Beer", price_per_unit: "4.50" },
  ]);
  const net = {};
  for (const { quantity, text } of orders.flat()) net[text] = (net[text] || 0) + Number(quantity);
  assert.deepEqual(net, { Pizza: 1, Beer: 1 });
  const money = recorded().filter((entry) => !Array.isArray(entry)).map((entry) => entry.amounts_per_payment_type[0].amount);
  assert.deepEqual(money.sort(), ["-10.00", "-10.00", "-4.50", "39.00"]);
});

test("free items are refunded with others, never alone", async () => {
  const p = await place();
  const sauce = await MenuItem.create({
    restaurantId: p.restaurantId, title: "Sauce", priceCents: 0, inStock: true,
    categoryId: (await Category.findOne({ restaurantId: p.restaurantId, name: "food" }).lean())._id,
  });
  const free = { productId: String(sauce._id), quantity: 1 };
  const enter = () => p.paidPickup({ expectedTotalCents: 1000 }, { items: [...p.some({ pizza: 1 }), free] });
  const pickup = await enter();
  assert.equal((await p.refund(pickup.sessionId, { lines: [free] })).body.code, "NOTHING_TO_REFUND");
  assert.equal((await p.refund(pickup.sessionId, { lines: p.some({ pizza: 1 }) })).status, 201);
  assert.equal((await p.refund(pickup.sessionId)).body.code, "NOTHING_TO_REFUND");
  // The sauce can still be handed over, which closes it.
  await p.move(pickup.order, "kitchen", HANDED_OVER);
  await p.bar.event("session.closed");
  const both = await p.refund((await enter()).sessionId);
  assert.deepEqual([both.status, both.body.amountCents, both.body.lines.length], [201, 1000, 2]);
});

// Numbers that look random but are the same on every run.
const dice = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

test("simultaneous partial and full refunds and hand-overs, by hand: never more than was ordered or paid", async () => {
  const p = await place();
  for (let seed = 1; seed <= 12; seed += 1) {
    const roll = dice(seed);
    const upTo = (max) => 1 + Math.floor(roll() * max);
    const screen = await p.screen();
    const ack = await p.enter({ items: p.some({ pizza: 3, beer: 2 }) }, screen);
    const { order } = ack.data;
    await p.pay(order.sessionId, { method: seed % 2 ? "CASH" : "CARD_TERMINAL", expectedTotalCents: 3900 });
    const given = { pizza: 0, beer: 0 };
    const names = Object.fromEntries(p.some({ pizza: 1, beer: 1 }).map(({ productId }, i) => [productId, ["pizza", "beer"][i]]));
    let amount = 0;
    for (let round = 0; round < 4; round += 1) {
      const wishes = Array.from({ length: 4 }, () => {
        const kind = roll();
        if (kind < 0.1) return undefined;
        if (kind < 0.5) return p.some({ pizza: upTo(3) });
        return p.some(kind < 0.75 ? { beer: upTo(2) } : { pizza: 1, beer: upTo(2) });
      });
      const [answers] = await Promise.all([
        Promise.all(wishes.map((lines) => p.refund(order.sessionId, lines ? { lines } : {}))),
        round === 1 ? screen.ask("order.status", { orderId: order._id, status: "accepted", station: "kitchen" }) : null,
        round === 2 ? screen.ask("order.status", { orderId: order._id, status: "accepted", station: "bar" }) : null,
        sweep(),
      ]);
      for (const [i, res] of answers.entries()) {
        if (res.status === 409) {
          assert.equal(res.body.code, "NOTHING_TO_REFUND");
          continue;
        }
        assert.equal(res.status, 201, JSON.stringify(res.body));
        if (wishes[i]) assert.deepEqual(res.body.lines.map(({ productId, quantity }) => ({ productId, quantity })), wishes[i]);
        amount += res.body.amountCents;
        for (const { productId, quantity } of res.body.lines) given[names[productId]] += quantity;
      }
      const why = `seed ${seed}, round ${round}: ${JSON.stringify(given)}`;
      assert.ok(given.pizza <= 3 && given.beer <= 2, why);
      assert.equal(amount, given.pizza * 1000 + given.beer * 450, why);
      const bill = await p.bill(order.sessionId);
      const isAllBack = amount === 3900;
      assert.deepEqual([bill.session.refundedCents, bill.totalCents, bill.session.status], [amount, 3900 - amount, isAllBack ? "closed" : "open"], why);
      // A cancelled order is not on the bill any more.
      if (isAllBack) {
        assert.deepEqual(bill.orders, [], why);
        continue;
      }
      const [{ items, tickets }] = bill.orders;
      assert.deepEqual(items.map(({ refundedQuantity }) => refundedQuantity), [given.pizza, given.beer], why);
      assert.deepEqual(tickets.map(({ status }) => status === "cancelled"), [given.pizza === 3, given.beer === 2], why);
    }
    // What the TSE has is what was not refunded, in the orders and in the money.
    for (let i = 0; i < 3; i += 1) await sweep();
    const orders = recorded().filter(Array.isArray).flat();
    const receipts = recorded().filter((entry) => !Array.isArray(entry));
    const orderCents = orders.reduce((sum, line) => sum + Number(line.quantity) * Math.round(Number(line.price_per_unit) * 100), 0);
    const paidCents = receipts.reduce((sum, { amounts_per_payment_type: [{ amount: value }] }) => sum + Math.round(Number(value) * 100), 0);
    const sold = (await p.sales()).total;
    assert.deepEqual([orderCents, paidCents], [sold, sold], `seed ${seed}`);
    assert.deepEqual(await p.failed(), []);
  }
});
