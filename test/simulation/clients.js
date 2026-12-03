// Clients for the service simulation: they talk to the API only the way the
// real apps do, over HTTP and the /ws socket (protocol in src/realtime/PROTOCOL.md).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { WebSocket } from "ws";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Polls `check` until it returns something truthy.
export const eventually = async (check, { timeout = 10_000, every = 25, what = "condition" } = {}) => {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeout}ms waiting for ${what}`);
    await sleep(every);
  }
};

// An HTTP client for one person: a bearer token, or none (public routes).
export const httpAs = (server, token) => {
  const call = (method, path, body) => {
    let req = request(server)[method](`/api/v1${path}`);
    if (token) req = req.set("Authorization", `Bearer ${token}`);
    return body === undefined ? req : req.send(body);
  };
  return {
    token,
    get: (path) => call("get", path),
    post: (path, body = {}) => call("post", path, body),
    put: (path, body = {}) => call("put", path, body),
  };
};

// Asserts the status and returns the body, with the body in the message.
export const expectStatus = async (pending, status, label = "") => {
  const res = await pending;
  assert.equal(res.status, status, `${label} ${res.req?.method} ${res.req?.path} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

// The socket allows 10 messages in any 10 seconds; stay under it, as a
// well-behaved client does, so the simulation tests the flow and not the limit.
const WINDOW_MS = 10_000;
const MAX_IN_WINDOW = 9;

// One device on /ws: a guest phone, a waiter pad, a kitchen or bar screen.
export class Device {
  constructor(name, ws) {
    this.name = name;
    this.ws = ws;
    this.messages = [];
    this.closeCode = null;
    this.sentAt = [];
    this.queue = Promise.resolve();
    ws.on("message", (buf) => this.messages.push(JSON.parse(buf.toString())));
    ws.on("close", (code) => {
      this.closeCode = code;
    });
  }

  // Connects with a short-lived ticket from POST /ws-ticket, like the apps.
  static async connect(name, { server, port, token }) {
    const { ticket } = await expectStatus(httpAs(server, token).post("/ws-ticket"), 200, name);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?v=2&ticket=${encodeURIComponent(ticket)}`);
    const device = new Device(name, ws);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name}: socket open timeout`)), 5000);
      ws.once("open", () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return device;
  }

  async #throttle() {
    for (;;) {
      const now = Date.now();
      this.sentAt = this.sentAt.filter((at) => now - at < WINDOW_MS);
      if (this.sentAt.length < MAX_IN_WINDOW) break;
      await sleep(WINDOW_MS - (now - this.sentAt[0]) + 50);
    }
    this.sentAt.push(Date.now());
  }

  // Sends one message and resolves with its ack (ok or not).
  ask(type, payload) {
    const run = async () => {
      await this.#throttle();
      const requestId = randomUUID();
      this.ws.send(JSON.stringify({ type, requestId, payload }));
      return eventually(
        () => this.messages.find((m) => m.type === "ack" && m.requestId === requestId),
        { timeout: 10_000, what: `${this.name} ack for ${type}` }
      );
    };
    // One message at a time per device keeps the throttle honest.
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  // Like ask(), but fails the test unless the ack is ok.
  async must(type, payload) {
    const ack = await this.ask(type, payload);
    assert.equal(ack.ok, true, `${this.name} ${type} failed: ${JSON.stringify(ack.error)}`);
    return ack.data;
  }

  events(name, predicate = () => true) {
    return this.messages.filter((m) => m.type === "event" && m.event === name && predicate(m.data));
  }

  waitForEvent(name, predicate = () => true, timeout = 10_000) {
    return eventually(() => this.events(name, predicate)[0]?.data, {
      timeout,
      what: `${this.name} event ${name}`,
    });
  }

  waitForClose(timeout = 5000) {
    return eventually(() => this.closeCode, { timeout, what: `${this.name} close` });
  }

  close() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close();
  }
}
