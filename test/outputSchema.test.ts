import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ExtensionAPI,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  compileSchema,
  createSubmitResultExtension,
  type SubmitSink,
} from "../src/outputSchema.js";

const schema = {
  type: "object",
  properties: { count: { type: "integer" } },
  required: ["count"],
  additionalProperties: false,
};

async function setup() {
  const sink: SubmitSink = {
    hasAccepted() {
      return this.accepted !== undefined;
    },
  };
  const tools: (Pick<ToolDefinition, "name" | "parameters"> & {
    execute(value: unknown): ReturnType<ToolDefinition["execute"]>;
  })[] = [];
  const api: Pick<ExtensionAPI, "registerTool"> = {
    registerTool(tool) {
      tools.push({
        name: tool.name,
        parameters: tool.parameters,
        execute: (value) =>
          tool.execute("call", value as never, undefined, undefined, {} as ExtensionToolContext),
      });
    },
  };
  await createSubmitResultExtension(schema, sink)(api as ExtensionAPI);
  assert.equal(tools.length, 1);
  const [tool] = tools;
  return { tool, sink, execute: tool.execute };
}

test("compiles a JSON schema and returns validation errors", () => {
  const compiled = compileSchema(schema);
  assert.equal(compiled.ok, true);
  assert.deepEqual(compiled.validate({ count: 1 }), []);
  assert.match(compiled.validate({ count: "one" }).join("\n"), /count.*integer/);
});

test("reports a schema that Ajv cannot compile", () => {
  const compiled = compileSchema({ type: "not-a-json-schema-type" });
  assert.equal(compiled.ok, false);
  assert.match(compiled.error, /type/);
});

test("rejects asynchronous schemas for synchronous result validation", () => {
  const compiled = compileSchema({ ...schema, $async: true });
  assert.equal(compiled.ok, false);
  assert.match(compiled.error, /asynchronous/i);
});

test("registers submit_result with the configured schema and accepts a valid result", async () => {
  const { tool, sink, execute } = await setup();
  assert.equal(tool.name, "submit_result");
  assert.deepEqual(tool.parameters, schema);
  const value = { count: 1 };
  const result = await execute(value);
  assert.ok(!("isError" in result && result.isError));
  assert.deepEqual(sink.accepted, value);
});

test("returns a validation error and leaves the sink open for a valid result", async () => {
  const { sink, execute } = await setup();
  const result = await execute({ count: "one" });
  assert.ok("isError" in result && result.isError === true);
  const [message] = result.content;
  assert.equal(message.type, "text");
  assert.match(message.text, /count.*integer/);
  assert.equal(sink.accepted, undefined);

  await execute({ count: 2 });
  assert.deepEqual(sink.accepted, { count: 2 });
});

test("ignores subsequent submissions after accepting the first valid result", async () => {
  const { sink, execute } = await setup();
  await Promise.all([execute({ count: 1 }), execute({ count: 2 })]);
  const ignored = await execute({ count: "one" });
  assert.ok(!("isError" in ignored && ignored.isError));
  assert.deepEqual(sink.accepted, { count: 1 });
});
