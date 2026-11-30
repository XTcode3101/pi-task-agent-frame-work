/** Kiểu dùng chung giữa các task (nguồn duy nhất; các module khác import từ đây). */

export interface RunFile {
  name: string;
  content: string;
  encoding?: "utf8" | "base64";
}

export interface RunInput {
  task: string;
  files: RunFile[];
}

export type RunErrorCode = "timeout" | "schema" | "aborted" | "internal";

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cost?: number;
}

export interface RunOutcome {
  runId: string;
  status: "done" | "error";
  result?: unknown;
  error?: { code: RunErrorCode; message: string };
  durationMs: number;
  usage?: RunUsage;
}
