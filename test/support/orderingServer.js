// What the tests that run the whole API share: the server with its WebSocket,
// a client for it, and Stripe's webhook as Stripe sends it.
import { randomUUID } from "node:crypto";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { WebSocket } from "ws";
import { connectToDatabase, disconnectDatabase } from "../../src/db/db.js";

export const LEGAL = {
  legalName: "Pizza Eck GmbH",
  address: { street: "Hauptstraße 1", zip: "10115", city: "Berlin", country: "DE" },
  taxNumber: "27/123/45678",
};

// Starts a database, the app and its WebSocket. The indexes of `models` exist
// before the first transaction needs them. The app is imported only here, so
// a test file sets its environment first.
export const startServer = async (models) => {
  const replset = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  process.env.MONGO_DB_URL = replset.getUri();
  await connectToDatabase();
  const { default: request } = await import("supertest");
  const { default: app } = await import("../../src/app.js");
  await Promise.all(models.map((model) => model.init()));
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { attachWebSocket } = await import("../../src/realtime/wsServer.js");
  const sockets = attachWebSocket(server);
  return {
    app,
    request,
    port: server.address().port,
    stop: async () => {
      for (const client of sockets.clients) client.terminate();
      await new Promise((resolve) => sockets.close(() => resolve()));
      await new Promise((resolve) => server.close(() => resolve()));
      await disconnectDatabase();
      await replset.stop();
    },
  };
};

const waitFor = async (messages, predicate, timeout = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out; messages=${JSON.stringify(messages)}`);
};

// A connected socket: every message so far, the names of its events, one
// event's data (waits for it), a request with its ack, and closing it (`closed` resolves
// to the close code).
// `as` is the query parameter the token goes in.
export const connectSocket = (port, token, { as = "token" } = {}) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${as}=${encodeURIComponent(token)}`);
    const messages = [];
    ws.on("message", (buf) => messages.push(JSON.parse(buf.toString())));
    const closed = new Promise((done) => {
      ws.on("close", (code) => done(code));
    });
    ws.on("error", reject);
    ws.on("open", () =>
      resolve({
        messages,
        closed,
        close: () => ws.close(),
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

// Longer than any event takes to arrive.
export const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

// Stripe's webhook about `object` on the connected `account`, signed with
// `secret`, sent through `agent` (supertest's request(app)).
export const sendStripeEvent = ({ agent, stripe, secret, account, type, object }) => {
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
    secret
  );
  return agent
    .post("/api/v1/webhooks/stripe")
    .set("Content-Type", "application/json")
    .set("Stripe-Signature", signature)
    .send(body);
};

// The Checkout Session behind the address the guest was sent to.
export const checkoutIdOf = (url) => url.split("/").at(-1);

// The Checkout Session behind the client secret an in-app Checkout got.
export const checkoutIdOfSecret = (clientSecret) => clientSecret.split("_secret_")[0];

// Random numbers from 0 to 1 that are the same on every run.
export const dice = (seed) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
