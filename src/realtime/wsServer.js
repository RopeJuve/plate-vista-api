import { WebSocketServer } from "ws";
import { parse as parseUrl } from "node:url";
import { PICKUP_GUEST_ROLE, verifyToken } from "../shared/auth.js";
import { AppError } from "../shared/errors.js";
import { logger } from "../shared/logger.js";
import { join, leaveAll, staffRoom, sessionRoom } from "./rooms.js";
import { handleMessage, MAX_MESSAGES } from "./handlers.js";
import { openWaiterCalls } from "./waiterCalls.js";
import { assertLiveSession } from "../modules/ordering/session.service.js";

export const HEARTBEAT_INTERVAL_MS = 30_000;
export const MAX_PAYLOAD_BYTES = 16 * 1024;
export const PROTOCOL_VERSION = "2";
// Held messages are handled through the rate limit once admitted, so hold no
// more than it lets through.
export const MAX_HELD_MESSAGES = MAX_MESSAGES;

const allowedOrigins = () =>
  (process.env.CORS_ORIGIN || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

export const sweepDeadSockets = (clients) => {
  for (const connection of clients) {
    if (connection.isAlive === false) {
      leaveAll(connection);
      connection.terminate();
      continue;
    }
    connection.isAlive = false;
    try {
      connection.ping();
    } catch {
      connection.isAlive = false;
    }
  }
};

// Temporary switch while clients move to tickets. ?token= puts a long-lived
// JWT in the URL, where proxies and logs keep it. Set
// ALLOW_LEGACY_WS_TOKEN=false once no client sends it.
export const legacyTokenAllowed = () => process.env.ALLOW_LEGACY_WS_TOKEN !== "false";

const ROLES = new Set(["employee", "guest", PICKUP_GUEST_ROLE]);

const authenticate = (query) => {
  const ticket = typeof query.ticket === "string" ? query.ticket : "";
  const legacy =
    !ticket && typeof query.token === "string" && legacyTokenAllowed() ? query.token : "";
  if (!ticket && !legacy) {
    return { ok: false, code: 4003, reason: "forbidden" };
  }
  if (legacy) {
    logger.warn("ws connected with deprecated ?token=; switch the client to ?ticket=");
  }
  let auth;
  try {
    auth = verifyToken(ticket || legacy);
  } catch (error) {
    const expired = error?.name === "TokenExpiredError";
    return {
      ok: false,
      code: expired ? 4001 : 4003,
      reason: expired ? "token expired" : "forbidden",
    };
  }
  if (ticket && auth.purpose !== "ws") {
    return { ok: false, code: 4003, reason: "forbidden" };
  }
  if (!ROLES.has(auth.role)) {
    return { ok: false, code: 4003, reason: "forbidden" };
  }
  if (!auth.restaurantId) {
    return { ok: false, code: 4003, reason: "forbidden" };
  }
  return { ok: true, auth };
};

export const attachWebSocket = (server) => {
  const wss = new WebSocketServer({
    noServer: true,
    path: "/ws",
    maxPayload: MAX_PAYLOAD_BYTES,
  });

  const closeAfterUpgrade = (request, socket, head, code, reason) => {
    wss.handleUpgrade(request, socket, head, (connection) => {
      connection.on("error", () => {});
      connection.close(code, reason);
    });
  };

  server.on("upgrade", (request, socket, head) => {
    const { pathname, query } = parseUrl(request.url, true);
    if (pathname !== "/ws") {
      socket.destroy();
      return;
    }

    const origin = request.headers.origin;
    const allowed = allowedOrigins();
    if (allowed.length && origin && !allowed.includes(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const version = query.v == null || query.v === "" ? PROTOCOL_VERSION : String(query.v);
    if (version !== PROTOCOL_VERSION) {
      closeAfterUpgrade(request, socket, head, 4000, "unsupported protocol version");
      return;
    }

    const result = authenticate(query);
    if (!result.ok) {
      closeAfterUpgrade(request, socket, head, result.code, result.reason);
      return;
    }

    wss.handleUpgrade(request, socket, head, (connection) => {
      wss.emit("connection", connection, result.auth);
    });
  });

  wss.on("connection", async (connection, auth) => {
    connection.on("error", (error) => {
      logger.warn({ err: error }, "ws socket error");
    });
    // The client may send as soon as it sees the socket open, while a guest's
    // session is still being checked. Listen right away and hold those
    // messages until the socket is admitted; ws drops frames nobody listens to.
    let admitted = false;
    let pending = [];
    connection.on("message", (message) => {
      if (admitted) {
        handleMessage(message, connection, auth);
        return;
      }
      if (!pending) return;
      if (pending.length >= MAX_HELD_MESSAGES) {
        pending = null;
        connection.close(1008, "too many messages");
        return;
      }
      pending.push(message);
    });
    connection.on("close", () => {
      pending = null;
      leaveAll(connection);
    });
    try {
      if (auth.role !== "employee") {
        await assertLiveSession(auth.restaurantId, auth.sessionId);
      }
    } catch (error) {
      pending = null;
      const closed = error instanceof AppError && error.code === "SESSION_CLOSED";
      logger.error({ err: error, restaurantId: auth.restaurantId }, "ws connection rejected");
      connection.close(closed ? 4004 : 4003, closed ? "session closed" : "forbidden");
      return;
    }
    // Closed while we waited: joining now would leave it in the room for good.
    if (pending === null) return;

    join(
      auth.role === "employee"
        ? staffRoom(auth.restaurantId)
        : sessionRoom(auth.restaurantId, auth.sessionId),
      connection
    );
    connection.isAlive = true;
    connection.on("pong", () => {
      connection.isAlive = true;
    });
    for (const event of openWaiterCalls(auth)) connection.send(JSON.stringify(event));
    admitted = true;
    const held = pending;
    pending = null;
    for (const message of held) handleMessage(message, connection, auth);
  });

  const heartbeat = setInterval(() => {
    sweepDeadSockets(wss.clients);
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref?.();
  wss.on("close", () => clearInterval(heartbeat));
  return wss;
};
