import test from "node:test";
import assert from "node:assert/strict";
import { loadEnv } from "../../src/config/env.js";

const base = {
  JWT_SECRET: "test-secret",
  MONGO_DB_URL: "mongodb://127.0.0.1:27017/plate",
};

test("local deployment starts without render settings", () => {
  const env = loadEnv(base);
  assert.equal(env.DEPLOY_TARGET, "local");
  assert.equal(env.port, 8080);
});

test("vercel requires the render notify URL and shared secret", () => {
  assert.throws(
    () => loadEnv({ ...base, DEPLOY_TARGET: "vercel" }),
    /RENDER_INTERNAL_URL|INTERNAL_SECRET/
  );
});

test("render requires the internal secret", () => {
  assert.throws(
    () => loadEnv({ ...base, DEPLOY_TARGET: "render" }),
    /INTERNAL_SECRET/
  );
  const env = loadEnv({
    ...base,
    DEPLOY_TARGET: "render",
    INTERNAL_SECRET: "0123456789abcdef",
    CORS_ORIGIN: "https://app.example.com",
  });
  assert.equal(env.DEPLOY_TARGET, "render");
});

test("a deployed target refuses to start without CORS_ORIGIN", () => {
  for (const DEPLOY_TARGET of ["render", "vercel"]) {
    assert.throws(
      () =>
        loadEnv({
          ...base,
          DEPLOY_TARGET,
          INTERNAL_SECRET: "0123456789abcdef",
          RENDER_INTERNAL_URL: "https://render.example.com",
        }),
      /CORS_ORIGIN is required/
    );
  }
  assert.deepEqual(loadEnv(base).corsOrigins, []);
});

test("legacy ws tokens stay allowed until switched off", () => {
  assert.equal(loadEnv(base).ALLOW_LEGACY_WS_TOKEN, "true");
  assert.equal(loadEnv({ ...base, ALLOW_LEGACY_WS_TOKEN: "false" }).ALLOW_LEGACY_WS_TOKEN, "false");
  assert.throws(() => loadEnv({ ...base, ALLOW_LEGACY_WS_TOKEN: "yes" }));
});

const key32 = Buffer.alloc(32, 7).toString("base64");
const production = {
  ...base,
  NODE_ENV: "production",
  FISKALY_API_KEY: "key",
  FISKALY_API_SECRET: "secret",
  ENCRYPTION_KEY: key32,
};

test("fiskaly and encryption settings are optional outside production", () => {
  const env = loadEnv(base);
  assert.equal(env.FISKALY_API_KEY, undefined);
  assert.equal(env.FISKALY_BASE_URL, "https://kassensichv-middleware.fiskaly.com/api/v2");
  assert.equal(env.ENABLE_JOBS, "false");
  assert.equal(loadEnv({ ...base, ENABLE_JOBS: "true" }).ENABLE_JOBS, "true");
  assert.throws(() => loadEnv({ ...base, ENABLE_JOBS: "yes" }), /ENABLE_JOBS/);
});

test("production requires the fiskaly credentials and an encryption key", () => {
  assert.equal(loadEnv(production).FISKALY_API_KEY, "key");
  for (const name of ["FISKALY_API_KEY", "FISKALY_API_SECRET", "ENCRYPTION_KEY"]) {
    assert.throws(() => loadEnv({ ...production, [name]: "" }), new RegExp(name));
  }
});

test("an ENCRYPTION_KEY that is not 32 bytes of base64 is rejected", () => {
  assert.equal(loadEnv({ ...base, ENCRYPTION_KEY: key32 }).ENCRYPTION_KEY, key32);
  for (const bad of [Buffer.alloc(16).toString("base64"), Buffer.alloc(33).toString("base64"), "not base64!"]) {
    assert.throws(() => loadEnv({ ...base, ENCRYPTION_KEY: bad }), /ENCRYPTION_KEY/);
    assert.throws(() => loadEnv({ ...production, ENCRYPTION_KEY: bad }), /ENCRYPTION_KEY/);
  }
});

test("Stripe settings are optional and the platform fee defaults to 0 basis points", () => {
  const env = loadEnv(base);
  assert.equal(env.STRIPE_SECRET_KEY, undefined);
  assert.equal(env.STRIPE_WEBHOOK_SECRET, undefined);
  assert.equal(env.STRIPE_ACCOUNT_WEBHOOK_SECRET, undefined);
  assert.equal(env.STRIPE_APPLICATION_FEE_BPS, 0);

  const configured = loadEnv({
    ...base,
    STRIPE_SECRET_KEY: "sk_test_123",
    STRIPE_WEBHOOK_SECRET: "whsec_123",
    STRIPE_ACCOUNT_WEBHOOK_SECRET: "whsec_456",
    STRIPE_APPLICATION_FEE_BPS: "150",
    GUEST_APP_URL: "https://guest.example.com",
    DASHBOARD_URL: "https://dashboard.example.com",
  });
  assert.equal(configured.STRIPE_SECRET_KEY, "sk_test_123");
  assert.equal(configured.STRIPE_WEBHOOK_SECRET, "whsec_123");
  assert.equal(configured.STRIPE_ACCOUNT_WEBHOOK_SECRET, "whsec_456");
  assert.equal(configured.STRIPE_APPLICATION_FEE_BPS, 150);
  assert.equal(configured.GUEST_APP_URL, "https://guest.example.com");
  assert.equal(configured.DASHBOARD_URL, "https://dashboard.example.com");
});

test("the platform fee must be a whole number of basis points", () => {
  for (const STRIPE_APPLICATION_FEE_BPS of ["1.5", "-1", "abc", "10001"]) {
    assert.throws(() => loadEnv({ ...base, STRIPE_APPLICATION_FEE_BPS }), /STRIPE_APPLICATION_FEE_BPS/);
  }
});

test("menu import takes an optional Anthropic key and a model that defaults to Claude Opus 5.5", () => {
  const defaults = loadEnv(base);
  assert.equal(defaults.ANTHROPIC_API_KEY, undefined);
  assert.equal(defaults.MENU_READER_MODEL, "claude-opus-5-5");
  const set = loadEnv({ ...base, ANTHROPIC_API_KEY: "sk-ant-test", MENU_READER_MODEL: "claude-sonnet-5-5" });
  assert.equal(set.ANTHROPIC_API_KEY, "sk-ant-test");
  assert.equal(set.MENU_READER_MODEL, "claude-sonnet-5-5");
  assert.equal(loadEnv({ ...base, MENU_READER_MODEL: "" }).MENU_READER_MODEL, "claude-opus-5-5");
});

test("the publishable key goes to browsers, so it is optional but must be one, of the secret key's Stripe mode", () => {
  assert.equal(loadEnv(base).STRIPE_PUBLISHABLE_KEY, undefined);
  assert.equal(loadEnv({ ...base, STRIPE_PUBLISHABLE_KEY: "" }).STRIPE_PUBLISHABLE_KEY, undefined);
  for (const [STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY] of [["sk_test_1", "pk_test_1"], ["rk_live_1", "pk_live_1"]]) {
    assert.equal(loadEnv({ ...base, STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY }).STRIPE_PUBLISHABLE_KEY, STRIPE_PUBLISHABLE_KEY);
  }
  for (const [STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY] of [["sk_test_1", "sk_test_1"], ["sk_live_1", "pk_test_1"], ["sk_test_1", "pk_live_1"]]) {
    assert.throws(
      () => loadEnv({ ...base, STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY }),
      (error) => /STRIPE_PUBLISHABLE_KEY/.test(error.message) && !/_(test|live)_1/.test(error.message)
    );
  }
});
