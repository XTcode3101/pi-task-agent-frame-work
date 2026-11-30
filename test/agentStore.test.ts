import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  AgentValidationError,
  loadAgent,
  redactBundle,
  saveAgent,
  validateBundle,
  type AgentBundle,
} from "../src/agentStore.js";

const disabled = { allowExtensionCode: false };
const enabled = { allowExtensionCode: true };

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-agent-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, dir: join(root, "agent") };
}

function bundle(): AgentBundle {
  return {
    config: {
      tools: ["read"],
      extensions: [],
      mcp: { mcpServers: {} },
      logging: { enabled: false, retentionDays: 14 },
      timeoutMs: 1000,
      maxConcurrentRuns: 2,
    },
    prompts: { "AGENTS.md": "Extract the requested fields." },
    skills: {},
    hooks: {},
  };
}

function modelBundle(key = "example-literal-key") {
  const value = bundle();
  value.config.model = "custom/org/model";
  return {
    ...value,
    models: {
      providers: {
        custom: { baseUrl: "https://example.invalid", api: "openai-completions", apiKey: key, models: [{ id: "org/model" }] },
        env: { apiKey: "$MY_API_KEY" },
        command: { apiKey: "!get-api-key" },
      },
    },
  };
}

const invalidBundles: Array<[string, (value: AgentBundle) => void, RegExp]> = [
  ["unknown tool", (value) => { value.config.tools = ["unknown"]; }, /tools/],
  ["invalid skill name", (value) => { value.skills["../x"] = "content"; }, /skills/],
  ["invalid hook name", (value) => { value.hooks["Bad_Name"] = "content"; }, /hooks/],
  ["invalid configured hook name", (value) => { value.config.extensions = ["../x"]; }, /extensions/],
  ["invalid prompt name", (value) => { value.prompts["../x.md"] = "content"; }, /prompts/],
  ["invalid output schema", (value) => { value.config.outputSchema = { type: "nonsense" }; }, /outputSchema/],
  ["invalid Pi models schema", (value) => { value.models = { providers: { custom: { apiKey: 123 } } }; }, /models.json/],
];

for (const [name, change, expected] of invalidBundles) {
  test(`rejects ${name}`, () => {
    const value = bundle();
    change(value);
    assert.match(validateBundle(value, enabled).join("\n"), expected);
  });
}

test("the configured provider must contain the selected model", () => {
  const value = modelBundle();
  assert.deepEqual(validateBundle(value, disabled), []);
  value.config.model = "other/org/model";
  assert.match(validateBundle(value, disabled).join("\n"), /config\.model/);
  value.config.model = "custom/missing";
  assert.match(validateBundle(value, disabled).join("\n"), /config\.model/);
});

test("disabled extension code rejects stored hooks and MCP stdio", () => {
  const value = bundle();
  value.hooks.example = "export default () => {};";
  value.config.mcp.mcpServers.local = { command: "example" };
  const errors = validateBundle(value, disabled).join("\n");
  assert.match(errors, /hooks/);
  assert.match(errors, /stdio/);
  assert.deepEqual(validateBundle(value, enabled), []);
});

test("an empty store defaults to safe builtin tools", async (t) => {
  const { dir } = await workspace(t);
  await mkdir(dir);
  const value = await loadAgent(dir);
  assert.ok(value.config.tools.includes("read"));
  for (const tool of ["bash", "write", "edit"]) assert.ok(!value.config.tools.includes(tool));
  assert.deepEqual(validateBundle(value, disabled), []);
});

test("save replaces the entire bundle and invalid updates leave old files intact", async (t) => {
  const { root, dir } = await workspace(t);
  const value = modelBundle();
  value.skills.extract = "skill content";
  value.hooks.observe = "export default () => {};";
  value.config.extensions = ["observe"];
  value.config.outputSchema = { type: "object", properties: { total: { type: "number" } } };
  value.config.mcp.mcpServers.remote = { url: "https://example.invalid/mcp" };
  await saveAgent(dir, value, enabled);
  assert.deepEqual(await loadAgent(dir), value);
  assert.equal(await readFile(join(dir, "skills/extract/SKILL.md"), "utf8"), value.skills.extract);
  assert.equal(await readFile(join(dir, "hooks/observe.ts"), "utf8"), value.hooks.observe);
  assert.deepEqual(JSON.parse(await readFile(join(dir, "models.json"), "utf8")), value.models);
  const invalid = structuredClone(value);
  invalid.prompts["../bad.md"] = "invalid";
  await assert.rejects(saveAgent(dir, invalid, enabled), AgentValidationError);
  assert.deepEqual(await loadAgent(dir), value);
  await saveAgent(dir, bundle(), disabled);
  assert.deepEqual(await loadAgent(dir), bundle());
  assert.deepEqual(await readdir(root), ["agent"]);
  assert.deepEqual((await readdir(dir)).sort(), ["config.json", "prompts"]);
});

test("redaction returns a copy, hides literal keys and keeps Pi references", () => {
  const value = modelBundle();
  const redacted = redactBundle(value);
  assert.deepEqual(redacted, modelBundle("***"));
  assert.equal(value.models.providers.custom.apiKey, "example-literal-key");
  redacted.config.tools.push("ls");
  assert.deepEqual(value.config.tools, ["read"]);
});

test("redaction hides a literal key even if another model field is malformed", () => {
  const value = modelBundle();
  value.models.providers.custom.baseUrl = "";
  assert.deepEqual(redactBundle(value).models, {
    providers: {
      ...value.models.providers,
      custom: { ...value.models.providers.custom, apiKey: "***" },
    },
  });
});

test("round-tripping a redacted bundle keeps the existing key for its provider", async (t) => {
  const { dir } = await workspace(t);
  await saveAgent(dir, modelBundle(), disabled);
  const redacted = redactBundle(await loadAgent(dir));
  redacted.prompts["AGENTS.md"] = "Updated";
  await saveAgent(dir, redacted, disabled);
  const expected = modelBundle();
  expected.prompts["AGENTS.md"] = "Updated";
  assert.deepEqual(await loadAgent(dir), expected);
});

test("a redaction marker without an existing key is rejected", async (t) => {
  const { root, dir } = await workspace(t);
  await assert.rejects(saveAgent(dir, modelBundle("***"), disabled), AgentValidationError);
  assert.deepEqual(await readdir(root), []);
});

test("concurrent readers and writers see complete snapshots", async (t) => {
  const { root, dir } = await workspace(t);
  const original = modelBundle();
  await saveAgent(dir, original, disabled);
  const update = modelBundle("updated-key");
  update.prompts["AGENTS.md"] = "First update";
  const redacted = redactBundle(original);
  redacted.prompts["AGENTS.md"] = "Second update";
  const [, between] = await Promise.all([
    saveAgent(dir, update, disabled),
    loadAgent(dir),
    saveAgent(dir, redacted, disabled),
  ]);
  assert.deepEqual(between, update);
  const final = await loadAgent(dir);
  assert.deepEqual(final, { ...update, prompts: redacted.prompts });
  assert.deepEqual(await readdir(root), ["agent"]);
});

test("an interrupted publication can recover the previous on-disk bundle", async (t) => {
  const { root, dir } = await workspace(t);
  await saveAgent(dir, modelBundle(), disabled);
  await rename(dir, `${dir}.old`);
  assert.deepEqual(await loadAgent(dir), modelBundle());
  assert.deepEqual(await readdir(root), ["agent"]);
});

test("an asynchronous output schema cannot replace a stored bundle", async (t) => {
  const { dir } = await workspace(t);
  const original = bundle();
  await saveAgent(dir, original, disabled);
  const invalid = bundle();
  invalid.config.outputSchema = { type: "object", $async: true };
  await assert.rejects(saveAgent(dir, invalid, disabled), AgentValidationError);
  assert.deepEqual(await loadAgent(dir), original);
});
