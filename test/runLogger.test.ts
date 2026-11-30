import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RunLogger } from "../src/runLogger.js";
import type { RunOutcome } from "../src/types.js";

const timestamp = "2026-11-27T12:00:00.000Z";
const outcome: RunOutcome = { runId: "run-1", status: "done", result: { answer: 42 }, durationMs: 120 };
const event = {
  runId: "run-1",
  enabled: true,
  retentionDays: 14,
  task: "Analyze the attachment",
  files: [{ name: "input.bin", bytes: 3, content: "AAEC", encoding: "base64" }],
  outcome,
};

async function setup(t: TestContext, now = () => new Date(timestamp)) {
  const dir = await mkdtemp(join(tmpdir(), "run-logger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, logger: new RunLogger(dir, now) };
}

test("disabled logging writes nothing", async (t) => {
  const { dir, logger } = await setup(t);
  await logger.record({ ...event, enabled: false });
  assert.deepEqual(await readdir(dir), []);
});

test("records successful runs with attachment metadata", async (t) => {
  const { dir, logger } = await setup(t);
  const name = "2026-11-27/run-1.json";
  const result = { ...outcome, usage: { inputTokens: 10 } };
  await logger.record({ ...event, outcome: result });

  const log = JSON.parse(await logger.read(name));
  assert.deepEqual(log, {
    runId: "run-1",
    timestamp,
    task: "Analyze the attachment",
    files: [{ name: "input.bin", bytes: 3 }],
    status: "done",
    result: { answer: 42 },
    durationMs: 120,
    usage: { inputTokens: 10 },
  });
  const info = await stat(join(dir, name));
  assert.deepEqual(await logger.list(), [{ name, size: info.size, mtime: info.mtime.toISOString() }]);
});

test("records an unsuccessful run's error", async (t) => {
  const { logger } = await setup(t);
  await logger.record({
    ...event,
    outcome: { runId: "run-1", status: "error", error: { code: "timeout", message: "Timed out" }, durationMs: 120 },
  });
  const log = JSON.parse(await logger.read("2026-11-27/run-1.json"));
  assert.deepEqual(log.error, { code: "timeout", message: "Timed out" });
  assert.equal(log.status, "error");
});

test("rejects malformed read paths and run IDs", async (t) => {
  const { logger } = await setup(t);
  for (const name of ["../x", "run-1.json", "2026-11-27/../x.json", "2026-11-27/run-1.txt", "2026-11-27/run-1.json\n"]) {
    await assert.rejects(logger.read(name), /invalid/i);
  }
  await assert.rejects(logger.record({ ...event, runId: "../x" }), /invalid/i);
});

test("prunes logs strictly older than the retention cutoff", async (t) => {
  let now = new Date("2026-11-13T11:59:59Z");
  const { logger } = await setup(t, () => now);
  await logger.record({ ...event, runId: "old" });
  now = new Date("2026-11-13T12:00:00Z");
  await logger.record({ ...event, runId: "boundary" });
  now = new Date(timestamp);
  await logger.record({ ...event, retentionDays: 30 });
  assert.equal(await logger.prune(14), 1);
  assert.deepEqual((await logger.list()).map(({ name }) => name).sort(), [
    "2026-11-13/boundary.json",
    "2026-11-27/run-1.json",
  ]);
});

test("enabled records apply the configured retention", async (t) => {
  let now = new Date("2026-11-25T12:00:00Z");
  const { logger } = await setup(t, () => now);
  await logger.record({ ...event, runId: "old" });
  now = new Date(timestamp);
  await logger.record({ ...event, retentionDays: 1 });
  assert.deepEqual((await logger.list()).map(({ name }) => name), ["2026-11-27/run-1.json"]);
});

test("redacts credentials in tasks, result keys and nested result values", async (t) => {
  const { logger } = await setup(t);
  const envKey = 'crewroute-"test"';
  const modelKey = "snapshot-model-key";
  const previous = process.env.CREWROUTE_API_KEY;
  process.env.CREWROUTE_API_KEY = envKey;
  t.after(() => {
    if (previous === undefined) delete process.env.CREWROUTE_API_KEY;
    else process.env.CREWROUTE_API_KEY = previous;
  });

  await logger.record({
    ...event,
    task: `prefix ${envKey} suffix`,
    secrets: [modelKey],
    outcome: { ...outcome, result: { [envKey]: [`echo ${envKey}`, modelKey] } },
  });
  const log = JSON.parse(await logger.read("2026-11-27/run-1.json"));
  assert.equal(log.task, "prefix *** suffix");
  assert.deepEqual(log.result, { "***": ["echo ***", "***"] });
});

test("redacted keys preserve all fields and leave existing keys intact", async (t) => {
  const { logger } = await setup(t);
  const firstKey = "first-model-credential";
  const secondKey = "second-model-credential";
  await logger.record({
    ...event,
    secrets: [firstKey, secondKey],
    outcome: {
      ...outcome,
      result: { nested: { [firstKey]: "first", [secondKey]: "second", "***": "literal", "***#2": "literal suffix" } },
      usage: { [firstKey]: 3, [secondKey]: 5 },
    },
  });

  const json = await logger.read("2026-11-27/run-1.json");
  const log = JSON.parse(json);
  assert.ok(!json.includes(firstKey));
  assert.ok(!json.includes(secondKey));
  assert.deepEqual(log.result.nested, { "***#3": "first", "***#4": "second", "***": "literal", "***#2": "literal suffix" });
  assert.deepEqual(log.usage, { "***": 3, "***#2": 5 });
});
