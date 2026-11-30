import { resolve } from "node:path";

export interface ServerConfig {
  host: string;
  port: number;
  apiToken: string;
  adminToken: string;
  agentDir: string;
  runtimeDir: string;
  logDir: string;
  allowExtensionCode: boolean;
  jobTtlMs: number;
  maxQueueLength: number;
}

function getInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = env[name]?.trim();
  if (!value) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return number;
}

export function loadServerConfig(env: NodeJS.ProcessEnv): ServerConfig {
  const apiToken = env.API_TOKEN?.trim();
  const adminToken = env.ADMIN_TOKEN?.trim();
  if (!apiToken) throw new Error("API_TOKEN is required");
  if (!adminToken) throw new Error("ADMIN_TOKEN is required");
  if (apiToken === adminToken) throw new Error("API_TOKEN and ADMIN_TOKEN must be different");

  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: getInt(env, "PORT", 8031, 1, 65535),
    apiToken,
    adminToken,
    agentDir: resolve(env.AGENT_DIR || "agent"),
    runtimeDir: resolve(env.RUNTIME_DIR || "runtime"),
    logDir: resolve(env.LOG_DIR || "logs"),
    allowExtensionCode: env.ALLOW_EXTENSION_CODE === "1",
    jobTtlMs: getInt(env, "JOB_TTL_MS", 3_600_000, 1),
    maxQueueLength: getInt(env, "MAX_QUEUE_LENGTH", 100, 0),
  };
}
