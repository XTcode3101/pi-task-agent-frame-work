import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { loadAgent, saveAgent } from "../src/agentStore.js";
import { loadServerConfig } from "../src/config.js";
import { runAgent, type RunDeps } from "../src/runAgent.js";
import { RunLogger } from "../src/runLogger.js";
import { createPiSession, type AgentSessionLike, type SessionFactory } from "../src/sessionFactory.js";

const execution = { allowExtensionCode: false };
const schema = {
  type: "object",
  properties: { count: { type: "integer" } },
  required: ["count"],
  additionalProperties: false,
};
const never = () => new Promise<void>(() => {});

async function fixture(t: TestContext, outputSchema?: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), "pi-run-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cfg = loadServerConfig({
    API_TOKEN: "test-api-token",
    ADMIN_TOKEN: "test-admin-token",
    AGENT_DIR: join(root, "agent"),
    RUNTIME_DIR: join(root, "runtime"),
    LOG_DIR: join(root, "logs"),
  });
  const bundle = await loadAgent(cfg.agentDir);
  bundle.config.timeoutMs = 2000;
  if (outputSchema) bundle.config.outputSchema = outputSchema;
  await saveAgent(cfg.agentDir, bundle, execution);
  return { cfg, bundle };
}

function fakeSession(overrides: Partial<AgentSessionLike> = {}) {
  const stats = { prompts: [] as string[], disposed: 0, aborted: 0 };
  const session: AgentSessionLike = {
    async prompt() {},
    subscribe() { return () => {}; },
    async abort() { stats.aborted++; },
    dispose() { stats.disposed++; },
    lastAssistantText() { return "final answer"; },
    ...overrides,
  };
  const prompt = session.prompt;
  session.prompt = async (text) => {
    stats.prompts.push(text);
    await prompt(text);
  };
  return { session, stats };
}

async function submitTool({ extraExtensions }: Parameters<SessionFactory>[0]) {
  let submit: ((value: unknown) => Promise<unknown>) | undefined;
  const api: Pick<ExtensionAPI, "registerTool"> = {
    registerTool(tool) {
      if (tool.name === "submit_result") {
        submit = async (value) => tool.execute("call", value as never, undefined, undefined, {} as ExtensionToolContext);
      }
    },
  };
  for (const extension of extraExtensions) await extension(api as ExtensionAPI);
  assert.ok(submit);
  return submit;
}

test("returns the last assistant text and includes attachment paths in the prompt", async (t) => {
  const { cfg } = await fixture(t);
  const { session, stats } = fakeSession();
  const outcome = await runAgent(
    { task: "Extract values", files: [{ name: "sample.txt", content: "text" }] },
    { cfg, createSession: async () => session },
  );
  assert.equal(outcome.status, "done");
  assert.equal(outcome.result, "final answer");
  assert.match(stats.prompts[0], /Extract values[\s\S]*input\/sample\.txt/);
  assert.equal(stats.disposed, 1);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("accepts the first valid submission and aborts an otherwise pending prompt", async (t) => {
  const { cfg } = await fixture(t, schema);
  let stats: ReturnType<typeof fakeSession>["stats"] | undefined;
  const createSession: SessionFactory = async (args) => {
    const submit = await submitTool(args);
    const fake = fakeSession({
      async prompt() {
        await submit({ count: "invalid" });
        await submit({ count: 2 });
        await submit({ count: 3 });
        await never();
      },
    });
    stats = fake.stats;
    return fake.session;
  };
  const outcome = await runAgent({ task: "count", files: [] }, { cfg, createSession });
  assert.equal(outcome.status, "done");
  assert.deepEqual(outcome.result, { count: 2 });
  assert.deepEqual(stats, { prompts: ["count"], aborted: 1, disposed: 1 });
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("retries exactly once when no valid submission arrives", async (t) => {
  const { cfg } = await fixture(t, schema);
  const { session, stats } = fakeSession();
  const outcome = await runAgent({ task: "count", files: [] }, { cfg, createSession: async () => session });
  assert.equal(outcome.error?.code, "schema");
  assert.equal(stats.prompts.length, 2);
  assert.match(stats.prompts[1], /submit_result/);
  assert.equal(stats.disposed, 1);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("accepts a result submitted during the single retry", async (t) => {
  const { cfg } = await fixture(t, schema);
  const outcome = await runAgent({ task: "count", files: [] }, {
    cfg,
    async createSession(args) {
      const submit = await submitTool(args);
      let prompts = 0;
      return fakeSession({ async prompt() { if (++prompts === 2) await submit({ count: 1 }); } }).session;
    },
  });
  assert.deepEqual(outcome.result, { count: 1 });
});

test("timeout aborts a pending prompt and cleans up", async (t) => {
  const { cfg, bundle } = await fixture(t);
  bundle.config.timeoutMs = 250;
  await saveAgent(cfg.agentDir, bundle, execution);
  const { session, stats } = fakeSession({ prompt: never });
  const outcome = await runAgent({ task: "wait", files: [] }, { cfg, createSession: async () => session });
  assert.equal(outcome.error?.code, "timeout");
  assert.equal(stats.aborted, 1);
  assert.equal(stats.disposed, 1);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("timeout disposes the session and removes the workspace when abort hangs", { timeout: 8000 }, async (t) => {
  const { cfg, bundle } = await fixture(t);
  bundle.config.timeoutMs = 250;
  await saveAgent(cfg.agentDir, bundle, execution);
  let abortCalled = false;
  const { session, stats } = fakeSession({
    prompt: never,
    abort() {
      abortCalled = true;
      return never();
    },
  });
  const outcome = await runAgent({ task: "wait", files: [] }, { cfg, createSession: async () => session });
  assert.equal(outcome.error?.code, "timeout");
  assert.equal(abortCalled, true);
  assert.equal(stats.disposed, 1);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("reports usage available after the session aborts for timeout", async (t) => {
  const { cfg, bundle } = await fixture(t);
  bundle.config.timeoutMs = 250;
  bundle.config.logging.enabled = true;
  await saveAgent(cfg.agentDir, bundle, execution);
  let aborted = false;
  let disposed = false;
  const usage = { inputTokens: 2, outputTokens: 1 };
  const { session } = fakeSession({
    prompt: never,
    async abort() { aborted = true; },
    dispose() { disposed = true; },
    getUsage() { return aborted && !disposed ? usage : undefined; },
  });
  const log = new RunLogger(cfg.logDir);
  const outcome = await runAgent({ task: "wait", files: [] }, { cfg, log, createSession: async () => session });
  assert.equal(outcome.error?.code, "timeout");
  assert.deepEqual(outcome.usage, usage);
  const [entry] = await log.list();
  assert.deepEqual(JSON.parse(await log.read(entry.name)).usage, usage);
});

test("client cancellation aborts the session and removes the workspace", async (t) => {
  const { cfg } = await fixture(t);
  const controller = new AbortController();
  const { session, stats } = fakeSession({ async prompt() { controller.abort(); await never(); } });
  const outcome = await runAgent({ task: "wait", files: [], signal: controller.signal }, { cfg, createSession: async () => session });
  assert.equal(outcome.error?.code, "aborted");
  assert.equal(stats.aborted, 1);
  assert.equal(stats.disposed, 1);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("cancellation during setup returns promptly and disposes a late session", { timeout: 5000 }, async (t) => {
  const { cfg } = await fixture(t);
  const ready = Promise.withResolvers<void>();
  const finishSetup = Promise.withResolvers<AgentSessionLike>();
  const controller = new AbortController();
  const { session, stats } = fakeSession();

  const running = runAgent({ task: "wait", files: [], signal: controller.signal }, {
    cfg,
    async createSession({ signal }) {
      assert.ok(signal);
      ready.resolve();
      return finishSetup.promise;
    },
  });
  await ready.promise;
  controller.abort();
  try {
    assert.equal((await running).error?.code, "aborted");
  } finally {
    finishSetup.resolve(session);
  }

  while ((await readdir(cfg.runtimeDir)).length) await delay(20, undefined, { signal: t.signal });
  assert.deepEqual(stats, { prompts: [], aborted: 1, disposed: 1 });
});

test("returns a timeout and removes the workspace when session startup hangs", { timeout: 8000 }, async (t) => {
  const { cfg, bundle } = await fixture(t);
  bundle.config.timeoutMs = 250;
  await saveAgent(cfg.agentDir, bundle, execution);
  const ready = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<AgentSessionLike>();
  const running = runAgent({ task: "wait", files: [] }, {
    cfg,
    createSession() {
      ready.resolve();
      return pending.promise;
    },
  });
  await ready.promise;
  assert.equal((await running).error?.code, "timeout");
  while ((await readdir(cfg.runtimeDir)).length) await delay(20, undefined, { signal: t.signal });
});

test("disposes the session and removes the workspace when prompting throws", async (t) => {
  const { cfg } = await fixture(t);
  const { session, stats } = fakeSession({ async prompt() { throw new Error("provider error"); } });
  const outcome = await runAgent({ task: "wait", files: [] }, { cfg, createSession: async () => session });
  assert.equal(outcome.error?.code, "internal");
  assert.equal(stats.disposed, 1);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("concurrent runs use the snapshot they loaded before the next update", async (t) => {
  const { cfg, bundle } = await fixture(t);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const seen: string[][] = [];
  const deps: RunDeps = {
    cfg,
    async createSession({ bundle: snapshot }) {
      if (seen.length === 0) {
        seen.push(snapshot.config.tools);
        entered.resolve();
        await resume.promise;
      } else {
        seen.push(snapshot.config.tools);
      }
      return fakeSession().session;
    },
  };
  const first = runAgent({ task: "first", files: [] }, deps);
  await entered.promise;
  try {
    bundle.config.tools = ["ls"];
    await saveAgent(cfg.agentDir, bundle, execution);
    const second = await runAgent({ task: "second", files: [] }, deps);
    assert.equal(second.status, "done");
  } finally {
    resume.resolve();
  }
  assert.equal((await first).status, "done");
  assert.deepEqual(seen, [["read", "grep", "find", "ls"], ["ls"]]);
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});

test("records snapshot settings and decoded file metadata while hiding model credentials", async (t) => {
  const { cfg, bundle } = await fixture(t);
  bundle.config.logging = { enabled: true, retentionDays: 5 };
  bundle.models = { providers: { inline: { apiKey: "literal-model-secret" }, env: { apiKey: "$TASK5_MODEL_KEY" } } };
  const previous = process.env.TASK5_MODEL_KEY;
  process.env.TASK5_MODEL_KEY = "environment-model-secret";
  t.after(() => {
    if (previous === undefined) delete process.env.TASK5_MODEL_KEY;
    else process.env.TASK5_MODEL_KEY = previous;
  });
  await saveAgent(cfg.agentDir, bundle, execution);
  const log = new RunLogger(cfg.logDir);
  const usage = { inputTokens: 18, outputTokens: 7, cost: 0.001 };
  const { session } = fakeSession({
    lastAssistantText: () => "environment-model-secret",
    getUsage: () => usage,
  });
  const outcome = await runAgent({
    task: "literal-model-secret",
    files: [{ name: "blob.bin", content: "AP+A", encoding: "base64" }],
  }, { cfg, log, createSession: async () => session });
  assert.equal(outcome.status, "done");
  const [entry] = await log.list();
  const recorded = JSON.parse(await log.read(entry.name));
  assert.deepEqual(outcome.usage, usage);
  assert.deepEqual(recorded.usage, usage);
  assert.equal(recorded.task, "***");
  assert.equal(recorded.result, "***");
  assert.deepEqual(recorded.files, [{ name: "blob.bin", bytes: 3 }]);
});

test("real Pi session can answer through CrewRoute", { skip: !process.env.CREWROUTE_API_KEY?.trim(), timeout: 30_000 }, async (t) => {
  const { cfg, bundle } = await fixture(t);
  bundle.config.tools = [];
  bundle.config.timeoutMs = 25_000;
  await saveAgent(cfg.agentDir, bundle, execution);
  const outcome = await runAgent({ task: "Reply with the single word READY.", files: [] }, { cfg, createSession: createPiSession });
  assert.equal(outcome.status, "done");
  assert.match(String(outcome.result), /ready/i);
});

test("Pi uses the run's custom model, context and MCP tool selection", { timeout: 20_000 }, async (t) => {
  const { cfg, bundle } = await fixture(t);
  const mcpMethods: string[] = [];
  const requests: Array<{ authorization?: string; body: Record<string, unknown> }> = [];
  const server = createServer(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (request.url === "/mcp") {
        mcpMethods.push(body.method);
        if (body.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const result = body.method === "initialize"
          ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
          : { tools: ["visible", "blocked"].map((name) => ({ name, inputSchema: { type: "object" } })) };
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
        return;
      }

      requests.push({ authorization: request.headers.authorization, body });
      const event = {
        id: "test-completion",
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture-model",
        usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 },
        choices: [
          { index: 0, delta: { role: "assistant", content: "LOCAL READY" }, finish_reason: "stop" },
        ],
      };
      response.writeHead(200, { "Content-Type": "text/event-stream" })
        .end(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`);
    } catch {
      response.writeHead(500).end();
    }
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}`;

  bundle.config.model = "fixture/fixture-model";
  bundle.config.tools = ["ls", "read"];
  bundle.config.timeoutMs = 10_000;
  bundle.config.mcp.mcpServers.fixture = { url: `${endpoint}/mcp`, blacklistTools: ["blocked"] };
  bundle.models = {
    providers: {
      fixture: {
        api: "openai-completions",
        baseUrl: `${endpoint}/v1`,
        apiKey: "local-test-key",
        models: [{ id: "fixture-model" }],
      },
    },
  };
  bundle.prompts["AGENTS.md"] = "Unique test context";
  bundle.skills.extract = "---\nname: extract\ndescription: Unique test skill\n---\nExtract data.";
  await saveAgent(cfg.agentDir, bundle, execution);

  const outcome = await runAgent({ task: "Say READY", files: [] }, {
    cfg,
    async createSession(args) {
      const session = await createPiSession(args);
      assert.deepEqual(JSON.parse(await readFile(join(args.ws.dir, "models.json"), "utf8")), bundle.models);
      return session;
    },
  });
  assert.equal(outcome.status, "done");
  assert.equal(outcome.result, "LOCAL READY");
  assert.deepEqual(outcome.usage, { inputTokens: 11, outputTokens: 3, cost: 0 });
  assert.ok(mcpMethods.includes("tools/list"));
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.authorization, "Bearer local-test-key");
  assert.equal(request.body.model, "fixture-model");
  assert.match(JSON.stringify(request.body.messages), /Unique test context[\s\S]*Unique test skill|Unique test skill[\s\S]*Unique test context/);
  const toolNames = (request.body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name);
  assert.ok(toolNames.includes("ls"));
  assert.ok(toolNames.includes("mcp__fixture__visible"));
  assert.ok(!toolNames.includes("mcp__fixture__blocked"));
  assert.ok(!toolNames.includes("grep"));
  assert.deepEqual(await readdir(cfg.runtimeDir), []);
});
