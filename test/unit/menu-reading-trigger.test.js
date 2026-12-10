process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { menuReading } from "../../src/modules/menuImports/menuImport.service.js";

const DRAFT_ID = "507f1f77bcf86cd799439011";
const SECRET = "internal-secret-0123456789";

test("on Vercel an Import Draft is sent to Render's /internal/read-menu with the secret", async () => {
  const saved = { ...process.env };
  const originalFetch = globalThis.fetch;
  Object.assign(process.env, {
    DEPLOY_TARGET: "vercel",
    RENDER_INTERNAL_URL: "https://render.example.com",
    INTERNAL_SECRET: SECRET,
  });
  try {
    const sent = [];
    const done = new Promise((resolve) => {
      globalThis.fetch = async (url, init) => {
        sent.push({ url: String(url), init });
        resolve();
        return new Response(null, { status: 202 });
      };
    });
    menuReading.requestReading(DRAFT_ID);
    await done;
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, "https://render.example.com/internal/read-menu");
    assert.equal(sent[0].init.headers["x-internal-secret"], SECRET);
    assert.deepEqual(JSON.parse(sent[0].init.body), { id: DRAFT_ID });
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
