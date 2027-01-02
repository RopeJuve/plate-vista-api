import "./config/load-dotenv.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import app from "./app.js";
import { loadEnv } from "./config/env.js";
import { connectToDatabase, disconnectDatabase } from "./db/db.js";
import { attachWebSocket } from "./realtime/wsServer.js";
import { createTseSweep } from "./jobs/tseSweep.js";
import { createCardReaderExpirySweep } from "./jobs/cardReaderExpirySweep.js";
import { createMenuImportSweep as createMenuImportJob } from "./jobs/menuImportSweep.js";
import { createRefundSweep as createRefundJob } from "./jobs/refundSweep.js";
import { createOnlinePickupExpirySweep } from "./jobs/onlinePickupExpirySweep.js";
import { createGuestNameSweep as createGuestNameJob } from "./jobs/guestNameSweep.js";
import { createCheckoutDomainSweep as createCheckoutDomainJob } from "./jobs/checkoutDomainSweep.js";
import { logger } from "./shared/logger.js";

let httpServer;
let sockets;
let jobs;
let shuttingDown = false;

// Background jobs run on one server only (ADR-0005): where ENABLE_JOBS=true.
export const startJobs = (
  env,
  {
    createSweep = createTseSweep,
    createCardReaderSweep = createCardReaderExpirySweep,
    createMenuImportSweep = createMenuImportJob,
    createOnlinePickupSweep = createOnlinePickupExpirySweep,
    createGuestNameSweep = createGuestNameJob,
    createRefundSweep = createRefundJob,
    createCheckoutDomainSweep = createCheckoutDomainJob,
  } = {}
) => {
  if (env.ENABLE_JOBS !== "true") return null;
  const sweeps = [
    createSweep(),
    createCardReaderSweep(),
    createMenuImportSweep(),
    createOnlinePickupSweep(),
    createGuestNameSweep(),
    createRefundSweep(),
    createCheckoutDomainSweep(),
  ];
  for (const sweep of sweeps) sweep.start();
  logger.info("TSE signing, card reader expiry, menu import, online Pickup expiry, guest name, refund and Checkout domain sweeps started");
  return {
    stop: async () => {
      await Promise.all(sweeps.map((sweep) => sweep.stop()));
    },
  };
};

export const start = async () => {
  shuttingDown = false;
  const env = loadEnv();
  await connectToDatabase();
  httpServer = app.listen(env.port, () => {
    logger.info({ port: env.port, target: env.DEPLOY_TARGET }, "server listening");
  });
  sockets = attachWebSocket(httpServer);
  jobs = startJobs(env);
  return { httpServer, sockets };
};

export const shutdownResources = async ({ server, sockets: openSockets, jobs: runningJobs, disconnect, signal }) => {
  logger.info({ signal }, "shutting down");
  const jobsStopped = runningJobs ? runningJobs.stop() : Promise.resolve();
  const closed = server
    ? new Promise((resolve) => {
        server.close(() => resolve());
      })
    : Promise.resolve();
  if (openSockets) {
    for (const client of openSockets.clients) {
      client.close(1001, "server shutting down");
    }
    openSockets.close();
  }
  await closed;
  await jobsStopped;
  if (disconnect) await disconnect();
};

export const shutdown = async (signal = "SIGTERM") => {
  if (shuttingDown) return;
  shuttingDown = true;
  const server = httpServer;
  const openSockets = sockets;
  const runningJobs = jobs;
  httpServer = null;
  sockets = null;
  jobs = null;
  await shutdownResources({
    server,
    sockets: openSockets,
    jobs: runningJobs,
    disconnect: disconnectDatabase,
    signal,
  });
};

export const registerSignals = () => {
  process.on("SIGTERM", () => {
    shutdown("SIGTERM")
      .then(() => process.exit(0))
      .catch((error) => {
        logger.error({ err: error }, "shutdown failed");
        process.exit(1);
      });
  });
  process.on("SIGINT", () => {
    shutdown("SIGINT")
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
};

process.on("unhandledRejection", (reason) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
});

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirect) {
  registerSignals();
  start().catch((error) => {
    logger.error({ err: error }, "failed to start");
    process.exit(1);
  });
}
