import assert from "node:assert/strict";
import { test } from "node:test";
import { loadServerConfig } from "../src/config.js";

const tokens = { API_TOKEN: "api", ADMIN_TOKEN: "admin" };

test("server startup requires both tokens and rejects identical tokens", () => {
  assert.throws(() => loadServerConfig({ ADMIN_TOKEN: "admin" }), /API_TOKEN/);
  assert.throws(() => loadServerConfig({ API_TOKEN: "api" }), /ADMIN_TOKEN/);
  assert.throws(() => loadServerConfig({ ...tokens, ADMIN_TOKEN: "api" }), /different/);
});

test("extension code is enabled only by the explicit value 1", () => {
  assert.equal(loadServerConfig(tokens).allowExtensionCode, false);
  assert.equal(loadServerConfig({ ...tokens, ALLOW_EXTENSION_CODE: "true" }).allowExtensionCode, false);
  assert.equal(loadServerConfig({ ...tokens, ALLOW_EXTENSION_CODE: "1" }).allowExtensionCode, true);
});

test("server settings support numeric overrides and reject invalid input", () => {
  assert.equal(loadServerConfig(tokens).jobTtlMs, 3_600_000);
  assert.equal(loadServerConfig({ ...tokens, PORT: "8080" }).port, 8080);
  assert.equal(loadServerConfig({ ...tokens, MAX_QUEUE_LENGTH: "0" }).maxQueueLength, 0);
  assert.throws(() => loadServerConfig({ ...tokens, PORT: "8080abc" }), /PORT/);
});
