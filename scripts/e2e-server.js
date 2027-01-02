// A whole Plate Vista API for browser end-to-end tests, in one process.
//
// The real app (REST + /ws) on an in-memory MongoDB replica set. Only the two
// outside services are the repo's fakes: Stripe (test/support/fakeStripe.js)
// and fiskaly's TSE (test/support/fakeFiskaly.js). The fake Stripe also plays
// Stripe's part towards the guest's browser: its Checkout page is served at
// /__e2e/checkout/:id, and it sends the signed webhooks real Stripe would send
// when a Checkout Session is paid or a card is presented on a Simulated Reader.
// An in-app Checkout has no page here: the guest app's fake of Stripe's fields
// pays it with POST /__e2e/checkout/:id/pay, where :id is the part of the
// client secret before "_secret_". That answers { status: "complete" }, or 409
// { status: "expired" } once it can no longer be paid.
//
// On start it sets up a restaurant through its own API, ready for service:
// legal details, TSE, Payout Account, a menu, tables, a bar and a kitchen
// login, and a Simulated Reader. GET /__e2e/fixture describes it; it answers
// 503 until the restaurant is ready, so a test runner can wait on it.
//
//   node scripts/e2e-server.js
//   E2E_PORT (5199)  E2E_TABLES (6)  E2E_GUEST_APP_URL (http://127.0.0.1:4174)
//
// Never run this against a real database: it only ever starts its own.
process.env.NODE_ENV = "test";
process.env.DEPLOY_TARGET = "local";
process.env.JWT_SECRET ||= "e2e-secret-not-for-production-use";
process.env.ENCRYPTION_KEY ||= Buffer.alloc(32, 11).toString("base64");
process.env.INTERNAL_SECRET ||= "e2e-internal-secret-value";

import { randomUUID } from "node:crypto";
import http from "node:http";
import express from "express";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { createFakeFiskaly } from "../test/support/fakeFiskaly.js";
import { createFakeStripe } from "../test/support/fakeStripe.js";

const PORT = Number.parseInt(process.env.E2E_PORT || "5199", 10);
const TABLES = Number.parseInt(process.env.E2E_TABLES || "6", 10);
const GUEST_APP_URL = (process.env.E2E_GUEST_APP_URL || "http://127.0.0.1:4174").replace(/\/+$/, "");
const ORIGIN = `http://127.0.0.1:${PORT}`;
const WEBHOOK_SECRET = "whsec_e2e";
const PASSWORD = "supersecret1";

Object.assign(process.env, {
  STRIPE_SECRET_KEY: "sk_test_e2e",
  STRIPE_PUBLISHABLE_KEY: "pk_test_e2e",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  DASHBOARD_URL: `${GUEST_APP_URL}/admin`,
  GUEST_APP_URL,
  STRIPE_APPLICATION_FEE_BPS: "0",
});

const MENU = [
  { title: "Margherita", priceCents: 1050, category: "Pizza" },
  { title: "Carbonara", priceCents: 1190, category: "Pasta" },
  { title: "Tiramisu", priceCents: 650, category: "Desserts" },
  { title: "Lager", priceCents: 450, category: "Beer" },
  { title: "Cola", priceCents: 320, category: "Soft Drinks" },
];
const LEGAL = {
  legalName: "Trattoria E2E GmbH",
  address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin", country: "DE" },
  taxNumber: "27/123/45678",
};

const log = (...args) => console.log("[e2e-server]", ...args);

// --- Stripe, faked, including what Stripe does on its own. ------------------

const stripe = createFakeStripe();
const fiskaly = createFakeFiskaly();

// Webhooks go to our own endpoint, signed like Stripe signs them.
const deliverWebhook = async (type, account, object) => {
  const event = {
    id: `evt_${randomUUID()}`,
    object: "event",
    type,
    account,
    livemode: false,
    created: Math.floor(Date.now() / 1000),
    data: { object },
  };
  const { body, signature } = stripe.signedEvent(event, WEBHOOK_SECRET);
  const res = await fetch(`${ORIGIN}/api/v1/webhooks/stripe`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Stripe-Signature": signature },
    body,
  });
  if (!res.ok) log(`webhook ${type} answered ${res.status}: ${await res.text()}`);
  return res.status;
};

// Hosted Checkout Sessions send the browser to our stand-in for Stripe's page;
// an in-app one is paid on the guest app's own.
const checkouts = new Map();
const createCheckout = stripe.checkout.sessions.create.bind(stripe.checkout.sessions);
stripe.checkout.sessions.create = async (params, options = {}) => {
  const session = await createCheckout(params, options);
  const inApp = session.ui_mode === "elements";
  checkouts.set(session.id, {
    account: options.stripeAccount,
    inApp,
    successUrl: params.success_url,
    cancelUrl: params.cancel_url,
    amountCents: session.amount_total,
  });
  return inApp ? session : { ...session, url: `${ORIGIN}/__e2e/checkout/${session.id}` };
};

// A card on a Simulated Reader that goes through makes Stripe send
// payment_intent.amount_capturable_updated, as it does in test mode.
const presentCard = stripe.testHelpers.terminal.readers.presentPaymentMethod.bind(stripe.testHelpers.terminal.readers);
stripe.testHelpers.terminal.readers.presentPaymentMethod = async (id, params, options = {}) => {
  const reader = await presentCard(id, params, options);
  const intentId = reader.action?.process_payment_intent?.payment_intent;
  const intent = intentId && stripe.paymentIntent(intentId);
  if (intent?.status === "requires_capture") {
    setTimeout(() => {
      deliverWebhook("payment_intent.amount_capturable_updated", options.stripeAccount, stripe.paymentIntent(intentId))
        .catch((error) => log("card reader webhook failed", error));
    }, 300);
  }
  return reader;
};

// --- The server. -------------------------------------------------------------

let fixture = null;
const control = express.Router();
control.use(express.urlencoded({ extended: false }));

control.get("/fixture", (_req, res) => {
  if (!fixture) return res.status(503).json({ ready: false });
  return res.json(fixture);
});

const euros = (cents) => new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(cents / 100);

control.get("/checkout/:id", (req, res) => {
  const checkout = checkouts.get(req.params.id);
  if (!checkout || checkout.inApp) return res.status(404).send("No such checkout");
  res.type("html").send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Test checkout</title></head>
<body>
  <main>
    <h1>Test checkout</h1>
    <p>Pay <strong data-testid="amount" data-amount-cents="${checkout.amountCents}">${euros(checkout.amountCents)}</strong> to the restaurant.</p>
    <form method="post" action="/__e2e/checkout/${req.params.id}/pay"><button type="submit">Pay</button></form>
    <p><a href="${checkout.cancelUrl}">Back to the restaurant</a></p>
  </main>
</body></html>`);
});

// The guest pays: Stripe completes the session, sends the webhook and
// sends the browser back to the restaurant. On an in-app Checkout the guest's
// page asks with fetch, from the guest app's own origin, and stays where it is.
control.post("/checkout/:id/pay", async (req, res) => {
  const checkout = checkouts.get(req.params.id);
  if (!checkout) return res.status(404).send("No such checkout");
  const read = () => stripe.checkout.sessions.retrieve(req.params.id, {}, { stripeAccount: checkout.account });
  if (checkout.inApp) {
    res.set("Access-Control-Allow-Origin", "*");
    const { status } = await read();
    if (status !== "open") return res.status(409).json({ status });
  }
  stripe.completeCheckoutSession(req.params.id);
  const session = await read();
  await deliverWebhook("checkout.session.completed", checkout.account, session);
  if (checkout.inApp) return res.json({ status: session.status });
  return res.redirect(303, checkout.successUrl);
});

// Calls our own API, as the owner's dashboard would.
const call = async (method, path, { token, body } = {}) => {
  const res = await fetch(`${ORIGIN}/api/v1${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
};

const openRestaurant = async ({ Restaurant }) => {
  const slug = "trattoria-e2e";
  const registered = await call("POST", "/auth/register", {
    body: {
      restaurantName: "Trattoria E2E",
      slug,
      employee: "Owner Olga",
      email: "owner@trattoria-e2e.test",
      password: PASSWORD,
    },
  });
  const token = registered.accessToken;
  const restaurantId = registered.restaurant.id;
  await call("PUT", "/restaurant/legal", { token, body: LEGAL });
  await call("POST", "/tse/setup", { token });

  // Finishing Stripe onboarding happens on Stripe's hosted page.
  await call("POST", "/restaurant/payout-account", { token });
  await Restaurant.updateOne(
    { _id: restaurantId },
    { $set: { "payoutAccount.chargesEnabled": true, "payoutAccount.detailsSubmitted": true } }
  );

  const categories = await call("GET", "/categories", { token });
  const list = Array.isArray(categories) ? categories : categories.categories || categories.items;
  const menu = [];
  for (const dish of MENU) {
    const category = list.find((candidate) => candidate.name === dish.category);
    const created = await call("POST", "/menu-items", {
      token,
      body: { title: dish.title, priceCents: dish.priceCents, categoryId: String(category._id || category.id), inStock: true },
    });
    menu.push({ ...dish, id: String(created._id || created.id), station: category.station });
  }

  const tables = [];
  for (let number = 1; number <= TABLES; number += 1) {
    const table = await call("POST", "/table", { token, body: { tableNumber: number, capacity: 4 } });
    tables.push({ number, qrCode: table.qrCode, guestPath: `/r/${slug}/t/${table.qrCode}` });
  }

  const staff = {};
  for (const [name, position] of [["Barkeeper Bruno", "bar"], ["Chef Carla", "kitchen"]]) {
    await call("POST", "/employee", { token, body: { employee: name, password: PASSWORD, position } });
    staff[position] = { employee: name, password: PASSWORD };
  }

  const reader = await call("POST", "/restaurant/card-readers/simulated", { token, body: { name: "Bar reader" } });

  return { slug, restaurantId, password: PASSWORD, menu, tables, staff, reader: { id: reader.id, name: "Bar reader" } };
};

const main = async () => {
  if (!(TABLES >= 1 && TABLES <= 50)) throw new Error("E2E_TABLES must be between 1 and 50");
  const replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();

  // Imported only now: they read the environment when loaded.
  const { connectToDatabase, disconnectDatabase } = await import("../src/db/db.js");
  const { default: app } = await import("../src/app.js");
  const { attachWebSocket } = await import("../src/realtime/wsServer.js");
  const { setStripeClient } = await import("../src/modules/payouts/stripe.js");
  const { createFiskalyClient } = await import("../src/modules/tse/fiskaly.client.js");
  const { setFiskalyClient } = await import("../src/modules/tse/tse.service.js");
  const { default: Restaurant } = await import("../src/modules/restaurants/restaurant.model.js");

  await connectToDatabase();
  setStripeClient(stripe);
  setFiskalyClient(createFiskalyClient({ apiKey: "key", apiSecret: "secret", fetch: fiskaly.fetch }));

  const outer = express();
  outer.use("/__e2e", control);
  outer.use(app);
  const server = http.createServer(outer);
  const sockets = attachWebSocket(server);
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
  log(`API on ${ORIGIN}, guest app at ${GUEST_APP_URL}`);

  fixture = await openRestaurant({ Restaurant });
  log(`restaurant "${fixture.slug}" ready with ${TABLES} tables`);

  const stop = async () => {
    for (const client of sockets.clients) client.terminate();
    await new Promise((resolve) => sockets.close(() => resolve()));
    await new Promise((resolve) => server.close(() => resolve()));
    await disconnectDatabase();
    await replset.stop();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
