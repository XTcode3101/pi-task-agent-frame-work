import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerAdminRoutes } from "./adminRoutes.js";
import { loadAgent } from "./agentStore.js";
import { loadServerConfig } from "./config.js";
import { JobQueue } from "./jobQueue.js";
import { runAgent } from "./runAgent.js";
import { RunLogger } from "./runLogger.js";
import { buildServer } from "./server.js";
import { createPiSession } from "./sessionFactory.js";

const pruneIntervalMs = 24 * 60 * 60 * 1000;

async function main(): Promise<void> {
  const cfg = loadServerConfig(process.env);
  let lastConcurrency = (await loadAgent(cfg.agentDir)).config.maxConcurrentRuns;
  const configPath = join(cfg.agentDir, "config.json");
  const logger = new RunLogger(cfg.logDir);
  const queue = new JobQueue({
    runner: (input, signal) => runAgent({ ...input, signal }, { cfg, createSession: createPiSession, log: logger }),
    maxQueue: cfg.maxQueueLength,
    ttlMs: cfg.jobTtlMs,
    maxConcurrent: () => {
      try {
        const { maxConcurrentRuns } = JSON.parse(readFileSync(configPath, "utf8"));
        if (Number.isSafeInteger(maxConcurrentRuns) && maxConcurrentRuns > 0) lastConcurrency = maxConcurrentRuns;
      } catch {
        // Retain the previous limit while an atomic save switches the config directory.
      }
      return lastConcurrency;
    },
  });
  const app = buildServer({ cfg, queue, logger });
  registerAdminRoutes(app, { cfg, logger, queue });
  const address = await app.listen({ host: cfg.host, port: cfg.port });
  process.stdout.write(`Listening on ${address}\n`);

  const prune = async () => {
    try {
      const { config } = await loadAgent(cfg.agentDir);
      await logger.prune(config.logging.retentionDays);
    } catch {
      process.stderr.write("Could not prune run logs\n");
    }
  };
  const timer = setInterval(() => { void prune(); }, pruneIntervalMs);
  timer.unref();

  const shutdown = async () => {
    clearInterval(timer);
    await app.close();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void shutdown().catch(() => {
        process.stderr.write("Could not close the API server\n");
        process.exitCode = 1;
      });
    });
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Could not start the API server";
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
