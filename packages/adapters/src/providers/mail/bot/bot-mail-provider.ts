import type {
  MailActor,
  MailDraft,
  MailLabel,
  MailListThreadsInput,
  MailMailbox,
  MailProvider,
  MailSendResult,
  MailThreadDetail,
  MailThreadStateInput,
  MailThreadSummary,
  TransactionalEmailProvider,
} from "@rakazo/adapter-kit";
import { BotEmailRecipientSchema } from "@rakazo/contracts";
import { ClientError, matchesSearchQuery, redactSecrets } from "@rakazo/core";
import type { MailRun, PrismaClient } from "@rakazo/db";
import {
  contentEncryptionOf,
  createRowId,
  deliverInternalBotEmail,
  INTERNAL_MAIL_DOMAIN,
  isUniqueViolation,
  mailAccess,
  Prisma,
  recordInternalMailRefusal,
  reserveBotEmailSend,
  visibleMail,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { groupRowsIntoThreadSummaries, toMailMessage } from "./bot-mail-presentation.js";
import {
  effectiveThreadId,
  makeOutboundMessageId,
  makeReplyToAddress,
} from "./bot-mail-threading.js";

export const BOT_EMAIL_SEND_RECIPIENTS_MAX = 10;
export const BOT_EMAIL_SEND_TEXT_MAX_CHARS = 20_000;
export const BOT_EMAIL_SUBJECT_MAX_CHARS = 500;
const MAX_REFERENCES = 20;
const SEARCHED_FIELDS = ["fromAddress", "fromName", "subject", "text"] as const;
const DEFAULT_THREAD_LIMIT = 50;
const MAX_THREAD_SCAN_MESSAGES = 500;

type BotMailProviderDeps = {
  prisma: PrismaClient;
  email?: TransactionalEmailProvider;
  inboundEmailDomain?: string;
  notifyPeer?: (spaceId: string) => Promise<unknown>;
};

/** Build a Prisma where-clause + post-decrypt flag for searching BotEmailMessage rows. */
export async function buildBotEmailSearchQuery(
  prisma: PrismaClient,
  spaceId: string,
  query: string,
) {
  const plaintext = SEARCHED_FIELDS.map((field) => ({
    [field]: { contains: query, mode: "insensitive" as const },
  }));
  const encryption = contentEncryptionOf(prisma);
  const keyTokens = encryption
    ? await encryption.messageSearchTokens(spaceId, query, "prefix")
    : [];
  if (!keyTokens.length) return { where: { OR: plaintext }, check: false };
  const tokenSets = keyTokens.filter((tokens) => tokens.length);
  if (!tokenSets.length) return { where: {}, check: true };
  const encrypted = tokenSets.map((tokens) => ({ searchTokens: { hasEvery: tokens } }));
  return { where: { OR: [...encrypted, ...plaintext] }, check: true };
}

/** Check whether a decrypted BotEmailMessage matches a search query. */
export function botEmailMatchesQuery(
  email: { fromAddress: string; fromName: string; subject: string; text: string },
  query: string,
): boolean {
  return matchesSearchQuery(query, ...SEARCHED_FIELDS.map((field) => email[field]));
}

type SendBotEmailErrorCode =
  | "not_configured"
  | "forbidden"
  | "no_address"
  | "reply_not_found"
  | "invalid_recipients"
  | "too_many_recipients"
  | "missing_subject"
  | "text_too_long"
  | "interrupted"
  | "limit"
  | "too_many"
  | "disabled"
  | "unverified"
  | "recipient"
  | "send_failed";

type SendBotEmailCoreResult =
  | { ok: true; internal?: boolean; result: MailSendResult }
  | { ok: false; code: SendBotEmailErrorCode; message: string; existingId?: string };

/**
 * Shared send core for both BotMailProvider.send (UI/RPC) and `send_email` (bot tool).
 * Enforces owner-only auth, daily send limits (`reserveBotEmailSend`), outbound Message-ID,
 * plus-tagged Reply-To fallback, threadId assignment, and `readAt = now()`.
 */
export async function sendBotEmailCore(
  deps: BotMailProviderDeps,
  input: {
    actor: MailActor;
    bot: { id: string; spaceId: string; userId: string; name: string };
    to: string[];
    cc?: string[];
    subject?: string;
    text: string;
    inReplyToMessageId?: string;
    idempotencyKey?: string;
    secrets?: readonly string[];
    tool?: { run: MailRun | null };
  },
): Promise<SendBotEmailCoreResult> {
  const domain = deps.inboundEmailDomain;
  if (!deps.email || !domain) {
    return { ok: false, code: "not_configured", message: "This server can't send email." };
  }
  if (input.bot.spaceId !== input.actor.spaceId || input.bot.userId !== input.actor.userId) {
    return { ok: false, code: "forbidden", message: "Only the bot's owner can do that." };
  }
  const cc = input.cc ?? [];
  if (input.to.length === 0) {
    return { ok: false, code: "invalid_recipients", message: "Name at least one recipient." };
  }
  if (input.to.length + cc.length > BOT_EMAIL_SEND_RECIPIENTS_MAX) {
    return {
      ok: false,
      code: "too_many_recipients",
      message: `Send to at most ${BOT_EMAIL_SEND_RECIPIENTS_MAX} people at once.`,
    };
  }
  for (const addr of [...input.to, ...cc]) {
    if (!BotEmailRecipientSchema.safeParse(addr).success) {
      return { ok: false, code: "invalid_recipients", message: `Invalid recipient: ${addr}` };
    }
  }
  if (input.text.length === 0 || input.text.length > BOT_EMAIL_SEND_TEXT_MAX_CHARS) {
    return {
      ok: false,
      code: "text_too_long",
      message: "The email body is empty or exceeds the maximum length.",
    };
  }

  const domains = [...input.to, ...cc].map((addr) => addr.split("@")[1]!.toLowerCase());
  const localDomain = domain.toLowerCase();
  const internal =
    domains.includes(INTERNAL_MAIL_DOMAIN) ||
    (domains.includes(localDomain) &&
      (
        await deps.prisma.user.findUniqueOrThrow({
          where: { id: input.actor.userId },
          select: { botEmailLocalOnly: true },
        })
      ).botEmailLocalOnly);
  const auditRefusal = () =>
    recordInternalMailRefusal(
      deps.prisma,
      {
        actorUserId: input.actor.userId,
        senderSpaceId: input.bot.spaceId,
        senderBotId: input.bot.id,
      },
      "recipient",
    );
  if (
    internal &&
    (input.to.length !== 1 || cc.length || !input.idempotencyKey || (input.tool && !input.tool.run))
  ) {
    await auditRefusal();
    return {
      ok: false,
      code: "recipient",
      message: "This recipient isn't approved for this account.",
    };
  }
  const shared = internal && input.tool && !input.tool.run?.privateChat;
  const replyScope =
    internal && input.inReplyToMessageId && !shared
      ? await mailAccess(deps.prisma, input.actor)
      : null;
  if (internal && input.inReplyToMessageId && !shared && !replyScope?.enabled) {
    await auditRefusal();
    return {
      ok: false,
      code: "recipient",
      message: "This recipient isn't approved for this account.",
    };
  }
  const original =
    input.inReplyToMessageId && !shared
      ? await deps.prisma.botEmailMessage.findFirst({
          where: {
            id: input.inReplyToMessageId,
            botId: input.bot.id,
            spaceId: input.actor.spaceId,
            ...(internal
              ? {
                  internalOwnerId: input.actor.userId,
                  internalRevoked: false,
                  sent: false,
                  AND: visibleMail(input.actor, replyScope?.organizationId),
                }
              : { internalOwnerId: null }),
          },
          select: {
            id: true,
            threadId: true,
            subject: true,
            messageId: true,
            references: true,
            fromAddress: true,
            verified: true,
            sent: true,
            receivedAt: true,
          },
        })
      : null;
  if (input.inReplyToMessageId && !original && !shared) {
    if (internal) await auditRefusal();
    return { ok: false, code: "reply_not_found", message: "No email with that id in your inbox." };
  }

  const rawSubject =
    input.subject?.trim() ||
    (original
      ? /^re:/i.test(original.subject)
        ? original.subject
        : `Re: ${original.subject}`
      : "");
  const redactedSubject =
    input.secrets && input.secrets.length > 0
      ? redactSecrets(rawSubject, input.secrets)
      : rawSubject;
  const subject = redactedSubject.replace(/[\r\n]+/g, " ").slice(0, BOT_EMAIL_SUBJECT_MAX_CHARS);
  if (!subject) {
    if (internal) await auditRefusal();
    return { ok: false, code: "missing_subject", message: "Give the email a subject." };
  }

  const parent = original?.messageId ?? original?.references.at(-1);
  const references = original?.messageId
    ? [...original.references, original.messageId].slice(-MAX_REFERENCES)
    : (original?.references ?? []);

  const rowId = createRowId();
  const key = input.idempotencyKey ? `sent:${input.idempotencyKey}` : `sent:mail:${rowId}`;
  if (!internal && input.idempotencyKey) {
    const earlier = await deps.prisma.botEmailMessage.findUnique({
      where: { botId_key: { botId: input.bot.id, key } },
      select: { id: true },
    });
    if (earlier) {
      return {
        ok: false,
        code: "interrupted",
        message:
          "An earlier attempt to send this email was interrupted and may or may not have gone out. Tell your owner instead of sending it again.",
        existingId: earlier.id,
      };
    }
  }

  // Only a recent, authenticated incoming message authorizes a reply recipient.
  const verifiedReplySender =
    original?.verified &&
    !original.sent &&
    original.receivedAt.getTime() >= Date.now() - 30 * 24 * 60 * 60 * 1000 &&
    original.fromAddress.split("@").at(-1)?.toLowerCase() !== domain.toLowerCase()
      ? original.fromAddress
      : undefined;

  if (internal) {
    const delivered = await deliverInternalBotEmail(deps.prisma, {
      actorUserId: input.actor.userId,
      senderBotId: input.bot.id,
      senderSpaceId: input.bot.spaceId,
      recipient: input.to[0]!,
      subject,
      text: input.text,
      parentId: input.inReplyToMessageId,
      idempotencyKey: `${input.tool ? "tool" : "rpc"}:${input.idempotencyKey}`,
      run: input.tool?.run ?? undefined,
      inboundDomain: domain,
    });
    if (typeof delivered === "string") {
      const internalErrors = {
        disabled: ["disabled", "Email sending is paused for this account."],
        unverified: ["unverified", "Verify your account email before sending."],
        limit: [
          "limit",
          "Your account has reached its email allowance for the last 24 hours. Try again later.",
        ],
        burst: [
          "limit",
          "This mailbox has sent too many emails in the last minute. Try again shortly.",
        ],
        conflict: [
          "interrupted",
          "An earlier attempt used this request key with different content.",
        ],
        reply: ["reply_not_found", "No email with that id in your inbox."],
        thread_limit: ["reply_not_found", "Start a new email. This thread has reached its limit."],
        recipient: ["recipient", "This recipient isn't approved for this account."],
      } as const;
      const [code, message] = internalErrors[delivered];
      return { ok: false, code, message };
    }
    if (
      !delivered.replayed &&
      deps.notifyPeer &&
      delivered.recipientSpaceId !== input.actor.spaceId
    ) {
      await bestEffort(
        "publish recipient mail change",
        Promise.resolve().then(() => deps.notifyPeer!(delivered.recipientSpaceId)),
      );
    }
    return {
      ok: true,
      internal: true,
      result: {
        id: delivered.id,
        threadId: delivered.threadId,
        messageId: delivered.messageId,
        from: delivered.from,
        to: input.to,
        cc,
      },
    };
  }

  const emailAddr = await deps.prisma.botEmailAddress.findUnique({
    where: { botId: input.bot.id },
    select: { name: true },
  });
  if (!emailAddr)
    return { ok: false, code: "no_address", message: "You don't have an email address yet." };
  const address = `${emailAddr.name}@${domain}`;
  const threadId = original ? effectiveThreadId(original) : rowId;
  const outboundMessageId = makeOutboundMessageId(rowId, domain);
  const replyTo = makeReplyToAddress(emailAddr.name, threadId, domain);
  const now = new Date();
  const reserved = await reserveBotEmailSend(deps.prisma, {
    sentMessage: {
      id: rowId,
      spaceId: input.bot.spaceId,
      botId: input.bot.id,
      key,
      messageId: outboundMessageId,
      threadId,
      references,
      fromAddress: address,
      fromName: input.bot.name,
      verified: true,
      sent: true,
      readAt: now,
      to: input.to,
      cc,
      subject,
      text: input.text,
    },
    inboundDomain: domain,
    userId: input.bot.userId,
    botId: input.bot.id,
    recipients: [...input.to, ...cc],
    verifiedReplySender,
  });
  if (typeof reserved === "string") {
    const errors: Record<typeof reserved, string> = {
      limit: "Your account has reached its email allowance for the last 24 hours. Try again later.",
      too_many:
        "This email has more recipients than your account's allowance. Send to fewer recipients.",
      disabled: "Email sending is paused for this account.",
      unverified: "Verify your account email before sending.",
      recipient: "This recipient isn't approved for this account.",
      interrupted:
        "An earlier attempt with this request key may already have gone out. Do not send it again.",
    };
    return { ok: false, code: reserved, message: errors[reserved] };
  }

  // The Sent claim and quota already committed together before network delivery.
  const row = { id: rowId, threadId, messageId: outboundMessageId };

  const headers: Record<string, string> = { "Message-ID": outboundMessageId };
  if (parent) {
    headers["In-Reply-To"] = parent;
    headers.References = references.join(" ");
  }

  try {
    await deps.email.send({
      from: `"${input.bot.name.replace(/["\\\r\n]/g, "")}" <${address}>`,
      replyTo,
      to: input.to,
      ...(cc.length ? { cc } : {}),
      subject,
      text: input.text,
      headers,
    });
  } catch (error) {
    await bestEffort(
      "delete unsent bot email message after delivery error",
      deps.prisma.botEmailMessage.delete({ where: { id: row.id } }),
    );
    return {
      ok: false,
      code: "send_failed",
      message: `Sending failed (${error instanceof Error ? error.message : String(error)}). It most likely did not go out.`,
    };
  }

  return {
    ok: true,
    result: {
      id: row.id,
      threadId: row.threadId ?? threadId,
      messageId: row.messageId ?? outboundMessageId,
      from: address,
      to: input.to,
      cc,
    },
  };
}

/** Delete non-sent BotEmailMessage rows owned by the bot. */
export async function deleteBotEmailMessagesCore(
  prisma: PrismaClient,
  botId: string,
  ids: readonly string[],
): Promise<number> {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) return 0;
  const { count } = await prisma.botEmailMessage.deleteMany({
    where: { id: { in: uniqueIds }, botId, sent: false, internalOwnerId: null },
  });
  return count;
}

// Raw grouping and label locks must apply the same scope before LIMIT or mutation.
function mailVisibilitySql(actor: MailActor) {
  return Prisma.sql`(m."internalOwnerId" IS NULL OR (NOT m."internalRevoked" AND m."internalOwnerId"=${actor.userId} AND EXISTS (
    SELECT 1 FROM bots b JOIN spaces s ON s.id=b."spaceId"
    JOIN space_members sm ON sm."spaceId"=s.id AND sm."userId"=b."userId"
    JOIN member org ON org."organizationId"=s."organizationId" AND org."userId"=b."userId"
    JOIN "user" u ON u.id=b."userId"
    WHERE b.id=m."botId" AND b."userId"=${actor.userId} AND b."archivedAt" IS NULL
      AND s.id=m."spaceId" AND s."organizationId"=m."internalOrgId" AND s."pausedAt" IS NULL AND s."deletingAt" IS NULL
      AND sm.role='owner' AND org.role='owner' AND u."botEmailLocalOnly" AND u."emailVerified" AND u."deactivatedAt" IS NULL
  )))`;
}

export class BotMailProvider implements MailProvider {
  readonly id = "bot" as const;

  constructor(private readonly deps: BotMailProviderDeps) {}

  private async requireOwnedBot(actor: MailActor, mailboxId: string) {
    const bot = await this.deps.prisma.bot.findFirst({
      where: {
        id: mailboxId,
        spaceId: actor.spaceId,
        userId: actor.userId,
        archivedAt: null,
      },
      select: {
        id: true,
        spaceId: true,
        userId: true,
        name: true,
        color: true,
        avatarSet: true,
        emailAddress: { select: { name: true } },
      },
    });
    if (!bot) {
      throw new ClientError("NOT_FOUND", "Mailbox not found");
    }
    return bot;
  }

  async listMailboxes(actor: MailActor): Promise<MailMailbox[]> {
    const domain = this.deps.inboundEmailDomain;
    const access = await mailAccess(this.deps.prisma, actor);
    const enabled = Boolean(access?.enabled && domain && this.deps.email);
    if (enabled) {
      await this.deps.prisma
        .$executeRaw`UPDATE bots b SET "internalMailName"=bot_internal_mail_name()
        WHERE b."spaceId"=${actor.spaceId} AND b."userId"=${actor.userId} AND b."archivedAt" IS NULL AND b."internalMailName" IS NULL
        AND EXISTS (SELECT 1 FROM "user" u WHERE u.id=b."userId" AND u."botEmailInternalOrgId"=${access?.organizationId})`;
    }
    const bots = await this.deps.prisma.bot.findMany({
      where: {
        userId: actor.userId,
        spaceId: actor.spaceId,
        archivedAt: null,
        OR: [
          { emailAddress: { isNot: null } },
          ...(access
            ? [
                {
                  internalMailName: { not: null },
                  ...(enabled
                    ? {}
                    : {
                        emailMessages: {
                          some: {
                            internalOwnerId: actor.userId,
                            internalOrgId: access.organizationId,
                            internalRevoked: false,
                          },
                        },
                      }),
                },
              ]
            : []),
        ],
      },
      select: {
        id: true,
        internalMailName: true,
        name: true,
        color: true,
        avatarSet: true,
        emailAddress: { select: { name: true } },
      },
      orderBy: [{ pinned: "desc" }, { name: "asc" }],
    });
    if (bots.length === 0) return [];

    const unreadCounts = await this.deps.prisma.botEmailMessage.groupBy({
      by: ["botId"],
      where: {
        spaceId: actor.spaceId,
        botId: { in: bots.map((b) => b.id) },
        AND: visibleMail(actor, access?.organizationId),
        sent: false,
        readAt: null,
        archivedAt: null,
      },
      _count: { _all: true },
    });
    const unreadByBot = new Map(unreadCounts.map((row) => [row.botId, row._count._all]));

    return bots.map((bot) => ({
      id: bot.id,
      provider: "bot" as const,
      address: bot.emailAddress
        ? domain
          ? `${bot.emailAddress.name}@${domain}`
          : bot.emailAddress.name
        : `${bot.internalMailName}@${INTERNAL_MAIL_DOMAIN}`,
      ...(access || !bot.emailAddress
        ? { internalCanSend: enabled, ...(domain ? { internalDomain: domain.toLowerCase() } : {}) }
        : {}),
      displayName: bot.name,
      botId: bot.id,
      botColor: bot.color,
      botAvatarSet: bot.avatarSet,
      unreadCount: unreadByBot.get(bot.id) ?? 0,
    }));
  }

  async listThreads(actor: MailActor, input: MailListThreadsInput): Promise<MailThreadSummary[]> {
    let botIds: string[];
    if (input.mailboxId) {
      const bot = await this.requireOwnedBot(actor, input.mailboxId);
      botIds = [bot.id];
    } else {
      const mailboxes = await this.listMailboxes(actor);
      botIds = mailboxes.map((m) => m.id);
    }
    if (botIds.length === 0) return [];

    const org = (await mailAccess(this.deps.prisma, actor))?.organizationId;
    const visible = visibleMail(actor, org);
    const limit = input.limit ?? DEFAULT_THREAD_LIMIT;
    const searchText = input.search?.trim();

    let matchedPairs: Array<{ botId: string; threadId: string }>;
    if (searchText) {
      const search = await buildBotEmailSearchQuery(this.deps.prisma, actor.spaceId, searchText);
      const candidates = await this.deps.prisma.botEmailMessage.findMany({
        where: {
          spaceId: actor.spaceId,
          botId: { in: botIds },
          AND: visible,
          ...search.where,
        },
        orderBy: { receivedAt: "desc" },
        take: MAX_THREAD_SCAN_MESSAGES,
        select: {
          id: true,
          botId: true,
          threadId: true,
          fromAddress: true,
          fromName: true,
          subject: true,
          text: true,
        },
      });
      const matchingCandidates = search.check
        ? candidates.filter((row) => botEmailMatchesQuery(row, searchText))
        : candidates;
      const seen = new Set<string>();
      matchedPairs = [];
      for (const row of matchingCandidates) {
        const threadId = effectiveThreadId(row);
        const key = `${row.botId}:${threadId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        matchedPairs.push({ botId: row.botId, threadId });
      }
    } else {
      const havingClause = input.labelId
        ? Prisma.sql`BOOL_OR(EXISTS (
            SELECT 1 FROM "bot_email_message_labels" ml
            WHERE ml."messageId" = m.id AND ml."labelId" = ${input.labelId}
          ))`
        : input.folder === "sent"
          ? Prisma.sql`BOOL_OR(m.sent)`
          : input.folder === "archived"
            ? Prisma.sql`BOOL_AND(m."archivedAt" IS NOT NULL)`
            : input.folder === "unread"
              ? Prisma.sql`BOOL_OR(NOT m.sent AND m."readAt" IS NULL AND m."archivedAt" IS NULL)`
              : Prisma.sql`BOOL_OR(NOT m.sent AND m."archivedAt" IS NULL)`;

      matchedPairs = await this.deps.prisma.$queryRaw<Array<{ botId: string; threadId: string }>>(
        Prisma.sql`
          SELECT
            m."botId" AS "botId",
            COALESCE(m."threadId", m.id) AS "threadId"
          FROM "bot_email_messages" m
          WHERE m."spaceId" = ${actor.spaceId}
            AND m."botId" IN (${Prisma.join(botIds)}) AND ${mailVisibilitySql(actor)}
          GROUP BY m."botId", COALESCE(m."threadId", m.id)
          HAVING ${havingClause}
          ORDER BY MAX(m."receivedAt") DESC
          LIMIT ${limit}
        `,
      );
    }

    if (matchedPairs.length === 0) return [];

    const rows = await this.deps.prisma.botEmailMessage.findMany({
      where: {
        spaceId: actor.spaceId,
        AND: visible,
        OR: matchedPairs.map((pair) => ({
          botId: pair.botId,
          OR: [{ threadId: pair.threadId }, { id: pair.threadId, threadId: null }],
        })),
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        botId: true,
        threadId: true,
        messageId: true,
        references: true,
        fromAddress: true,
        fromName: true,
        to: true,
        cc: true,
        subject: true,
        text: true,
        sent: true,
        verified: true,
        internalOwnerId: true,
        readAt: true,
        archivedAt: true,
        receivedAt: true,
        attachments: true,
        labels: { select: { labelId: true } },
      },
    });

    return groupRowsIntoThreadSummaries(rows, {
      folder: input.folder,
      labelId: input.labelId,
      limit,
    });
  }

  async getThread(
    actor: MailActor,
    mailboxId: string,
    threadId: string,
  ): Promise<MailThreadDetail | null> {
    const bot = await this.requireOwnedBot(actor, mailboxId);
    const rows = await this.deps.prisma.botEmailMessage.findMany({
      where: {
        spaceId: actor.spaceId,
        botId: bot.id,
        AND: visibleMail(actor, (await mailAccess(this.deps.prisma, actor))?.organizationId),
        OR: [{ threadId }, { id: threadId, threadId: null }],
      },
      orderBy: [{ receivedAt: "asc" }, { id: "asc" }],
      select: {
        id: true,
        botId: true,
        threadId: true,
        messageId: true,
        references: true,
        fromAddress: true,
        fromName: true,
        to: true,
        cc: true,
        subject: true,
        text: true,
        sent: true,
        verified: true,
        internalOwnerId: true,
        readAt: true,
        archivedAt: true,
        receivedAt: true,
        attachments: true,
        labels: {
          select: {
            labelId: true,
            label: {
              select: { id: true, botId: true, name: true, color: true, createdAt: true },
            },
          },
        },
      },
    });

    if (rows.length === 0) return null;

    const labelMap = new Map<string, MailLabel>();
    for (const row of rows) {
      for (const link of row.labels) {
        if (!labelMap.has(link.label.id)) {
          labelMap.set(link.label.id, {
            id: link.label.id,
            mailboxId: link.label.botId,
            name: link.label.name,
            color: link.label.color,
            createdAt: link.label.createdAt.toISOString(),
          });
        }
      }
    }

    const messages = rows.map(toMailMessage);
    const subject = messages[0]?.subject ?? "";

    return {
      id: threadId,
      mailboxId: bot.id,
      subject,
      messages,
      labels: [...labelMap.values()].sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async setThreadState(
    actor: MailActor,
    input: MailThreadStateInput,
  ): Promise<{ threadId: string; updated: number }> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const threadFilter = {
      spaceId: actor.spaceId,
      botId: bot.id,
      AND: [visibleMail(actor, (await mailAccess(this.deps.prisma, actor))?.organizationId)],
      OR: [{ threadId: input.threadId }, { id: input.threadId, threadId: null }],
    };

    let throughFilter: Prisma.BotEmailMessageWhereInput = {};
    if (input.throughMessageId) {
      const boundary = await this.deps.prisma.botEmailMessage.findFirst({
        where: {
          ...threadFilter,
          id: input.throughMessageId,
        },
        select: { id: true, receivedAt: true },
      });
      if (!boundary) {
        throw new ClientError("NOT_FOUND", "Message not found in thread");
      }
      throughFilter = {
        AND: [
          ...threadFilter.AND,
          {
            OR: [
              { receivedAt: { lt: boundary.receivedAt } },
              { receivedAt: boundary.receivedAt, id: { lte: boundary.id } },
            ],
          },
        ],
      };
    }

    const now = new Date();
    let updated = 0;

    if (input.read !== undefined) {
      const res = await this.deps.prisma.botEmailMessage.updateMany({
        where: {
          ...threadFilter,
          ...throughFilter,
          ...(input.read ? { readAt: null } : { sent: false }),
        },
        data: { readAt: input.read ? now : null },
      });
      updated += res.count;
    }

    if (input.archived !== undefined) {
      const res = await this.deps.prisma.botEmailMessage.updateMany({
        where: {
          ...threadFilter,
          ...throughFilter,
        },
        data: { archivedAt: input.archived ? now : null },
      });
      updated = Math.max(updated, res.count);
    }

    return { threadId: input.threadId, updated };
  }

  async send(actor: MailActor, draft: MailDraft): Promise<MailSendResult> {
    const bot = await this.requireOwnedBot(actor, draft.mailboxId);
    const outcome = await sendBotEmailCore(this.deps, {
      actor,
      bot,
      to: draft.to,
      cc: draft.cc,
      subject: draft.subject,
      text: draft.text,
      inReplyToMessageId: draft.inReplyToMessageId,
      idempotencyKey: draft.idempotencyKey,
    });
    if (!outcome.ok) {
      if (outcome.code === "send_failed") {
        throw new Error(outcome.message);
      }
      const status =
        outcome.code === "forbidden"
          ? "FORBIDDEN"
          : outcome.code === "reply_not_found" || outcome.code === "no_address"
            ? "NOT_FOUND"
            : outcome.code === "interrupted"
              ? "CONFLICT"
              : "BAD_REQUEST";
      throw new ClientError(status, outcome.message);
    }
    return outcome.result;
  }

  async listLabels(actor: MailActor, mailboxId: string): Promise<MailLabel[]> {
    const bot = await this.requireOwnedBot(actor, mailboxId);
    const rows = await this.deps.prisma.emailLabel.findMany({
      where: { spaceId: actor.spaceId, botId: bot.id },
      orderBy: { name: "asc" },
    });
    return rows.map((row) => ({
      id: row.id,
      mailboxId: row.botId,
      name: row.name,
      color: row.color,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async createLabel(
    actor: MailActor,
    input: { mailboxId: string; name: string; color?: string | null },
  ): Promise<MailLabel> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const name = input.name.trim();
    if (!name || name.length > 60) {
      throw new ClientError("BAD_REQUEST", "Label name must be between 1 and 60 characters");
    }
    try {
      const row = await this.deps.prisma.emailLabel.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          name,
          color: input.color ?? null,
        },
      });
      return {
        id: row.id,
        mailboxId: row.botId,
        name: row.name,
        color: row.color,
        createdAt: row.createdAt.toISOString(),
      };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ClientError("CONFLICT", "A label with that name already exists");
      }
      throw error;
    }
  }

  async deleteLabel(
    actor: MailActor,
    input: { mailboxId: string; labelId: string },
  ): Promise<void> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const deleted = await this.deps.prisma.emailLabel.deleteMany({
      where: { id: input.labelId, spaceId: actor.spaceId, botId: bot.id },
    });
    if (deleted.count === 0) {
      throw new ClientError("NOT_FOUND", "Label not found");
    }
  }

  async setThreadLabels(
    actor: MailActor,
    input: { mailboxId: string; threadId: string; labelIds: string[]; runId?: string },
  ): Promise<MailLabel[]> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    const uniqueLabelIds = [...new Set(input.labelIds)];

    const validLabels =
      uniqueLabelIds.length > 0
        ? await this.deps.prisma.emailLabel.findMany({
            where: {
              spaceId: actor.spaceId,
              botId: bot.id,
              id: { in: uniqueLabelIds },
            },
            orderBy: { name: "asc" },
          })
        : [];

    if (validLabels.length !== uniqueLabelIds.length) {
      throw new ClientError("BAD_REQUEST", "One or more labels do not belong to this mailbox");
    }

    await this.deps.prisma.$transaction(async (tx) => {
      // Lock all message rows in this thread so concurrent label replacements serialize cleanly.
      const lockedMessages = await tx.$queryRaw<Array<{ id: string }>>(
        Prisma.sql`
          SELECT id FROM "bot_email_messages" m
          WHERE ${mailVisibilitySql(actor)} AND "spaceId" = ${actor.spaceId}
            AND "botId" = ${bot.id}
            AND COALESCE("threadId", id) = ${input.threadId}
          ORDER BY id ASC
          FOR UPDATE
        `,
      );
      if (lockedMessages.length === 0) {
        throw new ClientError("NOT_FOUND", "Thread not found");
      }
      const messageIds = lockedMessages.map((m) => m.id);
      await tx.botEmailMessageLabel.deleteMany({
        where: { messageId: { in: messageIds } },
      });
      if (uniqueLabelIds.length > 0) {
        await tx.botEmailMessageLabel.createMany({
          data: messageIds.flatMap((messageId) =>
            uniqueLabelIds.map((labelId) => ({
              messageId,
              labelId,
              runId: input.runId ?? null,
            })),
          ),
          skipDuplicates: true,
        });
      }
    });

    return validLabels.map((row) => ({
      id: row.id,
      mailboxId: row.botId,
      name: row.name,
      color: row.color,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  async deleteMessages(
    actor: MailActor,
    input: { mailboxId: string; messageIds: string[] },
  ): Promise<number> {
    const bot = await this.requireOwnedBot(actor, input.mailboxId);
    return deleteBotEmailMessagesCore(this.deps.prisma, bot.id, input.messageIds);
  }
}
