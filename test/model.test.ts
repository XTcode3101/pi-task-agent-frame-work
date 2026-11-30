import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getBlegalModel } from "../src/model.js";

test("getBlegalModel registers the configured CrewRoute model in the supplied runtime", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-model-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });

  const { model, modelRuntime } = await getBlegalModel({
    apiKey: "test-key",
    baseUrl: "https://example.invalid/v1",
    modelId: "test-model",
    runtime,
  });

  assert.equal(modelRuntime, runtime);
  assert.deepEqual(model, runtime.getModel("crewroute", "test-model"));
  assert.equal(model.baseUrl, "https://example.invalid/v1");
});
