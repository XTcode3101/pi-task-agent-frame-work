import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { JobQueue } from "../src/jobQueue.js";
import type { RunInput, RunOutcome } from "../src/types.js";

function input(task: string): RunInput {
  return { task, files: [] };
}

function fixture() {
  let now = 0;
  let limit = 1;
  const runs: { task: string; signal: AbortSignal; finish: () => void; fail: (error: Error) => void }[] = [];
  const queue = new JobQueue({
    maxConcurrent: () => limit,
    maxQueue: 2,
    ttlMs: 100,
    now: () => now,
    runner: (input, signal) => {
      const { promise, resolve, reject } = Promise.withResolvers<RunOutcome>();
      runs.push({
        task: input.task,
        signal,
        finish: () => resolve({ runId: input.task, status: "done", durationMs: 1 }),
        fail: reject,
      });
      return promise;
    },
  });
  return {
    queue,
    runs,
    setNow(value: number) { now = value; },
    setLimit(value: number) { limit = value; },
  };
}

function submit(queue: JobQueue, task: string): string {
  const result = queue.submit(input(task));
  assert.ok("jobId" in result);
  return result.jobId;
}

test("direct runs and jobs share capacity, and waiting jobs start in FIFO order", async () => {
  const { queue, runs } = fixture();
  const signal = new AbortController().signal;
  const direct = queue.tryRunNow(input("direct"), signal);
  const first = submit(queue, "first");
  const second = submit(queue, "second");
  assert.deepEqual(runs.map(run => run.task), ["direct"]);
  assert.equal(runs[0].signal, signal);
  assert.equal(queue.get(first)?.status, "queued");
  assert.deepEqual(queue.submit(input("overflow")), { rejected: "queue_full" });
  assert.deepEqual(await queue.tryRunNow(input("busy"), signal), { rejected: "busy" });

  runs[0].finish();
  assert.deepEqual(await direct, { runId: "direct", status: "done", durationMs: 1 });
  assert.equal(queue.get(first)?.status, "running");
  assert.equal(queue.get(second)?.status, "queued");
  assert.deepEqual(await queue.tryRunNow(input("busy"), signal), { rejected: "busy" });
  runs[1].finish();
  await setImmediate();
  assert.equal(queue.get(first)?.status, "done");
  assert.equal(queue.get(first)?.outcome?.runId, "first");
  assert.equal(queue.get(second)?.status, "running");
  assert.deepEqual(runs.map(run => run.task), ["direct", "first", "second"]);
  runs[2].finish();
  await setImmediate();
});

test("cancelling aborts running jobs and removes waiting jobs without releasing capacity early", async () => {
  const { queue, runs } = fixture();
  const running = submit(queue, "running");
  const waiting = submit(queue, "waiting");
  const next = submit(queue, "next");
  assert.equal(queue.cancel(waiting), true);
  assert.equal(queue.get(waiting)?.status, "cancelled");
  const last = submit(queue, "last");
  assert.equal(queue.cancel(running), true);
  assert.equal(queue.get(running)?.status, "cancelled");
  assert.equal(runs[0].signal.aborted, true);
  assert.equal(queue.cancel(running), false);
  assert.equal(queue.cancel("missing"), false);
  assert.deepEqual(runs.map(run => run.task), ["running"]);

  runs[0].finish();
  await setImmediate();
  assert.equal(queue.get(running)?.status, "cancelled");
  assert.equal(queue.get(next)?.status, "running");
  assert.deepEqual(runs.map(run => run.task), ["running", "next"]);
  runs[1].finish();
  await setImmediate();
  assert.equal(queue.get(last)?.status, "running");
  runs[2].finish();
  await setImmediate();
});

test("terminal jobs expire from completion time", async () => {
  const { queue, runs, setNow } = fixture();
  const first = submit(queue, "first");
  const second = submit(queue, "second");
  setNow(200);
  assert.equal(queue.get(first)?.status, "running");
  assert.equal(queue.get(second)?.status, "queued");
  runs[0].finish();
  await setImmediate();
  setNow(250);
  runs[1].finish();
  await setImmediate();
  setNow(299);
  assert.equal(queue.get(first)?.status, "done");
  setNow(300);
  assert.equal(queue.get(first), undefined);
  setNow(400);
  const third = submit(queue, "third");
  setNow(0);
  assert.equal(queue.get(second), undefined);
  assert.equal(queue.get(third)?.status, "running");
  runs[2].finish();
  await setImmediate();
});

test("runner rejection marks a job as errored and releases its slot", async () => {
  const { queue, runs } = fixture();
  const failed = submit(queue, "failed");
  const next = submit(queue, "next");
  runs[0].fail(new Error("runner failed"));
  await setImmediate();
  assert.equal(queue.get(failed)?.status, "error");
  assert.equal(queue.get(failed)?.outcome?.error?.code, "internal");
  assert.equal(queue.get(next)?.status, "running");
  runs[1].finish();
  await setImmediate();
});

test("dispatch reads the current limit and gives existing jobs the new capacity", async () => {
  const { queue, runs, setLimit } = fixture();
  submit(queue, "running");
  const waiting = submit(queue, "waiting");
  setLimit(2);
  const signal = new AbortController().signal;
  assert.deepEqual(await queue.tryRunNow(input("direct"), signal), { rejected: "busy" });
  assert.equal(queue.get(waiting)?.status, "running");
  runs[0].finish();
  runs[1].finish();
  await setImmediate();
});
