import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { verifyBearer } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { parseRunFiles } from "./files.js";
import type { JobQueue } from "./jobQueue.js";
import type { RunLogger } from "./runLogger.js";
import type { RunErrorCode, RunInput } from "./types.js";

// Allow for Base64's 4:3 expansion of a 20 MiB decoded payload plus JSON and task text.
const runBodyLimit = 32 * 1024 * 1024;
const failureStatus: Record<RunErrorCode, number> = {
  aborted: 408,
  timeout: 408,
  schema: 422,
  internal: 500,
};

interface ServerDeps {
  cfg: ServerConfig;
  queue: JobQueue;
  logger: RunLogger;
}

function parseRunInput(raw: unknown, reply: FastifyReply): RunInput | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    reply.code(400).send({ errors: ["Body must be an object with a task"] });
    return;
  }

  const { task, files } = raw as Record<string, unknown>;
  const parsedFiles = parseRunFiles(files);
  const errors = typeof task !== "string" || !task.trim() ? ["task must be a non-empty string"] : [];
  if (!parsedFiles.ok) errors.push(...parsedFiles.errors);
  if (errors.length || typeof task !== "string" || !parsedFiles.ok) {
    reply.code(400).send({ errors });
    return;
  }

  return { task, files: parsedFiles.files };
}

export function buildServer({ cfg, queue }: ServerDeps): FastifyInstance {
  const app = Fastify();

  async function authenticate(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (!verifyBearer(request.headers.authorization, cfg.apiToken)) {
      reply.header("WWW-Authenticate", "Bearer").code(401).send({ error: "Unauthorized" });
    }
  }

  function handleRunRequestError(error: FastifyError, _request: FastifyRequest, reply: FastifyReply) {
    if (error.code === "FST_ERR_CTP_INVALID_JSON_BODY" || error.code === "FST_ERR_CTP_EMPTY_JSON_BODY") {
      return reply.code(400).send({ errors: ["Body must be valid JSON"] });
    }
    return reply.send(error);
  }

  const runRequestOptions = {
    onRequest: authenticate,
    bodyLimit: runBodyLimit,
    errorHandler: handleRunRequestError,
  };

  app.get("/health", async () => ({ status: "ok" }));

  app.post("/run", runRequestOptions, async (request, reply) => {
    const input = parseRunInput(request.body, reply);
    if (!input) return reply;

    const controller = new AbortController();
    const onDisconnect = () => {
      if (!reply.raw.writableFinished) controller.abort();
    };
    reply.raw.once("close", onDisconnect);
    if (reply.raw.destroyed) onDisconnect();

    try {
      if (controller.signal.aborted) return reply.hijack();
      const outcome = await queue.tryRunNow(input, controller.signal);
      if (controller.signal.aborted) return reply.hijack();
      if ("rejected" in outcome) {
        return reply.code(429).send({ error: "Run capacity is full" });
      }
      const status = outcome.status === "done" ? 200 : failureStatus[outcome.error?.code ?? "internal"];
      return reply.code(status).send(outcome);
    } catch {
      if (controller.signal.aborted) return reply.hijack();
      return reply.code(500).send({ error: "Agent run failed" });
    } finally {
      reply.raw.off("close", onDisconnect);
    }
  });

  app.post("/jobs", runRequestOptions, async (request, reply) => {
    const input = parseRunInput(request.body, reply);
    if (!input) return reply;
    const result = queue.submit(input);
    if ("rejected" in result) return reply.code(429).send({ error: "Job queue is full" });
    return reply.code(202).send(result);
  });

  app.get<{ Params: { id: string } }>("/jobs/:id", { onRequest: authenticate }, async (request, reply) => {
    const job = queue.get(request.params.id);
    if (!job) return reply.code(404).send({ error: "Job not found" });

    const { outcome, status } = job;
    return { ...outcome, jobId: job.id, status };
  });

  app.delete<{ Params: { id: string } }>("/jobs/:id", { onRequest: authenticate }, async (request, reply) => {
    const job = queue.get(request.params.id);
    if (!job) return reply.code(404).send({ error: "Job not found" });

    if (job.status !== "cancelled" && !queue.cancel(job.id)) {
      return reply.code(409).send({ error: "Job has already finished" });
    }
    return { jobId: job.id, status: "cancelled" };
  });

  return app;
}
