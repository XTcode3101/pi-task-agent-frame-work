import assert from "node:assert/strict";
import { request } from "node:http";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTick } from "node:timers/promises";
import { verifyBearer } from "../src/auth.js";
import { loadServerConfig } from "../src/config.js";
import { JobQueue } from "../src/jobQueue.js";
import { RunLogger } from "../src/runLogger.js";
import { buildServer } from "../src/server.js";
import type { RunErrorCode, RunInput, RunOutcome } from "../src/types.js";

const cfg = loadServerConfig({ API_TOKEN: "api-token", ADMIN_TOKEN: "admin-token", RUNTIME_DIR: "runtime" });
const headers = { authorization: "Bearer api-token" };
const done: RunOutcome = { runId: "run-1", status: "done", result: { count: 1 }, durationMs: 12 };
const success = async () => done;

function setup(
  t: TestContext,
  runner: (input: RunInput, signal: AbortSignal) => Promise<RunOutcome> = success,
) {
  const queue = new JobQueue({ runner, maxConcurrent: () => 1, maxQueue: 1, ttlMs: 1_000 });
  const app = buildServer({ cfg, queue, logger: new RunLogger(cfg.logDir) });
  t.after(() => app.close());
  return app;
}

test("verifyBearer accepts exact credentials and handles different UTF-8 lengths safely", () => {
  assert.equal(verifyBearer("Bearer café", "café"), true);
  assert.equal(verifyBearer("bearer  café", "café"), true);
  assert.equal(verifyBearer("Bearer cafe", "café"), false);
  assert.equal(verifyBearer("Bearer café additional", "café"), false);
  assert.equal(verifyBearer("Basic café", "café"), false);
  assert.equal(verifyBearer(undefined, "café"), false);
});

test("health is public and every run and job route requires the API token", async (t) => {
  const app = setup(t);
  assert.deepEqual((await app.inject({ url: "/health" })).json(), { status: "ok" });

  for (const [method, url] of [
    ["POST", "/run"],
    ["POST", "/jobs"],
    ["GET", "/jobs/example"],
    ["DELETE", "/jobs/example"],
  ] as const) {
    for (const authorization of [undefined, "Bearer wrong", "Bearer admin-token"]) {
      const response = await app.inject({ method, url, headers: authorization ? { authorization } : {} });
      assert.equal(response.statusCode, 401);
      assert.equal(response.headers["www-authenticate"], "Bearer");
    }
  }
});

test("invalid request bodies return a list of validation errors before dispatch", async (t) => {
  let runs = 0;
  const app = setup(t, async () => {
    runs++;
    return done;
  });
  for (const url of ["/run", "/jobs"]) {
    for (const payload of [
      {},
      { task: "   " },
      { task: "extract", files: [{ name: ".env", content: "example" }] },
      { task: "extract", files: [{ name: "binary", content: "%%%", encoding: "base64" }] },
    ]) {
      const response = await app.inject({ method: "POST", url, headers, payload });
      assert.equal(response.statusCode, 400);
      assert.ok(response.json<{ errors: string[] }>().errors.length);
    }
  }
  assert.equal(runs, 0);
});

test("POST /run dispatches a valid run and returns its result", async (t) => {
  const input = { task: "extract", files: [{ name: "file.txt", content: "example" }] };
  const app = setup(t, async (actual, signal) => {
    assert.deepEqual(actual, input);
    assert.equal(signal.aborted, false);
    return done;
  });
  const response = await app.inject({ method: "POST", url: "/run", headers, payload: input });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), done);
});

test("maps timeout, schema and internal run failures to HTTP status codes", async (t) => {
  const codes: Record<string, number> = { timeout: 408, schema: 422, internal: 500 };
  const app = setup(t, async ({ task }) => ({
    runId: "failed",
    status: "error",
    error: { code: task as RunErrorCode, message: "example failure" },
    durationMs: 1,
  }));
  for (const [task, status] of Object.entries(codes)) {
    const response = await app.inject({ method: "POST", url: "/run", headers, payload: { task } });
    assert.equal(response.statusCode, status);
    assert.equal(response.json().error.code, task);
  }
});

test("job API reports running, queued and done, with shared backpressure and cancellation", async (t) => {
  const first = Promise.withResolvers<RunOutcome>();
  const second = Promise.withResolvers<RunOutcome>();
  const app = setup(t, ({ task }) => task === "first" ? first.promise : second.promise);
  const post = (url: string, task: string) => app.inject({ method: "POST", url, headers, payload: { task } });
  const get = (jobId: string) => app.inject({ method: "GET", url: `/jobs/${jobId}`, headers });
  const remove = (jobId: string) => app.inject({ method: "DELETE", url: `/jobs/${jobId}`, headers });
  t.after(() => { first.resolve(done); second.resolve(done); });

  const started = await post("/jobs", "first");
  assert.equal(started.statusCode, 202);
  const firstId = started.json().jobId;
  assert.equal((await get(firstId)).json().status, "running");

  const accepted = await post("/jobs", "second");
  assert.equal(accepted.statusCode, 202);
  const secondId = accepted.json().jobId;
  assert.equal((await get(secondId)).json().status, "queued");
  assert.equal((await post("/jobs", "overflow")).statusCode, 429);
  assert.equal((await post("/run", "busy")).statusCode, 429);
  assert.equal((await get("unknown")).statusCode, 404);
  assert.equal((await remove("unknown")).statusCode, 404);

  first.resolve(done);
  await nextTick();
  assert.deepEqual((await get(firstId)).json().result, done.result);
  assert.equal((await get(firstId)).json().status, "done");
  assert.equal((await get(secondId)).json().status, "running");
  assert.equal((await remove(secondId)).json().status, "cancelled");
  assert.equal((await get(secondId)).json().status, "cancelled");
  second.resolve(done);
});

test("a complete 20 MiB decoded Base64 upload fits the HTTP body limit", async (t) => {
  const content = Buffer.alloc(20 * 1024 * 1024).toString("base64");
  const app = setup(t, async ({ files }) => {
    assert.equal(files[0]?.content, content);
    return done;
  });
  const response = await app.inject({
    method: "POST",
    url: "/run",
    headers,
    payload: { task: "extract", files: [{ name: "binary.bin", content, encoding: "base64" }] },
  });
  assert.equal(response.statusCode, 200);
});

test("disconnecting a live /run client aborts the runner", { timeout: 5000 }, async (t) => {
  const started = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const app = setup(t, async (_input, signal) => {
    signal.addEventListener("abort", () => aborted.resolve(), { once: true });
    started.resolve();
    await aborted.promise;
    return done;
  });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const client = request(`${address}/run`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
  });
  client.on("error", () => {});
  t.signal.addEventListener("abort", () => { client.destroy(); aborted.resolve(); }, { once: true });
  client.end(JSON.stringify({ task: "extract" }));

  await started.promise;
  client.destroy();
  await aborted.promise;
});

test("malformed or empty JSON returns validation errors on both POST routes", async (t) => {
  const app = setup(t, async () => assert.fail("Invalid JSON must not reach the runner"));
  for (const url of ["/run", "/jobs"]) {
    for (const payload of ['{"task":', ""]) {
      const response = await app.inject({
        method: "POST",
        url,
        headers: { ...headers, "content-type": "application/json" },
        payload,
      });
      assert.equal(response.statusCode, 400);
      assert.deepEqual(response.json(), { errors: ["Body must be valid JSON"] });
    }
  }
});

test("unsupported content types retain their HTTP status", async (t) => {
  const app = setup(t, async () => assert.fail("An unsupported content type must not reach the runner"));
  const response = await app.inject({
    method: "POST",
    url: "/run",
    headers: { ...headers, "content-type": "application/octet-stream" },
    payload: "data",
  });
  assert.equal(response.statusCode, 415);
});
