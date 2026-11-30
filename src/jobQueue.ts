import { randomUUID } from "node:crypto";
import type { RunInput, RunOutcome } from "./types.js";

export interface Job {
  id: string;
  status: "queued" | "running" | "done" | "error" | "cancelled";
  outcome?: RunOutcome;
  createdAt: number;
}

interface JobQueueOptions {
  runner: (input: RunInput, signal: AbortSignal) => Promise<RunOutcome>;
  maxConcurrent: () => number;
  maxQueue: number;
  ttlMs: number;
  now?: () => number;
}

interface JobRecord {
  job: Job;
  controller: AbortController;
  finishedAt?: number;
}

interface WaitingJob {
  record: JobRecord;
  input: RunInput;
}

export class JobQueue {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly waiting: WaitingJob[] = [];
  private readonly now: () => number;
  private running = 0;

  constructor(private readonly options: JobQueueOptions) {
    this.now = options.now ?? Date.now;
  }

  submit(input: RunInput): { jobId: string } | { rejected: "queue_full" } {
    this.prune();
    this.dispatch();
    if (this.running >= this.options.maxConcurrent() && this.waiting.length >= this.options.maxQueue) {
      return { rejected: "queue_full" };
    }

    const id = randomUUID();
    const record: JobRecord = {
      job: { id, status: "queued", createdAt: this.now() },
      controller: new AbortController(),
    };
    this.jobs.set(id, record);
    this.waiting.push({ record, input });
    this.dispatch();
    return { jobId: id };
  }

  async tryRunNow(input: RunInput, signal: AbortSignal): Promise<RunOutcome | { rejected: "busy" }> {
    this.dispatch();
    if (this.running >= this.options.maxConcurrent()) return { rejected: "busy" };

    this.running++;
    try {
      return await this.options.runner(input, signal);
    } finally {
      this.running--;
      this.dispatch();
    }
  }

  get(id: string): Job | undefined {
    this.prune();
    const record = this.jobs.get(id);
    return record && { ...record.job };
  }

  cancel(id: string): boolean {
    const record = this.jobs.get(id);
    if (!record) return false;

    switch (record.job.status) {
      case "queued": {
        const index = this.waiting.findIndex(entry => entry.record === record);
        this.waiting.splice(index, 1);
        break;
      }
      case "running":
        break;
      default:
        return false;
    }

    record.job.status = "cancelled";
    record.finishedAt = this.now();
    record.controller.abort();
    return true;
  }

  private dispatch(): void {
    while (this.waiting.length > 0 && this.running < this.options.maxConcurrent()) {
      const next = this.waiting.shift()!;
      next.record.job.status = "running";
      this.running++;
      void this.runJob(next);
    }
  }

  private async runJob({ record, input }: WaitingJob): Promise<void> {
    const startedAt = this.now();
    let outcome: RunOutcome;
    try {
      outcome = await this.options.runner(input, record.controller.signal);
    } catch {
      outcome = {
        runId: record.job.id,
        status: "error",
        error: { code: "internal", message: "Job runner failed" },
        durationMs: this.now() - startedAt,
      };
    }

    if (record.job.status !== "cancelled") {
      record.job.outcome = outcome;
      record.job.status = outcome.status;
      record.finishedAt = this.now();
    }
    // An aborted runner still occupies a slot until it settles.
    this.running--;
    this.dispatch();
  }

  private prune(): void {
    const now = this.now();
    for (const [id, record] of this.jobs) {
      if (record.finishedAt !== undefined && now - record.finishedAt >= this.options.ttlMs) {
        this.jobs.delete(id);
      }
    }
  }
}
