import type { Prisma } from "../database/client.js";
import { readMessageBlocks } from "../threads/message-blocks.js";

type Actor = { userId: string; spaceId: string };
type Tx = Prisma.TransactionClient;

/** The guarded reader stays available in a send-disabled rollback. */
export const internalDeliveryEnabled = () => process.env.BOT_INTERNAL_MAIL_ENABLED === "true";

/** Operator readback for a specified scope, even after disabling the account. Never list addresses. */
export async function internalMailStatus(tx: Tx, userId: string, organizationId: string) {
  const account = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      botEmailInternalOrgId: true,
      botEmailLocalOnly: true,
      botEmailDailyLimit: true,
      emailVerified: true,
      deactivatedAt: true,
    },
  });
  const scope = {
    userId,
    archivedAt: null,
    space: {
      organizationId,
      pausedAt: null,
      deletingAt: null,
      memberships: { some: { userId, role: "owner", member: { role: "owner" } } },
    },
  };
  const active = await tx.bot.count({ where: scope });
  const addressed = await tx.bot.count({
    where: {
      ...scope,
      OR: [{ internalMailName: { not: null } }, { emailAddress: { isNot: null } }],
    },
  });
  const retainedCopies = await tx.botEmailMessage.count({
    where: {
      internalOwnerId: userId,
      internalOrgId: organizationId,
      internalRevoked: false,
      bot: scope,
    },
  });
  const serverEnabled = internalDeliveryEnabled();
  const enrolled = account.botEmailInternalOrgId === organizationId;
  return {
    serverEnabled,
    enrolled,
    localOnly: account.botEmailLocalOnly,
    active,
    addressed,
    retainedCopies,
    sendingPolicyEnabled:
      serverEnabled &&
      enrolled &&
      account.botEmailLocalOnly &&
      account.emailVerified &&
      !account.deactivatedAt &&
      account.botEmailDailyLimit > 0,
  };
}

/** The original owner keeps local history after disabling new deliveries. */
export async function mailAccess(db: Pick<Tx, "spaceMember" | "user">, actor: Actor) {
  const membership = await db.spaceMember.findFirst({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      role: "owner",
      member: { role: "owner" },
      space: { pausedAt: null, deletingAt: null },
    },
    select: { organizationId: true },
  });
  if (!membership) return null;
  const owner = await db.user.findUnique({
    where: { id: actor.userId },
    select: {
      emailVerified: true,
      deactivatedAt: true,
      botEmailInternalOrgId: true,
      botEmailLocalOnly: true,
      botEmailDailyLimit: true,
    },
  });
  if (!owner?.emailVerified || owner.deactivatedAt || !owner.botEmailLocalOnly) return null;
  return {
    organizationId: membership.organizationId,
    enabled:
      internalDeliveryEnabled() &&
      owner.botEmailDailyLimit > 0 &&
      owner.botEmailInternalOrgId === membership.organizationId,
  };
}

export function visibleMail(
  actor: Actor,
  organizationId?: string,
): Prisma.BotEmailMessageWhereInput {
  if (!organizationId) return { internalOwnerId: null };
  return {
    OR: [
      { internalOwnerId: null },
      {
        internalRevoked: false,
        internalOwnerId: actor.userId,
        internalOrgId: organizationId,
        bot: { spaceId: actor.spaceId, userId: actor.userId, archivedAt: null },
        space: {
          organizationId,
          pausedAt: null,
          deletingAt: null,
          memberships: { some: { userId: actor.userId, role: "owner", member: { role: "owner" } } },
        },
      },
    ],
  };
}

export type MailRun = {
  runId: string;
  threadId: string;
  sourceMessageId: string;
  privateChat: boolean;
};

/** Never infer authority from the run's userId alone: scheduled and delegated work has one too. */
export async function authorizeMailRun(
  db: Pick<Tx, "run">,
  actor: Actor,
  botId: string,
  run: MailRun,
  draft?: { recipient: string; subject: string; text: string; parentId?: string },
) {
  if (!run.runId || !run.threadId || !run.sourceMessageId || (!draft && !run.privateChat))
    return false;
  const origin = await db.run.findFirst({
    where: {
      spaceId: actor.spaceId,
      userId: actor.userId,
      id: run.runId,
      botId,
      trigger: "user",
      delegatedFromRunId: null,
      routineId: null,
      threadId: run.threadId,
      sourceMessageId: run.sourceMessageId,
      thread: {
        spaceId: actor.spaceId,
        groupId: null,
        helperBotId: null,
        externalConversationId: null,
        ...(run.privateChat
          ? { memberBotId: botId, memberUserId: actor.userId, botId: null }
          : { botId, memberUserId: null, memberBotId: null }),
      },
      sourceMessage: { threadId: run.threadId, role: "user", authorUserId: actor.userId },
      bot: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        archivedAt: null,
        conversationMode: run.privateChat ? "private" : "shared",
      },
    },
    select: { sourceMessage: { select: { id: true, blocks: true } } },
  });
  if (!origin?.sourceMessage) return false;
  const { intact, blocks } = readMessageBlocks(origin.sourceMessage);
  if (!intact || blocks.length !== 1 || blocks[0]?.kind !== "text") return false;
  if (run.privateChat) return true;
  if (!draft) return false;
  const { recipient, subject, text, parentId } = draft;
  // Every field is one nonempty line, so nothing the owner wrote around it can be sent with it.
  if (
    [recipient, subject, text, ...(parentId === undefined ? [] : [parentId])].some(
      (value) => !value.trim() || !/^.+$/.test(value),
    )
  )
    return false;
  const prefix = parentId ? `In-Reply-To: ${parentId}\n` : "";
  return blocks[0].text === `${prefix}To: ${recipient}\nSubject: ${subject}\nBody: ${text}`;
}
