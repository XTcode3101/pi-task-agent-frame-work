import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadAgent, saveAgent } from "../src/agentStore.js";
import { loadServerConfig } from "../src/config.js";
import { JobQueue } from "../src/jobQueue.js";
import { runAgent } from "../src/runAgent.js";
import { RunLogger } from "../src/runLogger.js";
import { buildServer } from "../src/server.js";
import { createPiSession } from "../src/sessionFactory.js";

test("CrewRoute summarizes an attachment through /run and /jobs", {
  skip: process.env.CREWROUTE_API_KEY?.trim() ? false : "CREWROUTE_API_KEY is missing",
  timeout: 120_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-e2e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = loadServerConfig({
    API_TOKEN: "e2e-api",
    ADMIN_TOKEN: "e2e-admin",
    AGENT_DIR: join(root, "agent"),
    RUNTIME_DIR: join(root, "runtime"),
    LOG_DIR: join(root, "logs"),
  });

  const bundle = await loadAgent(cfg.agentDir);
  bundle.config.tools = ["read"];
  bundle.config.timeoutMs = 45_000;
  bundle.config.outputSchema = {
    type: "object",
    properties: { tomtat: { type: "string", minLength: 1 } },
    required: ["tomtat"],
    additionalProperties: false,
  };
  await saveAgent(cfg.agentDir, bundle, cfg);

  const logger = new RunLogger(cfg.logDir);
  const queue = new JobQueue({
    runner: (input, signal) => runAgent({ ...input, signal }, { cfg, createSession: createPiSession, log: logger }),
    maxConcurrent: () => bundle.config.maxConcurrentRuns,
    maxQueue: cfg.maxQueueLength,
    ttlMs: cfg.jobTtlMs,
  });
  const app = buildServer({ cfg, queue, logger });
  t.after(() => app.close());
  const address = await app.listen({ host: cfg.host, port: 0 });
  const authorization = { Authorization: `Bearer ${cfg.apiToken}` };
  const payload = JSON.stringify({
    task: "Đọc tệp input/meeting.txt và tóm tắt nội dung trong một câu tiếng Việt.",
    files: [{ name: "meeting.txt", content: "Đội dự án thống nhất chuyển buổi họp nghiệm thu sang sáng thứ Sáu." }],
  });
  const post = (path: string) => fetch(`${address}${path}`, {
    method: "POST",
    headers: { ...authorization, "Content-Type": "application/json" },
    body: payload,
    signal: t.signal,
  });

  const direct = await post("/run");
  const outcome = await direct.json();
  assert.equal(direct.status, 200, JSON.stringify(outcome));
  assert.equal(outcome.status, "done");
  assert.match(outcome.result?.tomtat ?? "", /\S/);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);

  const queued = await post("/jobs");
  const { jobId } = await queued.json();
  assert.equal(queued.status, 202);
  assert.ok(jobId);

  const deadline = Date.now() + bundle.config.timeoutMs + 10_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${address}/jobs/${jobId}`, { headers: authorization, signal: t.signal });
    assert.equal(response.status, 200);
    const job = await response.json();
    if (job.status === "done") {
      assert.match(job.result?.tomtat ?? "", /\S/);
      assert.deepEqual(await readdir(cfg.runtimeDir), []);
      return;
    }
    assert.ok(job.status === "queued" || job.status === "running", JSON.stringify(job));
    await delay(250, undefined, { signal: t.signal });
  }
  assert.fail("The job did not finish before the polling deadline");
});
