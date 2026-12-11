process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret";
process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { destroyUpload } from "../../src/shared/cloudinary.js";

const withCloudinary = async (work) => {
  const env = { ...process.env };
  Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: "demo", CLOUDINARY_API_KEY: "key", CLOUDINARY_API_SECRET: "secret" });
  try {
    await work();
  } finally {
    process.env = env;
  }
};

const recordingFetch = (calls) => async (url, init) => {
  calls.push({ url, body: Object.fromEntries(init.body) });
  return { ok: true, status: 200 };
};

const signed = (publicId) =>
  createHash("sha1").update(`public_id=${publicId}&timestamp=1700000000secret`).digest("hex");

test("destroyUpload: a raw upload is destroyed as raw, keeping its extension in the public id", () =>
  withCloudinary(async () => {
    const calls = [];
    const url = "https://res.cloudinary.com/demo/raw/upload/v1712/plate-vista/abc/imports/menu.pdf";
    assert.equal(await destroyUpload(url, { fetch: recordingFetch(calls), now: 1_700_000_000_000 }), true);
    assert.equal(calls[0].url, "https://api.cloudinary.com/v1_1/demo/raw/destroy");
    assert.deepEqual(calls[0].body, {
      public_id: "plate-vista/abc/imports/menu.pdf",
      timestamp: "1700000000",
      api_key: "key",
      signature: signed("plate-vista/abc/imports/menu.pdf"),
    });
  }));

test("destroyUpload: an image is destroyed as an image, without its extension", () =>
  withCloudinary(async () => {
    const calls = [];
    const url = "https://res.cloudinary.com/demo/image/upload/plate-vista/abc/imports/p1.jpg";
    assert.equal(await destroyUpload(url, { fetch: recordingFetch(calls), now: 1_700_000_000_000 }), true);
    assert.equal(calls[0].url, "https://api.cloudinary.com/v1_1/demo/image/destroy");
    assert.equal(calls[0].body.public_id, "plate-vista/abc/imports/p1");
    assert.equal(calls[0].body.signature, signed("plate-vista/abc/imports/p1"));
  }));

test("destroyUpload: nothing to do for a URL that is not a Cloudinary upload; a failed destroy throws", () =>
  withCloudinary(async () => {
    const calls = [];
    assert.equal(await destroyUpload("https://example.com/menu.pdf", { fetch: recordingFetch(calls) }), false);
    assert.equal(calls.length, 0);
    const url = "https://res.cloudinary.com/demo/raw/upload/v1/plate-vista/abc/imports/menu.xlsx";
    await assert.rejects(destroyUpload(url, { fetch: async () => ({ ok: false, status: 500 }) }), /500/);
  }));
