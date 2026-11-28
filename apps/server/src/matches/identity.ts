import { createHash } from "node:crypto";
import { z } from "zod";

export const guestTokenSchema = z.string().min(16).max(128);

export function playerIdFor(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}