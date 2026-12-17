import type { Prisma } from "../database/client.js";

type Tx = Prisma.TransactionClient;

export async function lockMailOwner(tx: Tx, userId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`bot-email-send:${userId}`}, 0))::text AS "lock"`;
  await tx.$queryRaw`SELECT id FROM "user" WHERE id=${userId} FOR NO KEY UPDATE`;
  const owner = await tx.user.findUnique({
    where: { id: userId },
    select: {
      email: true,
      emailVerified: true,
      deactivatedAt: true,
      botEmailDailyLimit: true,
      botEmailRepliesEnabled: true,
      botEmailAllowedRecipients: true,
      botEmailLocalOnly: true,
      botEmailInternalOrgId: true,
    },
  });
  if (!owner || owner.deactivatedAt || owner.botEmailDailyLimit <= 0) return "disabled" as const;
  if (!owner.emailVerified) return "unverified" as const;
  return owner;
}

/** Only after the caller has locked the owner and authorized every recipient. */
export async function reserveRecipients(
  tx: Tx,
  userId: string,
  botId: string,
  limit: number,
  recipientCount: number,
  now: Date,
  burstLimit?: number,
  requestKey?: string,
) {
  const since = new Date(now.getTime() - 86400000);
  // An uncertain SMTP claim must outlive the rolling allowance, but never count twice.
  await tx.botEmailSend.deleteMany({ where: { userId, sentAt: { lt: since }, requestKey: null } });
  const total = await tx.botEmailSend.aggregate({
    where: { userId, sentAt: { gte: since } },
    _sum: { recipientCount: true },
  });
  if ((total._sum.recipientCount ?? 0) + recipientCount > limit) return "limit" as const;
  if (
    burstLimit &&
    (await tx.botEmailSend.count({
      where: { userId, botId, sentAt: { gte: new Date(now.getTime() - 60000) } },
    })) >= burstLimit
  )
    return "burst" as const;
  return tx.botEmailSend.create({
    data: { userId, botId, sentAt: now, recipientCount, requestKey },
    select: { id: true },
  });
}
