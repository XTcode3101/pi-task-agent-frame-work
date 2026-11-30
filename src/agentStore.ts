import { readFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Type, type Static } from "typebox";
import defaultConfig from "../agent/config.json" with { type: "json" };
import { BUILTIN_TOOLS } from "./builtinTools.js";
import { compileSchema } from "./outputSchema.js";

const namePattern = "^[a-z0-9][a-z0-9-]{0,62}$";
const promptPattern = "^[A-Za-z0-9._-]+\\.md$";
const hookName = new RegExp(namePattern);
const promptName = new RegExp(promptPattern);
const stringMap = Type.Record(Type.String(), Type.String());
const positiveInteger = Type.Integer({ minimum: 1 });
const nonemptyString = Type.String({ minLength: 1 });

const mcpServer = Type.Object({
  url: Type.Optional(nonemptyString),
  command: Type.Optional(nonemptyString),
  args: Type.Optional(Type.Array(Type.String())),
  env: Type.Optional(stringMap),
  headers: Type.Optional(stringMap),
  whitelistTools: Type.Optional(Type.Array(Type.String())),
  blacklistTools: Type.Optional(Type.Array(Type.String())),
  timeout: Type.Optional(positiveInteger),
});

const agentConfig = Type.Object({
  model: Type.Optional(Type.String({ pattern: "^[^/]+/.+$" })),
  tools: Type.Array(Type.Union(BUILTIN_TOOLS.map((name) => Type.Literal(name)))),
  extensions: Type.Array(Type.String({ pattern: namePattern })),
  mcp: Type.Object({ mcpServers: Type.Record(Type.String(), mcpServer) }),
  outputSchema: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  logging: Type.Object({ enabled: Type.Boolean(), retentionDays: positiveInteger }),
  timeoutMs: positiveInteger,
  maxConcurrentRuns: positiveInteger,
});
const bundleSchema = Type.Object({
  config: agentConfig,
  models: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  prompts: Type.Record(Type.String(), Type.String()),
  skills: Type.Record(Type.String(), Type.String()),
  hooks: Type.Record(Type.String(), Type.String()),
});

export type McpServerDef = Static<typeof mcpServer>;
export type AgentConfig = Omit<Static<typeof agentConfig>, "tools"> & { tools: string[] };

export interface AgentBundle {
  config: AgentConfig;
  models?: Record<string, unknown>;
  prompts: Record<string, string>;
  skills: Record<string, string>;
  hooks: Record<string, string>;
}

interface ValidationOptions {
  allowExtensionCode: boolean;
}

interface PiModels {
  providers: Record<string, { apiKey?: string; models?: Array<{ id: string }> }>;
}

const ajv = new Ajv({ allErrors: true, ownProperties: true });
const validateShape = ajv.compile(bundleSchema);
const piEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
const piSchema = JSON.parse(readFileSync(new URL("../schemas/models.schema.json", piEntry), "utf8"));
const validatePiModels = new Ajv2020({ allErrors: true, ownProperties: true, strict: false }).compile<PiModels>(piSchema);

export class AgentValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super("Invalid agent bundle");
    this.name = "AgentValidationError";
  }
}

export function validateBundle(bundle: AgentBundle, { allowExtensionCode }: ValidationOptions): string[] {
  if (!validateShape(bundle)) {
    return validateShape.errors!.map(({ instancePath, message }) =>
      [instancePath.slice(1).replaceAll("/", ".") || "bundle", message].join(" "));
  }

  const errors: string[] = [];
  const { config, models, prompts, skills, hooks } = bundle;
  for (const [field, entries, pattern] of [
    ["prompts", prompts, promptName],
    ["skills", skills, hookName],
    ["hooks", hooks, hookName],
  ] as const) {
    if (Object.keys(entries).some((name) => !pattern.test(name))) {
      errors.push(`${field} contains an invalid filename`);
    }
  }

  for (const server of Object.values(config.mcp.mcpServers)) {
    if (server.command && !allowExtensionCode) errors.push("MCP stdio requires ALLOW_EXTENSION_CODE=1");
    if (Boolean(server.command) === Boolean(server.url)) {
      errors.push("Each MCP server must specify exactly one of command or url");
    } else if (server.url && !URL.canParse(server.url)) {
      errors.push("MCP server URL is invalid");
    } else if (server.url && !["http:", "https:"].includes(new URL(server.url).protocol)) {
      errors.push("MCP server URL must use HTTP or HTTPS");
    }
  }
  if (!allowExtensionCode && (Object.keys(hooks).length > 0 || config.extensions.length > 0)) {
    errors.push("Agent hooks require ALLOW_EXTENSION_CODE=1");
  }

  if (config.outputSchema && !compileSchema(config.outputSchema).ok) {
    errors.push("config.outputSchema is not a compilable synchronous JSON Schema");
  }

  if (models && !validatePiModels(models)) {
    errors.push("models.json does not match the Pi models schema");
  } else if (models && config.model) {
    const slash = config.model.indexOf("/");
    const provider = config.model.slice(0, slash);
    const id = config.model.slice(slash + 1);
    if (!Object.hasOwn(models.providers, provider) || !models.providers[provider].models?.some((model) => model.id === id)) {
      errors.push("config.model must identify a provider and model listed in models.json");
    }
  }

  return errors;
}

function providers(models: Record<string, unknown> | undefined): PiModels["providers"] {
  return models && validatePiModels(models) ? models.providers : {};
}

export function redactBundle(bundle: AgentBundle): AgentBundle {
  const copy = structuredClone(bundle);
  const definitions = copy.models?.providers;
  if (!definitions || typeof definitions !== "object") return copy;

  for (const provider of Object.values(definitions)) {
    if (!provider || typeof provider !== "object" || !("apiKey" in provider)) continue;
    const key = provider.apiKey;
    if (typeof key === "string" && !key.startsWith("$") && !key.startsWith("!")) provider.apiKey = "***";
  }
  return copy;
}

const pending = new Map<string, Promise<unknown>>();

function withStore<T>(dir: string, operation: (dir: string) => Promise<T>): Promise<T> {
  const absolute = resolve(dir);
  const key = process.platform === "win32" ? absolute.toLowerCase() : absolute;
  const ready = pending.get(key)?.catch(() => {});
  const result = Promise.resolve(ready).then(() => operation(absolute));
  pending.set(key, result);
  return result.finally(() => {
    if (pending.get(key) === result) pending.delete(key);
  });
}

async function optional<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function recoverStore(dir: string): Promise<boolean> {
  if (await optional(stat(dir))) return true;
  return (await optional(rename(`${dir}.old`, dir).then(() => true))) ?? false;
}

async function readTexts(dir: string, pattern: RegExp, suffix = ""): Promise<Record<string, string>> {
  const entries = await optional(readdir(dir, { withFileTypes: true })) ?? [];
  return Object.fromEntries(await Promise.all(entries.flatMap((entry) => {
    const name = entry.name;
    const key = name.slice(0, name.length - suffix.length);
    if (!entry.isFile() || !name.endsWith(suffix) || !pattern.test(key)) return [];
    return [readFile(join(dir, name), "utf8").then((text) => [key, text])];
  })));
}

async function readSkills(dir: string): Promise<Record<string, string>> {
  const entries = await optional(readdir(dir, { withFileTypes: true })) ?? [];
  const skills: Array<[string, string]> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !hookName.test(entry.name)) continue;
    const path = join(dir, entry.name, "SKILL.md");
    if ((await optional(lstat(path)))?.isFile()) {
      skills.push([entry.name, await readFile(path, "utf8")]);
    }
  }
  return Object.fromEntries(skills);
}

async function readStore(dir: string): Promise<AgentBundle> {
  const [config, models, prompts, skills, hooks] = await Promise.all([
    optional(readFile(join(dir, "config.json"), "utf8")),
    optional(readFile(join(dir, "models.json"), "utf8")),
    readTexts(join(dir, "prompts"), promptName),
    readSkills(join(dir, "skills")),
    readTexts(join(dir, "hooks"), hookName, ".ts"),
  ]);
  return {
    config: config === undefined ? structuredClone(defaultConfig) : JSON.parse(config),
    ...(models === undefined ? {} : { models: JSON.parse(models) }),
    prompts,
    skills,
    hooks,
  };
}

export function loadAgent(dir: string): Promise<AgentBundle> {
  return withStore(dir, async (absolute) => {
    await recoverStore(absolute);
    return readStore(absolute);
  });
}

async function writeBundle(dir: string, bundle: AgentBundle): Promise<void> {
  const files: Array<[string, string]> = [
    ["config.json", JSON.stringify(bundle.config, null, 2) + "\n"],
    ...Object.entries(bundle.prompts).map(([name, text]): [string, string] => [`prompts/${name}`, text]),
    ...Object.entries(bundle.skills).map(([name, text]): [string, string] => [`skills/${name}/SKILL.md`, text]),
    ...Object.entries(bundle.hooks).map(([name, text]): [string, string] => [`hooks/${name}.ts`, text]),
  ];
  if (bundle.models) files.push(["models.json", JSON.stringify(bundle.models, null, 2) + "\n"]);
  for (const [name, text] of files) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  }
}

async function restoreModelKeys(dir: string, bundle: AgentBundle): Promise<void> {
  const masked = Object.entries(providers(bundle.models)).filter(([, provider]) => provider.apiKey === "***");
  if (!masked.length) return;

  const models = await optional(readFile(join(dir, "models.json"), "utf8"));
  const previous = providers(models === undefined ? undefined : JSON.parse(models));
  for (const [name, provider] of masked) {
    const key = Object.hasOwn(previous, name) ? previous[name].apiKey : undefined;
    if (!key || key === "***") throw new AgentValidationError(["models.json has a redacted key without a stored value"]);
    provider.apiKey = key;
  }
}

export async function saveAgent(dir: string, bundle: AgentBundle, opts: ValidationOptions): Promise<void> {
  const snapshot = structuredClone(bundle);
  const errors = validateBundle(snapshot, opts);
  if (errors.length) throw new AgentValidationError(errors);

  await withStore(dir, async (absolute) => {
    const hasCurrent = await recoverStore(absolute);
    await restoreModelKeys(absolute, snapshot);
    const backup = `${absolute}.old`;
    await mkdir(dirname(absolute), { recursive: true });
    const temporary = await mkdtemp(`${absolute}.tmp-`);
    try {
      await writeBundle(temporary, snapshot);
      if (hasCurrent) {
        await rm(backup, { recursive: true, force: true });
        await rename(absolute, backup);
      }
      try {
        await rename(temporary, absolute);
      } catch (error) {
        if (hasCurrent) {
          try {
            await rename(backup, absolute);
          } catch (rollbackError) {
            throw new AggregateError([error, rollbackError], "Agent store update and rollback both failed");
          }
        }
        throw error;
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
    if (hasCurrent) await rm(backup, { recursive: true, force: true });
  });
}
