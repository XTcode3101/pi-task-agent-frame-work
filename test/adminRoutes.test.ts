import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { registerAdminRoutes } from "../src/adminRoutes.js";
import { loadAgent, saveAgent, type AgentBundle } from "../src/agentStore.js";
import { BUILTIN_TOOLS } from "../src/builtinTools.js";
import { loadServerConfig } from "../src/config.js";
import { JobQueue } from "../src/jobQueue.js";
import { runAgent } from "../src/runAgent.js";
import { RunLogger } from "../src/runLogger.js";
import { buildServer } from "../src/server.js";
import type { SessionFactory } from "../src/sessionFactory.js";
import type { RunOutcome } from "../src/types.js";

const agentUrl = "/admin/api/agent";
const logsUrl = "/admin/api/logs";
const tryUrl = "/admin/api/try";
const headers = { authorization: "Bearer test-admin-token" };
const modelKey = "test-literal-model-key";

async function setup(t: TestContext, includeJobRoutes = false) {
  const root = await mkdtemp(join(tmpdir(), "pi-admin-test-"));
  const cfg = loadServerConfig({
    API_TOKEN: "test-api-token",
    ADMIN_TOKEN: "test-admin-token",
    AGENT_DIR: join(root, "agent"),
    RUNTIME_DIR: join(root, "runtime"),
    LOG_DIR: join(root, "logs"),
  });
  const bundle = await loadAgent(cfg.agentDir);
  bundle.prompts["SOUL.md"] = "Original prompt";
  bundle.config.logging.enabled = false;
  bundle.config.model = "custom/example";
  bundle.models = {
    providers: {
      custom: { baseUrl: "https://example.invalid", api: "openai-completions", apiKey: modelKey, models: [{ id: "example" }] },
      env: { apiKey: "$TEST_MODEL_KEY" },
    },
  };
  await saveAgent(cfg.agentDir, bundle, cfg);
  const logger = new RunLogger(cfg.logDir, () => new Date("2026-11-27T00:00:00Z"));
  const createSession: SessionFactory = async ({ bundle }) => ({
    async prompt() {},
    subscribe() { return () => {}; },
    async abort() {},
    dispose() {},
    lastAssistantText: () => bundle.prompts["SOUL.md"],
  });
  const held = Promise.withResolvers<RunOutcome>();
  const queue = new JobQueue({
    runner: (input, signal) => input.task === "Hold slot"
      ? held.promise
      : runAgent({ ...input, signal }, { cfg, log: logger, createSession }),
    maxConcurrent: () => 1,
    maxQueue: cfg.maxQueueLength,
    ttlMs: cfg.jobTtlMs,
  });
  const app = includeJobRoutes ? buildServer({ cfg, logger, queue }) : Fastify();
  t.after(async () => {
    held.resolve({ runId: "held", status: "done", durationMs: 0 });
    await app.close();
    await rm(root, { recursive: true, force: true });
  });
  registerAdminRoutes(app, { cfg, logger, queue });
  return { app, cfg, bundle };
}

test("serves dashboard assets publicly and requires the admin token for every API route", async (t) => {
  const { app, cfg } = await setup(t);
  for (const url of ["/admin", "/admin/app.js"]) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200);
    assert.match(response.headers["content-type"] ?? "", /text\/html|javascript/);
  }
  for (const [method, url] of [
    ["GET", agentUrl], ["PUT", agentUrl], ["GET", logsUrl],
    ["GET", `${logsUrl}/2026-11-27/run.json`], ["POST", tryUrl],
  ] as const) {
    assert.equal((await app.inject({ method, url })).statusCode, 401);
    assert.equal((await app.inject({ method, url, headers: { authorization: `Bearer ${cfg.apiToken}` } })).statusCode, 401);
  }
});

test("returns tool choices and redacts literal model keys while preserving references", async (t) => {
  const { app } = await setup(t);
  const response = await app.inject({ url: agentUrl, headers });
  assert.equal(response.statusCode, 200);
  const data = response.json();
  assert.deepEqual(data.builtinTools, BUILTIN_TOOLS);
  assert.equal(data.allowExtensionCode, false);
  assert.equal(data.bundle.models.providers.custom.apiKey, "***");
  assert.equal(data.bundle.models.providers.env.apiKey, "$TEST_MODEL_KEY");
  assert.ok(!response.payload.includes(modelKey));
});

test("rejects an invalid bundle with errors and preserves the previous bundle", async (t) => {
  const { app, bundle } = await setup(t);
  bundle.prompts["SOUL.md"] = "Uncommitted change";
  bundle.config.outputSchema = { type: "invalid" };
  const failure = await app.inject({ method: "PUT", url: agentUrl, headers, payload: bundle });
  assert.equal(failure.statusCode, 400);
  assert.match(failure.json().errors.join("\n"), /outputSchema/);
  const latest = await app.inject({ url: agentUrl, headers });
  assert.equal(latest.json().bundle.prompts["SOUL.md"], "Original prompt");
  assert.equal(latest.json().bundle.config.outputSchema, undefined);
});

test("applies dashboard edits to the next run, preserves masked keys, and toggles logging", async (t) => {
  const { app, cfg, bundle } = await setup(t);
  const run = () => app.inject({ method: "POST", url: tryUrl, headers, payload: { task: "Try prompt" } });
  assert.equal((await run()).json<RunOutcome>().result, "Original prompt");
  assert.deepEqual((await app.inject({ url: logsUrl, headers })).json(), []);

  const current = (await app.inject({ url: agentUrl, headers })).json<{ bundle: AgentBundle }>().bundle;
  current.prompts["SOUL.md"] = "Updated prompt";
  current.config.tools = [];
  current.config.logging.enabled = true;
  const saved = await app.inject({ method: "PUT", url: agentUrl, headers, payload: current });
  assert.equal(saved.statusCode, 200);
  const latest = (await app.inject({ url: agentUrl, headers })).json().bundle;
  assert.equal(latest.prompts["SOUL.md"], "Updated prompt");
  assert.deepEqual(latest.config.tools, []);
  assert.equal(latest.models.providers.custom.apiKey, "***");
  assert.deepEqual((await loadAgent(cfg.agentDir)).models, bundle.models);
  const response = await run();
  assert.equal(response.statusCode, 200);
  const outcome = response.json<RunOutcome>();
  assert.equal(outcome.result, "Updated prompt");
  const logs = (await app.inject({ url: logsUrl, headers })).json<{ name: string }[]>();
  assert.equal(logs.length, 1);
  assert.equal(logs[0].name, `2026-11-27/${outcome.runId}.json`);
  const log = await app.inject({ url: `${logsUrl}/${logs[0].name}`, headers });
  assert.equal(log.statusCode, 200);
  assert.equal(log.json().result, "Updated prompt");
});

test("rejects traversal and reports missing logs", async (t) => {
  const { app } = await setup(t);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  assert.ok(address && typeof address === "object");
  // app.inject uses the WHATWG URL parser, which removes dot segments.
  for (const name of ["../run.json", "%2E%2E/run.json", "2026-11-27/..%2Frun.json", "2026-11-27/..%5Crun.json"]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get({ host: "127.0.0.1", port: address.port, path: `${logsUrl}/${name}`, headers }, (response) => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject);
    });
    assert.equal(status, 400, name);
  }
  assert.equal((await app.inject({ url: `${logsUrl}/2026-11-27/missing.json`, headers })).statusCode, 404);
});

test("rejects an empty trial task", async (t) => {
  const { app } = await setup(t);
  const response = await app.inject({ method: "POST", url: tryUrl, headers, payload: { task: " " } });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().errors.join("\n"), /task/);
});

test("completes a trial sent over HTTP after the request body has been consumed", async (t) => {
  const { app } = await setup(t);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const response = await fetch(address + tryUrl, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ task: "Try prompt" }),
  });
  assert.equal(response.status, 200);
  const outcome = await response.json() as RunOutcome;
  assert.equal(outcome.status, "done");
  assert.equal(outcome.result, "Original prompt");
});

test("requires a shared queue and rejects a trial when a public job holds the only slot", async (t) => {
  type QueueConfig = Pick<Parameters<typeof registerAdminRoutes>[1], "queue">;
  const queueRequired: {} extends QueueConfig ? false : true = true;
  assert.equal(queueRequired, true);

  const { app, cfg } = await setup(t, true);
  const job = await app.inject({
    method: "POST", url: "/jobs",
    headers: { authorization: `Bearer ${cfg.apiToken}` }, payload: { task: "Hold slot" },
  });
  assert.equal(job.statusCode, 202);
  const trial = await app.inject({
    method: "POST", url: tryUrl, headers, payload: { task: "Try prompt" },
  });
  assert.equal(trial.statusCode, 429);
});
