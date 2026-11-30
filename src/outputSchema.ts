import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Ajv } from "ajv";
import { Type } from "typebox";

export interface SubmitSink {
  accepted?: unknown;
  hasAccepted(): boolean;
}

export function compileSchema(
  schema: Record<string, unknown>,
): { ok: true; validate(value: unknown): string[] } | { ok: false; error: string } {
  try {
    const ajv = new Ajv({ allErrors: true, ownProperties: true });
    const validate = ajv.compile(schema);
    if ("$async" in validate && validate.$async) {
      return { ok: false, error: "Asynchronous output schemas are unsupported." };
    }
    return {
      ok: true,
      validate(value) {
        if (validate(value)) return [];
        return (validate.errors ?? []).map(
          (error) => `${error.instancePath || "/"} ${error.message}`,
        );
      },
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export function createSubmitResultExtension(
  schema: Record<string, unknown>,
  sink: SubmitSink,
): ExtensionFactory {
  const compiled = compileSchema(schema);
  if (!compiled.ok) throw new Error(compiled.error);

  return (pi) => {
    pi.registerTool({
      name: "submit_result",
      label: "Submit result",
      description: "Submit the final result according to the configured schema.",
      parameters: Type.Unsafe(schema),
      async execute(_toolCallId, value) {
        if (sink.hasAccepted()) {
          return {
            content: [{ type: "text", text: "A result has already been accepted." }],
            details: undefined,
          };
        }

        const errors = compiled.validate(value);
        if (errors.length > 0) {
          return {
            content: [{ type: "text", text: errors.join("\n") }],
            details: undefined,
            isError: true,
          };
        }

        sink.accepted = value;
        return {
          content: [{ type: "text", text: "Result accepted." }],
          details: undefined,
        };
      },
    });
  };
}
