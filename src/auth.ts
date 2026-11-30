import { createHash, timingSafeEqual } from "node:crypto";

export function verifyBearer(authorization: string | undefined, expectedToken: string): boolean {
  if (!expectedToken || !authorization) return false;
  const match = /^Bearer +([^\s,]+)$/i.exec(authorization);
  if (!match) return false;

  // Hashing first gives the comparison two fixed-length buffers even for unequal UTF-8 byte counts.
  const received = createHash("sha256").update(match[1]).digest();
  const expected = createHash("sha256").update(expectedToken).digest();
  return timingSafeEqual(received, expected);
}
