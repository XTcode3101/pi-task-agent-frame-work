import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AgentBundle } from "./agentStore.js";
import { isSafeRunFileName, parseRunFiles } from "./files.js";
import type { RunFile } from "./types.js";

const RESOURCE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

export interface RunWorkspace {
  dir: string;
  cwd: string;
  skillsDir: string;
  extensionPaths: string[];
  cleanup(): Promise<void>;
}

export async function createRunWorkspace(
  baseDir: string,
  runId: string,
  bundle: AgentBundle,
  files: RunFile[],
): Promise<RunWorkspace> {
  if (typeof runId !== "string" || !isSafeRunFileName(runId) || /[^A-Za-z0-9-]/.test(runId)) {
    throw new Error("runId is not a valid directory name");
  }
  const parsed = parseRunFiles(files);
  if (!parsed.ok) throw new Error(parsed.errors.join("\n"));

  const skills = Object.entries(bundle.skills);
  if (skills.some(([name]) => !RESOURCE_NAME.test(name) || !isSafeRunFileName(name))) {
    throw new Error("Invalid skill name");
  }
  const enabled = [...new Set(bundle.config.extensions)];
  if (enabled.some((name) => !RESOURCE_NAME.test(name) || !isSafeRunFileName(name))) {
    throw new Error("Invalid extension name");
  }
  const hooks = enabled
    .filter((name) => Object.hasOwn(bundle.hooks, name))
    .map((name) => ({ name, code: bundle.hooks[name] }));

  const dir = resolve(baseDir, runId);
  const cwd = join(dir, "work");
  const input = join(cwd, "input");
  const skillsDir = join(dir, "skills");
  const extensionsDir = join(dir, "extensions");
  const extensionPaths: string[] = [];

  await mkdir(baseDir, { recursive: true });
  await mkdir(dir);
  let removal: Promise<void> | undefined;
  function cleanup(): Promise<void> {
    removal ??= rm(dir, { recursive: true, force: true }).catch((error) => {
      removal = undefined;
      throw error;
    });
    return removal;
  }

  try {
    await mkdir(input, { recursive: true });
    await mkdir(skillsDir);
    if (hooks.length) await mkdir(extensionsDir);

    for (const file of parsed.files) {
      await writeFile(join(input, file.name), file.content, { encoding: file.encoding ?? "utf8", flag: "wx" });
    }
    for (const [name, content] of skills) {
      const skillDir = join(skillsDir, name);
      await mkdir(skillDir);
      await writeFile(join(skillDir, "SKILL.md"), content, { flag: "wx" });
    }
    for (const { name, code } of hooks) {
      const path = join(extensionsDir, `${name}.ts`);
      await writeFile(path, code, { flag: "wx" });
      extensionPaths.push(path);
    }
    return { dir, cwd, skillsDir, extensionPaths, cleanup };
  } catch (error) {
    try {
      await cleanup();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Run workspace creation and cleanup failed");
    }
    throw error;
  }
}
