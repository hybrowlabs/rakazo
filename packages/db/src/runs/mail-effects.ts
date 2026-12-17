import { internalDeliveryEnabled } from "../bots/bot-mail-access.js";
import type { PrismaClient } from "../database/client.js";
import { ciphertextKeyId, decryptText, encryptText } from "../encryption/content-crypto.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";

export const MAIL_TOOL = /^(?:read_email|send_email|delete_email|claim_email_address)$/;

type Scope = { id: string; spaceId: string };
const location = (run: Scope, kind: string, key: string) => ({
  table: "external_effects",
  column: "request",
  rowId: key,
  owner: JSON.stringify([run.id, kind]),
});

/** The approval card uses live arguments. Only its exact, run-bound replay needs the draft. */
export async function sealMailApproval(
  prisma: PrismaClient,
  run: Scope,
  kind: string,
  key: string,
  request: unknown,
) {
  // Bound connector requests are arrays, not built-in mail calls.
  if (!MAIL_TOOL.test(kind) || Array.isArray(request)) return request;
  const ring = contentEncryptionOf(prisma)?.ring;
  // Installations without encrypted content support external mail only.
  if (!ring?.encryptWrites) {
    if (internalDeliveryEnabled()) throw new Error("Mail approvals require content encryption");
    return request;
  }
  return encryptText(
    await ring.current(run.spaceId),
    location(run, kind, key),
    JSON.stringify(request),
  );
}

/** Open only for the executor's approval queue, never for the model's continuation. */
export async function openMailApprovals<
  T extends { kind: string; idempotencyKey: string; request: unknown },
>(prisma: PrismaClient, run: Scope, effects: T[]) {
  return Promise.all(
    effects.map(async (effect) => {
      const { kind, idempotencyKey, request } = effect;
      if (!MAIL_TOOL.test(kind) || typeof request !== "string") return effect;
      const ring = contentEncryptionOf(prisma)?.ring;
      const keyId = ciphertextKeyId(request);
      if (!ring || !keyId) throw new Error("Mail approval encryption unavailable");
      const key = await ring.byId(keyId);
      if (key.spaceId !== run.spaceId) throw new Error("Mail approval Space mismatch");
      return {
        ...effect,
        request: JSON.parse(
          decryptText(key, location(run, kind, idempotencyKey), request),
        ) as unknown,
      };
    }),
  );
}
