import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  DefaultResourceLoader,
  loadSkillsFromDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type McpExtensionOptions,
} from "@earendil-works/pi-coding-agent";
import type { AgentBundle } from "./agentStore.js";
import { BUILTIN_TOOLS } from "./builtinTools.js";
import { getBlegalModel } from "./model.js";
import type { RunWorkspace } from "./runWorkspace.js";
import type { RunUsage } from "./types.js";

export interface AgentSessionLike {
  prompt(text: string): Promise<void>;
  subscribe(fn: (event: unknown) => void): () => void;
  abort(): Promise<void>;
  dispose(): void | Promise<void>;
  lastAssistantText(): string;
  getUsage?(): RunUsage | undefined;
  logSecrets?: readonly string[];
}

export type SessionFactory = (args: {
  bundle: AgentBundle;
  ws: RunWorkspace;
  extraExtensions: ExtensionFactory[];
  signal?: AbortSignal;
}) => Promise<AgentSessionLike>;

type McpSnapshot = ReturnType<NonNullable<McpExtensionOptions["loadConfig"]>>;
type McpCredentials = NonNullable<McpExtensionOptions["credentials"]>;

function snapshotMcp(bundle: AgentBundle, dir: string): McpSnapshot {
  const servers = Object.entries(bundle.config.mcp.mcpServers).map(([name, server]): McpSnapshot["servers"][number] => {
    const toolExposure: Record<string, "direct" | "hidden"> = Object.fromEntries([
      ...(server.whitelistTools ?? []).map((tool) => [tool, "direct"]),
      ...(server.blacklistTools ?? []).map((tool) => [tool, "hidden"]),
    ]);
    const options = {
      exposure: server.whitelistTools?.length ? "hidden" as const : "direct" as const,
      toolExposure,
      timeout: server.timeout,
    };
    const config = server.command
      ? { type: "stdio" as const, command: server.command, args: server.args, env: server.env, ...options }
      : { type: "http" as const, url: server.url!, headers: server.headers, ...options };
    return { name, config, source: join(dir, "mcp.json"), scope: "extension" };
  });
  return { servers, errors: [], autoEnableCodemode: false };
}

async function createMcpCredentials(): Promise<McpCredentials> {
  // Pi 1.6 does not export these constructors. Supply an in-memory store to avoid its
  // default connection to the user's global MCP OAuth credentials.
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const [oauth, storage] = await Promise.all([
    import(new URL("./extensions/mcp/oauth.js", entry).href),
    import(new URL("./core/auth-storage.js", entry).href),
  ]);
  return new oauth.McpOAuthCredentialStore(new storage.InMemoryAuthStorageBackend()) as McpCredentials;
}

async function createModel(bundle: AgentBundle, ws: RunWorkspace, agentDir: string, signal?: AbortSignal) {
  const modelsPath = bundle.models ? join(ws.dir, "models.json") : null;
  if (modelsPath) {
    await writeFile(modelsPath, JSON.stringify(bundle.models), { encoding: "utf8", flag: "wx", mode: 0o600 });
  }

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath,
    refreshOnCreate: false,
    signal,
  });

  const selected = bundle.config.model;
  const slash = selected?.indexOf("/") ?? -1;
  const provider = slash < 0 ? undefined : selected?.slice(0, slash);
  const id = slash < 0 ? undefined : selected?.slice(slash + 1);
  if (!bundle.models && (!provider || provider === "crewroute")) {
    const configured = await getBlegalModel({ modelId: id, runtime: modelRuntime });
    return { ...configured, logSecrets: [process.env.CREWROUTE_API_KEY?.trim() ?? ""] };
  }

  let model = provider && id ? modelRuntime.getModel(provider, id) : undefined;
  const providers = bundle.models?.providers;
  if (!selected && providers && typeof providers === "object") {
    for (const [providerId, config] of Object.entries(providers)) {
      const firstId = config?.models?.[0]?.id;
      if (typeof firstId === "string") model = modelRuntime.getModel(providerId, firstId);
      if (model) break;
    }
  }
  if (!model) throw new Error("No configured model is available");

  // Resolve command-backed credentials through Pi so their value can also be redacted in run logs.
  const providerConfig = providers && typeof providers === "object" && Object.hasOwn(providers, model.provider)
    ? (providers as Record<string, { apiKey?: string }>)[model.provider]
    : undefined;
  const auth = providerConfig?.apiKey?.startsWith("!") ? await modelRuntime.getAuth(model, { signal }) : undefined;
  return { model, modelRuntime, logSecrets: auth?.auth.apiKey ? [auth.auth.apiKey] : [] };
}

async function shutdown(session: AgentSession): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 5_000); }),
    ]);
  } finally {
    clearTimeout(timer);
    session.dispose();
  }
}

export const createPiSession: SessionFactory = async ({ bundle, ws, extraExtensions, signal }) => {
  signal?.throwIfAborted();
  const agentDir = join(ws.dir, "pi");
  await mkdir(agentDir);
  const settingsManager = SettingsManager.inMemory();
  const factories = [...extraExtensions];
  if (bundle.config.tools.includes("codemode")) {
    factories.push(createCodemodeExtension({ mode: "on" }));
  }
  const mcp = snapshotMcp(bundle, agentDir);
  if (mcp.servers.length) {
    factories.push(createMcpExtension({
      loadConfig: () => mcp,
      credentials: await createMcpCredentials(),
      logPath: join(agentDir, "mcp.log"),
    }));
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd: ws.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    additionalExtensionPaths: ws.extensionPaths,
    extensionFactories: factories,
    skillsOverride: () => loadSkillsFromDir({ dir: ws.skillsDir, source: "agent" }),
    agentsFilesOverride: () => ({
      agentsFiles: Object.entries(bundle.prompts).map(([name, content]) => ({
        path: join(ws.dir, "prompts", name),
        content,
      })),
    }),
  });
  const { model, modelRuntime, logSecrets } = await createModel(bundle, ws, agentDir, signal);
  signal?.throwIfAborted();
  await resourceLoader.reload();
  const extensions = resourceLoader.getExtensions();
  if (extensions.errors.length) throw new Error("An agent extension could not be loaded");
  signal?.throwIfAborted();

  const builtins = new Set<string>(BUILTIN_TOOLS);
  const tools = new Set(bundle.config.tools);
  for (const extension of extensions.extensions) {
    for (const name of extension.tools.keys()) if (!builtins.has(name)) tools.add(name);
  }
  if (mcp.servers.length) tools.add("mcp__*");
  const { session } = await createAgentSession({
    cwd: ws.cwd,
    agentDir,
    model,
    modelRuntime,
    sessionManager: SessionManager.inMemory(ws.cwd),
    settingsManager,
    resourceLoader,
    tools: [...tools],
  });

  try {
    signal?.throwIfAborted();
    await session.bindExtensions({});
    signal?.throwIfAborted();
  } catch (error) {
    await shutdown(session);
    throw error;
  }

  return {
    async prompt(text) {
      await session.prompt(text);
      const lastAssistant = session.messages.findLast((message) => message.role === "assistant");
      if (lastAssistant?.role === "assistant" && ["error", "aborted"].includes(lastAssistant.stopReason)) {
        throw new Error("The model did not complete its response");
      }
    },
    subscribe(fn) { return session.subscribe(fn); },
    abort() { return session.abort(); },
    dispose() { return shutdown(session); },
    lastAssistantText() { return session.getLastAssistantText() ?? ""; },
    getUsage() {
      const { tokens, cost } = session.getSessionStats();
      if (!tokens.total && !cost) return undefined;
      return {
        inputTokens: tokens.input + tokens.cacheRead + tokens.cacheWrite,
        outputTokens: tokens.output,
        ...(Number.isFinite(cost) ? { cost } : {}),
      };
    },
    logSecrets,
  };
};
