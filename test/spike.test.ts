import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BUILTIN_TOOLS } from "../src/builtinTools.js";

async function createSpikeSession(t: TestContext, tools?: string[], extensionFactories: ExtensionFactory[] = []) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-tool-spike-"));
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory();
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories,
  });

  try {
    await resourceLoader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const model = modelRuntime.getModel("openai", "gpt-4o");
    assert.ok(model, "Pi should provide the GPT-4o model metadata");
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      model,
      modelRuntime,
      settingsManager,
      sessionManager: SessionManager.inMemory(cwd),
      resourceLoader,
      tools,
    });
    t.after(async () => {
      session.dispose();
      await rm(cwd, { recursive: true, force: true });
    });
    return session;
  } catch (error) {
    await rm(cwd, { recursive: true, force: true });
    throw error;
  }
}

function registerSpikeTool(name: string): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name,
      label: name,
      description: "Identifies the extension registered for this test session.",
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: "text", text: name }], details: {} };
      },
    });
  };
}

test("concurrent Pi sessions own their tool selections and extension registrations", async (t) => {
  const [sessionA, sessionB] = await Promise.all([
    createSpikeSession(t, ["read", "tool_a"], [registerSpikeTool("tool_a")]),
    createSpikeSession(t, ["ls", "tool_b"], [registerSpikeTool("tool_b")]),
  ]);

  assert.deepEqual(sessionA.getActiveToolNames().sort(), ["read", "tool_a"]);
  assert.deepEqual(sessionB.getActiveToolNames().sort(), ["ls", "tool_b"]);
  assert.ok(!sessionA.getAllTools().some(({ name }) => name === "tool_b"));
  assert.ok(!sessionB.getAllTools().some(({ name }) => name === "tool_a"));
});

test("the Pi session exposes the supported builtin tool inventory", async (t) => {
  const session = await createSpikeSession(t, undefined, [createCodemodeExtension({ mode: "on" })]);
  const names = session.getAllTools().map(({ name }) => name).sort();
  t.diagnostic(`Pi tools: ${names.join(", ")}`);
  assert.deepEqual(names, [...BUILTIN_TOOLS].sort());
});
