import { createHash } from "node:crypto";
import type { BotMailSmoke } from "../database/client.js";

export const SMOKE_STEPS = [
  [0, 1],
  [1, 0],
  [1, 0],
  [0, 1],
  [2, 0],
  [0, 2],
] as const;
export const SMOKE_CHECK = "Internal check. No action.";
export const SMOKE_REPLY = "Check received. No action.";

/** Binds the executable scope to its registration audit, without retaining message content. */
export function smokeBinding(manifest: BotMailSmoke) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        manifest.ownerId,
        manifest.organizationId,
        manifest.charterHash,
        manifest.approvalRef,
        manifest.botIds,
        manifest.spaceIds,
        manifest.virtualNames,
        manifest.createdAt.toISOString(),
        manifest.expiresAt.toISOString(),
      ]),
    )
    .digest("hex");
}

export function validSmoke(manifest: BotMailSmoke) {
  return (
    /^[a-f0-9]{64}$/.test(manifest.charterHash) &&
    /^[a-zA-Z0-9_-]{8,128}$/.test(manifest.approvalRef) &&
    manifest.botIds.length === 3 &&
    new Set(manifest.botIds).size === 3 &&
    manifest.spaceIds.length === 3 &&
    manifest.virtualNames.length === 3 &&
    manifest.spaceIds[0] !== manifest.spaceIds[1] &&
    manifest.virtualNames.every((name) => /^bot-[a-f0-9]{32}$/.test(name)) &&
    manifest.step >= 0 &&
    manifest.step < SMOKE_STEPS.length &&
    manifest.expiresAt.getTime() > Date.now() &&
    manifest.expiresAt.getTime() <= manifest.createdAt.getTime() + 1800000
  );
}
