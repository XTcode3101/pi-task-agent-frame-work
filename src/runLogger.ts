import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunOutcome } from "./types.js";

interface RunLogEvent {
  runId: string;
  enabled: boolean;
  retentionDays: number;
  task: string;
  files: { name: string; bytes: number }[];
  outcome: Omit<RunOutcome, "usage"> & { usage?: unknown };
  secrets?: readonly string[];
}

interface RunLogInfo {
  name: string;
  size: number;
  mtime: string;
}

const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const namePattern = /^\d{4}-\d{2}-\d{2}\/[A-Za-z0-9-]+\.json$/;
const runIdPattern = /^[A-Za-z0-9-]+$/;
const dayMs = 24 * 60 * 60 * 1000;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function redactJson(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJson(item, redact));
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).map(([key, item]) => ({ key, masked: redact(key), item }));
    const reservedKeys = new Set(entries.map(({ masked }) => masked));
    const usedKeys = new Set(entries.filter(({ key, masked }) => key === masked).map(({ key }) => key));
    const nextSuffix = new Map<string, number>();

    return Object.fromEntries(entries.map(({ key, masked, item }) => {
      let logKey = masked;
      if (key !== masked && usedKeys.has(masked)) {
        let suffix = nextSuffix.get(masked) ?? 2;
        do {
          logKey = `${masked}#${suffix++}`;
        } while (reservedKeys.has(logKey) || usedKeys.has(logKey));
        nextSuffix.set(masked, suffix);
      }
      usedKeys.add(logKey);
      return [logKey, redactJson(item, redact)];
    }));
  }
  return value;
}

export class RunLogger {
  constructor(
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record(event: RunLogEvent): Promise<void> {
    if (!event.enabled) return;
    if (!runIdPattern.test(event.runId)) throw new Error("Invalid run ID");

    const now = this.now();
    const timestamp = now.toISOString();
    const dayDir = join(this.dir, timestamp.slice(0, 10));
    const path = join(dayDir, `${event.runId}.json`);
    const temporary = join(dayDir, `.${randomUUID()}.tmp`);

    const secrets = new Set([
      process.env.CREWROUTE_API_KEY,
      process.env.API_TOKEN,
      process.env.ADMIN_TOKEN,
      ...(event.secrets ?? []),
    ].filter((secret): secret is string => Boolean(secret)));
    const pattern = secrets.size > 0
      ? new RegExp([...secrets].sort((a, b) => b.length - a.length)
        .map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
      : undefined;
    const redact = (value: string) => pattern ? value.replace(pattern, "***") : value;
    const { status, result, error, durationMs, usage } = event.outcome;
    const entry = {
      runId: event.runId,
      timestamp,
      task: redact(event.task),
      files: event.files.map(({ name, bytes }) => ({ name: redact(name), bytes })),
      status,
      result: result === undefined ? undefined : redactJson(JSON.parse(JSON.stringify(result)), redact),
      error: error && { code: error.code, message: redact(error.message) },
      durationMs,
      usage: usage === undefined ? undefined : redactJson(JSON.parse(JSON.stringify(usage)), redact),
    };

    await mkdir(dayDir, { recursive: true });
    if (!(await lstat(dayDir)).isDirectory()) throw new Error("Invalid log directory");
    try {
      await writeFile(temporary, JSON.stringify(entry), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await utimes(temporary, now, now);
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
    await this.prune(event.retentionDays);
  }

  async list(): Promise<RunLogInfo[]> {
    const logs: RunLogInfo[] = [];
    const days = await readdir(this.dir, { withFileTypes: true }).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
      return [];
    });
    for (const day of days) {
      if (!day.isDirectory() || !datePattern.test(day.name)) continue;
      const files = await readdir(join(this.dir, day.name), { withFileTypes: true });
      for (const file of files) {
        const name = `${day.name}/${file.name}`;
        if (!file.isFile() || !namePattern.test(name)) continue;
        try {
          const info = await lstat(join(this.dir, name));
          if (info.isFile()) logs.push({ name, size: info.size, mtime: info.mtime.toISOString() });
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    }
    return logs.sort((a, b) => b.mtime.localeCompare(a.mtime) || a.name.localeCompare(b.name));
  }

  async read(name: string): Promise<string> {
    if (!namePattern.test(name)) throw new Error("Invalid log name");

    const path = join(this.dir, name);
    if (!(await lstat(join(this.dir, name.slice(0, 10)))).isDirectory() || !(await lstat(path)).isFile()) {
      throw new Error("Invalid log file");
    }
    return readFile(path, "utf8");
  }

  async prune(retentionDays: number): Promise<number> {
    const cutoff = this.now().getTime() - retentionDays * dayMs;
    let removed = 0;
    for (const { name, mtime } of await this.list()) {
      if (Date.parse(mtime) >= cutoff) continue;
      try {
        await unlink(join(this.dir, name));
        removed++;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return removed;
  }
}
