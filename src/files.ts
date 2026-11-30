import type { RunFile } from "./types.js";

const MAX_FILES = 10;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_TOTAL_BYTES / 3) * 4;
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

type ParseRunFilesResult =
  | { ok: true; files: RunFile[] }
  | { ok: false; errors: string[] };

export function isSafeRunFileName(name: string): boolean {
  return name.length > 0 && name.length <= 100
    && !/[^A-Za-z0-9._-]/.test(name)
    && !name.startsWith(".") && !name.endsWith(".")
    && !RESERVED_NAME.test(name);
}

function base64ByteLength(content: string): number | undefined {
  if (content.length % 4 !== 0 || !BASE64.test(content)) return undefined;
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  // Canonical base64 leaves unused bits of the final character at zero.
  const last = content[content.length - padding - 1];
  if (padding === 2 && !"AQgw".includes(last)) return undefined;
  if (padding === 1 && !"AEIMQUYcgkosw048".includes(last)) return undefined;
  return content.length / 4 * 3 - padding;
}

export function parseRunFiles(raw: unknown): ParseRunFilesResult {
  if (raw === undefined) return { ok: true, files: [] };
  if (!Array.isArray(raw)) return { ok: false, errors: ["files must be an array"] };
  if (raw.length > MAX_FILES) return { ok: false, errors: [`files must contain at most ${MAX_FILES} entries`] };

  const files: RunFile[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const [index, entry] of raw.entries()) {
    const path = `files[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push(`${path} must be an object`);
      continue;
    }
    const { name, content, encoding } = entry as Record<string, unknown>;
    if (typeof name !== "string" || !isSafeRunFileName(name)) {
      errors.push(`${path}.name is not a valid file name`);
      continue;
    }
    const nameKey = name.toLowerCase();
    if (seen.has(nameKey)) {
      errors.push(`${path}.name duplicates another entry`);
      continue;
    }
    seen.add(nameKey);
    if (typeof content !== "string") {
      errors.push(`${path}.content must be a string`);
      continue;
    }
    if (encoding !== undefined && encoding !== "utf8" && encoding !== "base64") {
      errors.push(`${path}.encoding must be utf8 or base64`);
      continue;
    }

    if (encoding === "base64" && content.length > MAX_BASE64_LENGTH) {
      errors.push(`${path}.content exceeds the decoded size limit`);
      continue;
    }
    const bytes = encoding === "base64" ? base64ByteLength(content) : Buffer.byteLength(content, "utf8");
    if (bytes === undefined) {
      errors.push(`${path}.content must be valid base64`);
      continue;
    }
    totalBytes += bytes;
    files.push(encoding === undefined ? { name, content } : { name, content, encoding });
  }

  if (totalBytes > MAX_TOTAL_BYTES) errors.push(`files exceed the total decoded size limit of ${MAX_TOTAL_BYTES} bytes`);
  return errors.length ? { ok: false, errors } : { ok: true, files };
}
