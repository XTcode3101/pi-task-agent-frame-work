import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentBundle } from "../src/agentStore.js";
import { createRunWorkspace } from "../src/runWorkspace.js";

const bundle: AgentBundle = {
  config: {
    tools: ["read"],
    extensions: ["active"],
    mcp: { mcpServers: {} },
    logging: { enabled: false, retentionDays: 14 },
    timeoutMs: 1000,
    maxConcurrentRuns: 2,
  },
  prompts: {},
  skills: { extract: "extract skill" },
  hooks: { active: "active hook", inactive: "inactive hook" },
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-run-workspace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, baseDir: join(root, "runtime") };
}

test("rejects invalid run IDs and file payloads before creating any directories", async (t) => {
  const { root, baseDir } = await fixture(t);
  for (const id of ["../escape", "run/child", "run\\child", ".", "NUL", "run\n"]) {
    await assert.rejects(createRunWorkspace(baseDir, id, bundle, []), /runId/);
  }
  for (const name of ["../x", ".env", "a/b.txt"]) {
    await assert.rejects(createRunWorkspace(baseDir, "run-1", bundle, [{ name, content: "" }]), /name/);
  }
  await assert.rejects(createRunWorkspace(baseDir, "run-1", bundle, [
    { name: "x", content: "" }, { name: "x", content: "" },
  ]), /name/);
  await assert.rejects(createRunWorkspace(baseDir, "run-1", bundle, [
    { name: "x", content: "%%%", encoding: "base64" },
  ]), /base64/);
  assert.deepEqual(await readdir(root), []);
});

test("rejects traversal through skill and enabled hook names before writing", async (t) => {
  const { root, baseDir } = await fixture(t);
  const badSkill = { ...bundle, skills: { "../escape": "bad" } };
  const badHook = { ...bundle, config: { ...bundle.config, extensions: ["../escape"] } };
  await assert.rejects(createRunWorkspace(baseDir, "run-1", badSkill, []), /skill/i);
  await assert.rejects(createRunWorkspace(baseDir, "run-1", badHook, []), /extension/i);
  assert.deepEqual(await readdir(root), []);
});

test("materializes inputs, skills and enabled hooks in a run directory", async (t) => {
  const { baseDir } = await fixture(t);
  const ws = await createRunWorkspace(baseDir, "run-1", bundle, [
    { name: "text.txt", content: "Bóc tách" },
    { name: "bytes.bin", content: "AP+A", encoding: "base64" },
  ]);

  assert.equal(ws.dir, join(baseDir, "run-1"));
  assert.equal(ws.cwd, join(ws.dir, "work"));
  assert.equal(ws.skillsDir, join(ws.dir, "skills"));
  assert.equal(await readFile(join(ws.cwd, "input", "text.txt"), "utf8"), "Bóc tách");
  assert.deepEqual(await readFile(join(ws.cwd, "input", "bytes.bin")), Buffer.from([0, 255, 128]));
  assert.equal(await readFile(join(ws.skillsDir, "extract", "SKILL.md"), "utf8"), "extract skill");
  assert.deepEqual(ws.extensionPaths, [join(ws.dir, "extensions", "active.ts")]);
  assert.equal(await readFile(ws.extensionPaths[0], "utf8"), "active hook");
  assert.deepEqual(await readdir(join(ws.dir, "extensions")), ["active.ts"]);
});

test("exclusive workspace creation and cleanup preserve other runs", async (t) => {
  const { baseDir } = await fixture(t);
  const first = await createRunWorkspace(baseDir, "run-1", bundle, []);
  await assert.rejects(createRunWorkspace(baseDir, "run-1", bundle, []), { code: "EEXIST" });
  const other = await createRunWorkspace(baseDir, "run-2", bundle, []);

  await Promise.all([first.cleanup(), first.cleanup()]);
  assert.deepEqual(await readdir(baseDir), ["run-2"]);
  const replacement = await createRunWorkspace(baseDir, "run-1", bundle, []);

  await first.cleanup();
  assert.deepEqual((await readdir(baseDir)).sort(), ["run-1", "run-2"]);
  await Promise.all([other.cleanup(), replacement.cleanup()]);
  assert.deepEqual(await readdir(baseDir), []);
});
