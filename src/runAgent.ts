import { randomUUID } from "node:crypto";
import { loadAgent, validateBundle, type AgentBundle } from "./agentStore.js";
import type { ServerConfig } from "./config.js";
import { createSubmitResultExtension, type SubmitSink } from "./outputSchema.js";
import { createRunWorkspace, type RunWorkspace } from "./runWorkspace.js";
import type { RunLogger } from "./runLogger.js";
import type { AgentSessionLike, SessionFactory } from "./sessionFactory.js";
import type { RunErrorCode, RunInput, RunOutcome, RunUsage } from "./types.js";

export interface RunDeps {
  cfg: ServerConfig;
  createSession: SessionFactory;
  log?: RunLogger;
}

type Completion =
  | { status: "done"; result: unknown }
  | { status: "error"; error: NonNullable<RunOutcome["error"]> };

const errors: Record<RunErrorCode, string> = {
  aborted: "Run was cancelled",
  timeout: "Run exceeded its time limit",
  schema: "The agent did not submit a valid result after one retry",
  internal: "Agent run failed",
};

function failure(code: RunErrorCode): Completion {
  return { status: "error", error: { code, message: errors[code] } };
}

function modelKeyReferences(bundle: AgentBundle): string[] {
  const providers = bundle.models?.providers;
  if (!providers || typeof providers !== "object") return [];
  return Object.values(providers).flatMap((provider) =>
    provider && typeof provider.apiKey === "string" ? [provider.apiKey] : []);
}

function modelLogSecrets(keys: string[]): string[] {
  return keys.flatMap((key) => {
    if (key.startsWith("!")) return [];
    let missing = false;
    const resolved = key.replace(/\$\$|\$!|\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g,
      (reference, braced: string | undefined, plain: string | undefined) => {
        if (reference === "$$" || reference === "$!") return reference[1];
        const value = process.env[braced ?? plain ?? ""];
        if (!value) missing = true;
        return value ?? "";
      });
    return missing || key === resolved ? [key] : [key, resolved];
  });
}

function hasCommandReferences(bundle: AgentBundle, modelKeys: string[]): boolean {
  const mcpHeaders = Object.values(bundle.config.mcp.mcpServers).flatMap((server) => Object.values(server.headers ?? {}));
  const providers = bundle.models?.providers;
  const modelHeaders: unknown[] = [];
  if (providers && typeof providers === "object") {
    for (const provider of Object.values(providers)) {
      for (const entry of [provider, ...(Array.isArray(provider.models) ? provider.models : [])]) {
        if (entry?.headers && typeof entry.headers === "object") {
          modelHeaders.push(...Object.values(entry.headers));
        }
      }
    }
  }
  return [...modelKeys, ...mcpHeaders, ...modelHeaders].some((value) => typeof value === "string" && value.startsWith("!"));
}

const TEARDOWN_GRACE_MS = 5_000;

async function waitForTeardown(operation: void | Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      operation,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, TEARDOWN_GRACE_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function disposeSession(
  session: AgentSessionLike | undefined,
  abort: boolean,
  captureUsage?: (usage: RunUsage | undefined) => void,
): Promise<void> {
  if (!session) return;
  try {
    if (abort) await waitForTeardown(session.abort());
  } finally {
    if (captureUsage) {
      try {
        captureUsage(session.getUsage?.());
      } catch {
        // Usage collection is optional and must not interrupt teardown.
      }
    }
    await waitForTeardown(session.dispose());
  }
}

export async function runAgent(input: RunInput & { signal?: AbortSignal }, deps: RunDeps): Promise<RunOutcome> {
  const runId = randomUUID();
  const started = performance.now();
  const { cfg } = deps;
  const files = input.files.map((file) => ({ ...file }));
  const { task, signal } = input;
  const controller = new AbortController();
  const stopped = Promise.withResolvers<Completion>();
  let stop: Completion | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let bundle: AgentBundle | undefined;
  let ws: RunWorkspace | undefined;
  let session: AgentSessionLike | undefined;
  let creatingSession: Promise<AgentSessionLike> | undefined;
  let modelSecrets: string[] = [];
  let usage: RunUsage | undefined;
  let closed = false;

  function finish(completion: Completion) {
    if (closed || stop) return;
    stop = completion;
    controller.abort();
    stopped.resolve(completion);
  }

  const cancel = () => finish(failure("aborted"));
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });

  async function execute(): Promise<Completion> {
    if (stop) return stop;
    bundle = await loadAgent(cfg.agentDir);
    if (stop) return stop;
    const keys = modelKeyReferences(bundle);
    modelSecrets = modelLogSecrets(keys);
    if (validateBundle(bundle, cfg).length) return failure("internal");
    if (!cfg.allowExtensionCode && hasCommandReferences(bundle, keys)) return failure("internal");
    timer = setTimeout(() => finish(failure("timeout")), Math.min(bundle.config.timeoutMs, 2_147_483_647));

    ws = await createRunWorkspace(cfg.runtimeDir, runId, bundle, files);
    if (stop) return stop;

    const schema = bundle.config.outputSchema;
    let accepted: unknown;
    const sink: SubmitSink = {
      get accepted() { return accepted; },
      set accepted(value) {
        if (closed || stop) return;
        accepted = value;
        finish({ status: "done", result: value });
      },
      hasAccepted() { return closed || stop !== undefined; },
    };
    const extraExtensions = schema ? [createSubmitResultExtension(schema, sink)] : [];
    creatingSession = deps.createSession({ bundle, ws, extraExtensions, signal: controller.signal });
    const initialized = await Promise.race([creatingSession, stopped.promise]);
    if ("status" in initialized) return initialized;
    session = initialized;
    if (stop) return stop;

    const attachmentList = files.map(({ name }) => `- input/${name}`).join("\n");
    const prompt = attachmentList ? `${task}\n\nAttached files:\n${attachmentList}` : task;
    const promptSession = async (text: string) => initialized.prompt(text);
    await Promise.race([promptSession(prompt), stopped.promise]);
    if (stop) return stop;
    if (!schema) return { status: "done", result: session.lastAssistantText() };

    await Promise.race([
      promptSession("Submit the final result using submit_result. It must satisfy the configured schema."),
      stopped.promise,
    ]);
    return stop ?? failure("schema");
  }

  let completion: Completion;
  try {
    completion = await execute();
  } catch {
    completion = stop ?? failure("internal");
  } finally {
    closed = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }

  if (!session && creatingSession && stop && ws) {
    // Give initialization time to release workspace files while returning the outcome promptly.
    // A session that arrives after the grace period still needs to be disposed.
    const workspace = ws;
    const disposeLateSession = creatingSession.then((lateSession) => disposeSession(lateSession, true), () => {});
    void waitForTeardown(disposeLateSession)
      .finally(() => workspace.cleanup()).catch(() => {});
  } else {
    try {
      try {
        await disposeSession(session, stop !== undefined, (reported) => { usage = reported; });
      } finally {
        await ws?.cleanup();
      }
    } catch {
      if (completion.status === "done" && !stop) completion = failure("internal");
    }
  }

  const outcome: RunOutcome = {
    runId,
    ...completion,
    durationMs: Math.round(performance.now() - started),
    ...(usage ? { usage } : {}),
  };
  const logging = bundle?.config?.logging;
  if (deps.log && logging) {
    try {
      await deps.log.record({
        runId,
        enabled: logging.enabled,
        retentionDays: logging.retentionDays,
        task,
        files: files.map(({ name, content, encoding }) => ({ name, bytes: Buffer.byteLength(content, encoding ?? "utf8") })),
        outcome,
        secrets: [cfg.apiToken, cfg.adminToken, ...modelSecrets, ...(session?.logSecrets ?? [])],
      });
    } catch {
      // A logging failure must not change the completed run.
    }
  }
  return outcome;
}
