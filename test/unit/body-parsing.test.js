// Regression for GHSA-27r3-jxmh-p828 (body-parser < 1.20.9): bytes that arrive
// after a gzip body has been parsed reach a decompression stream nobody
// listens to any more, and the resulting zlib error takes the process down.
// One unauthenticated request was enough to crash the API.
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import zlib from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import app from "../../src/app.js";

test("trailing bytes after a gzip JSON body do not crash the process", async (t) => {
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  t.after(() => process.off("uncaughtException", onUncaught));

  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const body = zlib.gzipSync(JSON.stringify({ hello: "world" }));
  // Zero padding ends the gzip stream (so the body is parsed and answered);
  // the garbage after it lands on the finished decompression stream.
  const padding = Buffer.alloc(8);
  const garbage = Buffer.from("not-a-gzip-member");

  const socket = net.connect(server.address().port);
  t.after(() => socket.destroy());
  socket.on("error", () => {});
  await new Promise((resolve) => socket.once("connect", resolve));

  const firstLine = new Promise((resolve) =>
    socket.once("data", (chunk) => resolve(chunk.toString().split("\r\n")[0]))
  );
  socket.write(
    "POST /no-such-route HTTP/1.1\r\n" +
      "Host: localhost\r\n" +
      "Content-Type: application/json\r\n" +
      "Content-Encoding: gzip\r\n" +
      `Content-Length: ${body.length + padding.length + garbage.length}\r\n\r\n`
  );
  socket.write(body);
  await sleep(50);
  socket.write(padding);
  assert.match(await firstLine, /^HTTP\/1\.1 404/);

  socket.write(garbage);
  await sleep(200);

  assert.deepEqual(
    uncaught.map((error) => error.message),
    [],
    "a request body must never raise an uncaught exception"
  );
});
