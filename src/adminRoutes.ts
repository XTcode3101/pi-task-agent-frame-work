import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { AgentValidationError, loadAgent, redactBundle, saveAgent, type AgentBundle } from "./agentStore.js";
import { verifyBearer } from "./auth.js";
import { BUILTIN_TOOLS } from "./builtinTools.js";
import type { ServerConfig } from "./config.js";
import type { JobQueue } from "./jobQueue.js";
import type { RunLogger } from "./runLogger.js";

interface AdminDeps {
  cfg: ServerConfig;
  logger: RunLogger;
  queue: JobQueue;
}

export function registerAdminRoutes(app: FastifyInstance, { cfg, logger, queue }: AdminDeps): void {
  for (const [route, file, contentType] of [
    ["/admin", "index.html", "text/html; charset=utf-8"],
    ["/admin/app.js", "app.js", "text/javascript; charset=utf-8"],
  ]) {
    app.get(route, async (_request, reply) => {
      const contents = await readFile(new URL(`../admin/${file}`, import.meta.url), "utf8");
      return reply
        .header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        .header("X-Content-Type-Options", "nosniff")
        .type(contentType)
        .send(contents);
    });
  }

  void app.register(async (api) => {
    api.addHook("onRequest", async (request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!verifyBearer(request.headers.authorization, cfg.adminToken)) {
        return reply.code(401).header("WWW-Authenticate", "Bearer").send({ errors: ["Unauthorized"] });
      }
    });

    api.get("/agent", async () => ({
      bundle: redactBundle(await loadAgent(cfg.agentDir)),
      builtinTools: BUILTIN_TOOLS,
      allowExtensionCode: cfg.allowExtensionCode,
    }));

    api.put<{ Body: AgentBundle }>("/agent", async (request, reply) => {
      try {
        await saveAgent(cfg.agentDir, request.body, cfg);
      } catch (error) {
        if (error instanceof AgentValidationError) return reply.code(400).send({ errors: error.errors });
        throw error;
      }
      return { ok: true };
    });

    api.get("/logs", async () => logger.list());
    api.get<{ Params: { "*": string } }>("/logs/*", async (request, reply) => {
      const path = request.params["*"];
      // The wildcard is decoded by Fastify. Validate each raw segment as well.
      const rawPath = request.url.split("?", 1)[0];
      if (!/^\d{4}-\d{2}-\d{2}\/[A-Za-z0-9-]+\.json$/.test(path)
        || !/\/logs\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9-]+\.json$/.test(rawPath)) {
        return reply.code(400).send({ errors: ["Invalid log path"] });
      }
      try {
        return reply.type("application/json").send(await logger.read(path));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          return reply.code(404).send({ errors: ["Log not found"] });
        }
        throw error;
      }
    });

    api.post<{ Body: { task?: unknown } }>("/try", async (request, reply) => {
      const task = request.body?.task;
      if (typeof task !== "string" || !task.trim()) {
        return reply.code(400).send({ errors: ["task must be a non-empty string"] });
      }
      const input = { task, files: [] };
      const controller = new AbortController();
      const disconnect = () => {
        if (!reply.raw.writableFinished) controller.abort();
      };
      reply.raw.once("close", disconnect);
      if (reply.raw.destroyed) disconnect();
      try {
        if (controller.signal.aborted) return reply.hijack();
        const outcome = await queue.tryRunNow(input, controller.signal);
        if (controller.signal.aborted) return reply.hijack();
        if ("rejected" in outcome) return reply.code(429).send({ errors: ["All run slots are busy"] });
        return outcome;
      } finally {
        reply.raw.off("close", disconnect);
      }
    });
  }, { prefix: "/admin/api" });
}
