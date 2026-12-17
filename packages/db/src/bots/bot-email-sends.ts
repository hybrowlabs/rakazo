import { BotEmailRecipientSchema } from "@rakazo/contracts";
import type { Prisma, PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import { INTERNAL_MAIL_DOMAIN } from "./bot-internal-email.js";
import { lockMailOwner, reserveRecipients } from "./bot-mail-quota.js";

const REASON = "an owner's email sends across their Spaces";

/** Owner-scoped reservations serialize only the short database check, never delivery. */
export function reserveBotEmailSend(
  prisma: PrismaClient,
  send: {
    userId: string;
    botId: string;
    recipients: string[];
    verifiedReplySender?: string;
    inboundDomain?: string;
    /** Persist the external side-effect claim with its quota under the owner lock. */
    sentMessage?: Prisma.BotEmailMessageUncheckedCreateInput;
  },
  now = new Date(),
): Promise<
  { id: string } | "limit" | "disabled" | "unverified" | "recipient" | "too_many" | "interrupted"
> {
  if (!send.recipients.length || send.recipients.length > 10)
    throw new Error("Reserve between one and ten recipients");
  return runAsSystem(REASON, () =>
    prisma.$transaction(async (tx) => {
      const owner = await lockMailOwner(tx, send.userId);
      if (typeof owner === "string") return owner;
      const message = send.sentMessage;
      if (message) {
        if (
          message.botId !== send.botId ||
          !message.sent ||
          !message.key.startsWith("sent:") ||
          message.internalOwnerId ||
          message.internalOrgId ||
          message.internalPeerBotId ||
          message.internalParentId ||
          message.internalRevoked
        )
          throw new Error("Invalid external send claim");
        const owned = await tx.bot.findFirst({
          where: {
            id: send.botId,
            userId: send.userId,
            spaceId: message.spaceId,
            archivedAt: null,
          },
          select: { id: true },
        });
        if (!owned) return "recipient";
        if (
          (await tx.botEmailMessage.findUnique({
            where: { botId_key: { botId: send.botId, key: message.key } },
            select: { id: true },
          })) ||
          (await tx.botEmailSend.findFirst({
            where: { botId: send.botId, requestKey: message.key },
            select: { id: true },
          }))
        )
          return "interrupted";
      }
      const allowed = new Set<string>();
      const addresses = [owner.email, ...owner.botEmailAllowedRecipients];
      if (owner.botEmailRepliesEnabled && send.verifiedReplySender)
        addresses.push(send.verifiedReplySender);
      for (const address of addresses) {
        const parsed = BotEmailRecipientSchema.safeParse(address);
        if (parsed.success) allowed.add(parsed.data);
      }
      const domain = send.inboundDomain?.toLowerCase();
      for (const address of send.recipients) {
        const parsed = BotEmailRecipientSchema.safeParse(address);
        if (
          !parsed.success ||
          !allowed.has(parsed.data) ||
          parsed.data.endsWith(`@${INTERNAL_MAIL_DOMAIN}`) ||
          (owner.botEmailLocalOnly && (!domain || parsed.data.endsWith(`@${domain}`)))
        )
          return "recipient";
      }
      if (send.recipients.length > owner.botEmailDailyLimit) return "too_many";
      const result = await reserveRecipients(
        tx,
        send.userId,
        send.botId,
        owner.botEmailDailyLimit,
        send.recipients.length,
        now,
        undefined,
        message?.key,
      );
      if (typeof result === "string") return result === "burst" ? "limit" : result;
      if (message) await tx.botEmailMessage.create({ data: message, select: { id: true } });
      return result;
    }),
  );
}
