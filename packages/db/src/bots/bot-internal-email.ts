import { randomUUID } from "node:crypto";
import { BotEmailRecipientSchema } from "@rakazo/contracts";
import { retry } from "@rakazo/core";
import { recordAuditEventInTransaction } from "../account/audit-events.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { isLoopbackTestClient } from "../database/client.js";
import { JsonObject, readJsonColumn } from "../database/json-column.js";
import { createRowId } from "../database/row-id.js";
import { currentDbContext, runAsSystem } from "../database/row-security.js";
import { contentEncryptionOf } from "../encryption/content-encryption.js";
import { spaceKeyLockName } from "../encryption/content-keys.js";
import { crossSpaceCommunicationAllowed } from "../spaces/cross-space-communication.js";
import type { MailRun } from "./bot-mail-access.js";
import { authorizeMailRun, internalDeliveryEnabled } from "./bot-mail-access.js";
import {
  SMOKE_CHECK,
  SMOKE_REPLY,
  SMOKE_STEPS,
  smokeBinding,
  validSmoke,
} from "./bot-mail-manifest.js";
import { lockMailOwner, reserveRecipients } from "./bot-mail-quota.js";

export const INTERNAL_MAIL_DOMAIN = "bots.invalid";
const REASON = "deliver one owner's internal bot email";
const THREAD_LIMIT = 50;
type Tx = Prisma.TransactionClient;
type InternalMailCode =
  | "disabled"
  | "unverified"
  | "recipient"
  | "limit"
  | "burst"
  | "conflict"
  | "reply"
  | "thread_limit";
interface InternalMailInput {
  actorUserId: string;
  senderBotId: string;
  senderSpaceId: string;
  recipient: string;
  subject: string;
  text: string;
  parentId?: string;
  idempotencyKey: string;
  inboundDomain: string;
  run?: MailRun;
}
interface InternalMailResult {
  id: string;
  threadId: string;
  messageId: string;
  from: string;
  recipientBotId: string;
  recipientSpaceId: string;
  replayed: boolean;
}

/** Only the addressed bot is resolved; repeat the lookup after both bot locks are held. */
function targetBot(db: Pick<Tx, "bot">, input: InternalMailInput, organizationId: string) {
  const [name, domain] = input.recipient.split("@");
  if (
    !name ||
    !domain ||
    (domain !== INTERNAL_MAIL_DOMAIN && domain !== input.inboundDomain.toLowerCase())
  )
    return null;
  return db.bot.findFirst({
    where: {
      userId: input.actorUserId,
      archivedAt: null,
      space: { organizationId, pausedAt: null, deletingAt: null },
      ...(domain === INTERNAL_MAIL_DOMAIN
        ? { internalMailName: name }
        : { emailAddress: { name } }),
    },
    select: { id: true, spaceId: true },
  });
}

class KeyChanged extends Error {}
class KeyPreflightFailed extends Error {}

/** Executable scopes are short-lived. Audit and delivered mail follow their own retention. */
export async function pruneInternalMailSmokes(prisma: PrismaClient) {
  operatorOnly();
  const result = await prisma.botMailSmoke.deleteMany({
    where: { OR: [{ expiresAt: { lte: new Date() } }, { step: { gte: 6 } }] },
  });
  return { removed: result.count };
}

function operatorOnly() {
  if (currentDbContext()?.kind !== "system") throw new Error("Operator context required");
}

/** Temporary release interlock: a supplied approval reference is not independently verified. */
function diagnosticFixtureOnly(prisma: PrismaClient) {
  if (
    process.env.NODE_ENV !== "test" ||
    process.env.VERIFY_DATABASE !== "1" ||
    !isLoopbackTestClient(prisma)
  )
    throw new Error(
      "Diagnostic unavailable outside isolated local tests: approval verification pending",
    );
}

/** Registration records the operator's approval reference, never a user session. */
export async function registerInternalMailSmoke(
  prisma: PrismaClient,
  input: {
    ownerId: string;
    expectedEmail?: string;
    organizationId: string;
    charterHash: string;
    approvalRef: string;
    botIds: [string, string, string];
  },
) {
  operatorOnly();
  diagnosticFixtureOnly(prisma);
  await pruneInternalMailSmokes(prisma);
  if (
    !/^[a-f0-9]{64}$/.test(input.charterHash) ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(input.approvalRef) ||
    new Set(input.botIds).size !== 3
  )
    throw new Error("Invalid approval or bot scope");
  return prisma.$transaction(async (tx) => {
    const owner = await lockMailOwner(tx, input.ownerId);
    if (
      typeof owner === "string" ||
      owner.botEmailInternalOrgId !== input.organizationId ||
      !owner.botEmailLocalOnly ||
      (input.expectedEmail !== undefined &&
        owner.email.toLowerCase() !== input.expectedEmail.toLowerCase())
    )
      throw new Error("Internal policy unavailable");
    await tx.$queryRaw`SELECT id FROM bots WHERE id IN (${input.botIds[0]},${input.botIds[1]},${input.botIds[2]}) ORDER BY id FOR NO KEY UPDATE`;
    const bots = await tx.bot.findMany({
      where: {
        id: { in: input.botIds },
        userId: input.ownerId,
        archivedAt: null,
        internalMailName: { not: null },
        space: {
          organizationId: input.organizationId,
          pausedAt: null,
          deletingAt: null,
          memberships: {
            some: { userId: input.ownerId, role: "owner", member: { role: "owner" } },
          },
        },
      },
      select: { id: true, spaceId: true, internalMailName: true },
    });
    const ordered = input.botIds.map((id) => bots.find((bot) => bot.id === id));
    if (
      ordered.some((bot) => !bot) ||
      ordered[0]!.spaceId === ordered[1]!.spaceId ||
      !(await crossSpaceCommunicationAllowed(tx, input.botIds[0], input.botIds[1])) ||
      !(await crossSpaceCommunicationAllowed(tx, input.botIds[2], input.botIds[0]))
    )
      throw new Error("Diagnostic scope unavailable");
    const pending = await tx.botMailSmoke.findFirst({
      where: { ownerId: input.ownerId, step: { lt: 6 }, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    if (pending) throw new Error("An unexpired diagnostic already exists");
    const now = new Date();
    const manifest = await tx.botMailSmoke.create({
      data: {
        ownerId: input.ownerId,
        organizationId: input.organizationId,
        charterHash: input.charterHash,
        approvalRef: input.approvalRef,
        botIds: input.botIds,
        id: randomUUID(),
        spaceIds: ordered.map((bot) => bot!.spaceId),
        virtualNames: ordered.map((bot) => bot!.internalMailName!),
        expiresAt: new Date(now.getTime() + 1800000),
        createdAt: now,
      },
    });
    await recordAuditEventInTransaction(
      tx,
      {
        action: "bot_email.internal.diagnostic.registered",
        actor: { type: "system", label: "internal-mail-diagnostic" },
        organizationId: input.organizationId,
        metadata: {
          manifestId: manifest.id,
          approvalRef: input.approvalRef,
          charterHash: input.charterHash,
          scopeDigest: smokeBinding(manifest),
        },
      },
      { required: true },
    );
    return { manifestId: manifest.id };
  });
}

/** One invocation consumes one ordered action; no addresses or message text are accepted. */
export async function runInternalMailSmoke(
  prisma: PrismaClient,
  manifestId: string,
  inboundDomain: string,
) {
  operatorOnly();
  diagnosticFixtureOnly(prisma);
  await pruneInternalMailSmokes(prisma);
  const manifest = await prisma.botMailSmoke.findUnique({ where: { id: manifestId } });
  if (!manifest || !validSmoke(manifest) || !inboundDomain)
    throw new Error("Diagnostic unavailable");
  const step = manifest.step;
  const pair = SMOKE_STEPS[step]!;
  const senderBotId = manifest.botIds[pair[0]]!;
  const targetBotId = manifest.botIds[pair[1]]!;
  const scope = {
    internalOwnerId: manifest.ownerId,
    internalOrgId: manifest.organizationId,
    internalRevoked: false,
  };
  const key = `smoke:${manifest.id}:${step}`;
  let parentId: string | undefined;
  if (step % 2) {
    const previous = await prisma.botEmailMessage.findUnique({
      where: { botId_key: { botId: targetBotId, key: `int-s:smoke:${manifest.id}:${step - 1}` } },
      select: { id: true },
    });
    const inbox =
      previous &&
      (await prisma.botEmailMessage.findFirst({
        where: { ...scope, botId: senderBotId, key: `int-r:${previous.id}`, sent: false },
        select: { id: true },
      }));
    if (!inbox) throw new Error("Diagnostic parent unavailable");
    parentId = inbox.id;
  }
  const text = step % 2 ? SMOKE_REPLY : SMOKE_CHECK;
  const diagnostic: Diagnostic = {
    manifestId,
    step,
    check: async (tx) => {
      await tx.$queryRaw`SELECT id FROM bot_mail_smoke WHERE id=${manifest.id} FOR UPDATE`;
      const locked = await tx.botMailSmoke.findUnique({ where: { id: manifest.id } });
      if (
        !locked ||
        !validSmoke(locked) ||
        locked.step !== step ||
        JSON.stringify(locked) !== JSON.stringify(manifest)
      )
        return false;
      await tx.$queryRaw`SELECT id FROM bots WHERE id IN (${manifest.botIds[0]},${manifest.botIds[1]},${manifest.botIds[2]}) ORDER BY id FOR NO KEY UPDATE`;
      const bots = await tx.bot.findMany({
        where: {
          id: { in: manifest.botIds },
          userId: manifest.ownerId,
          archivedAt: null,
          space: {
            organizationId: manifest.organizationId,
            pausedAt: null,
            deletingAt: null,
            memberships: {
              some: { userId: manifest.ownerId, role: "owner", member: { role: "owner" } },
            },
          },
        },
        select: { id: true, spaceId: true, internalMailName: true },
      });
      if (
        manifest.botIds.some(
          (id, index) =>
            !bots.some(
              (bot) =>
                bot.id === id &&
                bot.spaceId === manifest.spaceIds[index] &&
                bot.internalMailName === manifest.virtualNames[index],
            ),
        )
      )
        return false;
      const registration = await tx.auditEvent.findFirst({
        where: {
          organizationId: manifest.organizationId,
          action: "bot_email.internal.diagnostic.registered",
          actorType: "system",
          metadata: { path: ["manifestId"], equals: manifest.id },
        },
        select: { id: true, metadata: true },
      });
      const evidence =
        registration &&
        readJsonColumn(
          JsonObject,
          registration.metadata,
          { table: "audit_events", column: "metadata", id: registration.id },
          { fallback: {} },
        );
      if (
        !evidence ||
        evidence.approvalRef !== manifest.approvalRef ||
        evidence.charterHash !== manifest.charterHash ||
        evidence.scopeDigest !== smokeBinding(manifest)
      )
        return false;
      const done = await tx.auditEvent.count({
        where: {
          organizationId: manifest.organizationId,
          action: "bot_email.internal.diagnostic.step",
          actorType: "system",
          metadata: { path: ["manifestId"], equals: manifest.id },
        },
      });
      if (done !== step) return false;
      const owner = await tx.user.findUniqueOrThrow({
        where: { id: manifest.ownerId },
        select: { botEmailDailyLimit: true },
      });
      const used = await tx.botEmailSend.aggregate({
        where: { userId: manifest.ownerId, sentAt: { gte: new Date(Date.now() - 86400000) } },
        _sum: { recipientCount: true },
      });
      if ((used._sum.recipientCount ?? 0) + SMOKE_STEPS.length - step > owner.botEmailDailyLimit)
        throw new Error("Diagnostic needs allowance for every remaining step");
      return true;
    },
    complete: async (tx, sentId, inboxId) => {
      if (manifest.expiresAt.getTime() <= Date.now())
        throw new Error("Diagnostic expired during delivery");
      const rows = await tx.botEmailMessage.findMany({
        where: { ...scope, id: { in: [sentId, inboxId] } },
        select: {
          id: true,
          text: true,
          subject: true,
          key: true,
          sent: true,
          botId: true,
          threadId: true,
          references: true,
        },
      });
      if (
        rows.length !== 2 ||
        rows.some((row) => row.text !== text || row.subject !== "Internal check") ||
        !rows.some(
          (row) =>
            row.id === sentId &&
            row.botId === senderBotId &&
            row.sent &&
            row.key === `int-s:${key}`,
        ) ||
        !rows.some(
          (row) =>
            row.id === inboxId &&
            row.botId === targetBotId &&
            !row.sent &&
            row.key === `int-r:${sentId}`,
        )
      )
        throw new Error("Diagnostic verification failed");
      const sent = rows.find((row) => row.id === sentId)!;
      const inbox = rows.find((row) => row.id === inboxId)!;
      if (!sent.threadId || !inbox.threadId || sent.threadId === inbox.threadId)
        throw new Error("Diagnostic local threads unavailable");
      if (parentId) {
        const parent = await tx.botEmailMessage.findFirst({
          where: { ...scope, id: parentId, botId: senderBotId, sent: false },
          select: { key: true, threadId: true, messageId: true },
        });
        const peer =
          parent &&
          (await tx.botEmailMessage.findFirst({
            where: { ...scope, id: parent.key.slice(6), botId: targetBotId, sent: true },
            select: { threadId: true },
          }));
        if (
          !parent?.messageId ||
          sent.threadId !== parent.threadId ||
          inbox.threadId !== peer?.threadId ||
          !sent.references.includes(parent.messageId) ||
          !inbox.references.includes(parent.messageId)
        )
          throw new Error("Diagnostic reply threads mismatch");
      }
      await recordAuditEventInTransaction(
        tx,
        {
          action: "bot_email.internal.diagnostic.step",
          actor: { type: "system", label: "internal-mail-diagnostic" },
          organizationId: manifest.organizationId,
          metadata: { manifestId: manifest.id, step, verified: true },
        },
        { required: true },
      );
      const updated = await tx.botMailSmoke.updateMany({
        where: { id: manifest.id, step },
        data: { step: { increment: 1 } },
      });
      if (updated.count !== 1) throw new Error("Diagnostic advancement failed");
      if (step === SMOKE_STEPS.length - 1)
        await tx.botMailSmoke.delete({ where: { id: manifest.id } });
    },
  };
  const result = await deliver(
    prisma,
    {
      actorUserId: manifest.ownerId,
      senderBotId,
      senderSpaceId: manifest.spaceIds[pair[0]]!,
      recipient: `${manifest.virtualNames[pair[1]]}@${INTERNAL_MAIL_DOMAIN}`,
      subject: "Internal check",
      text,
      parentId,
      idempotencyKey: key,
      inboundDomain,
    },
    diagnostic,
  );
  if (typeof result === "string") throw new Error(`Diagnostic refused: ${result}`);
  return { step: step + 1, verified: true };
}

export async function deliverInternalBotEmail(
  prisma: PrismaClient,
  input: InternalMailInput,
): Promise<InternalMailResult | InternalMailCode> {
  const result = await deliver(prisma, input);
  if (typeof result === "string") await recordInternalMailRefusal(prisma, input, result);
  return result;
}

/** A denial never resolves or identifies the destination in its audit trail. */
export async function recordInternalMailRefusal(
  prisma: PrismaClient,
  input: Pick<InternalMailInput, "actorUserId" | "senderSpaceId" | "senderBotId">,
  code: InternalMailCode,
) {
  const category =
    code === "limit" || code === "burst" || code === "thread_limit"
      ? "quota"
      : code === "conflict"
        ? "conflict"
        : code === "disabled" || code === "unverified"
          ? "policy"
          : "authorization";
  await runAsSystem("record an internal mail refusal in the caller's own Space", () =>
    prisma.$transaction(async (tx) => {
      const sender = await tx.bot.findFirst({
        where: { id: input.senderBotId, userId: input.actorUserId, spaceId: input.senderSpaceId },
        select: { id: true, space: { select: { organizationId: true } } },
      });
      const member =
        sender &&
        (await tx.spaceMember.findFirst({
          where: {
            spaceId: input.senderSpaceId,
            userId: input.actorUserId,
            role: "owner",
            member: { role: "owner" },
          },
          select: { id: true },
        }));
      if (!sender || !member) return;
      await recordAuditEventInTransaction(
        tx,
        {
          action: "bot_email.internal.denied",
          actor: { type: "bot", id: sender.id, label: "bot" },
          spaceId: input.senderSpaceId,
          organizationId: sender.space.organizationId,
          outcome: "denied",
          metadata: { category },
        },
        { required: true },
      );
    }),
  );
}

type Diagnostic = {
  manifestId: string;
  step: number;
  check: (tx: Tx) => Promise<boolean>;
  complete: (tx: Tx, sentId: string, inboxId: string) => Promise<void>;
};

async function deliver(
  prisma: PrismaClient,
  input: InternalMailInput,
  diagnostic?: Diagnostic,
): Promise<InternalMailResult | InternalMailCode> {
  if (!internalDeliveryEnabled()) return "disabled";
  const parsed = BotEmailRecipientSchema.safeParse(input.recipient);
  if (
    !parsed.success ||
    !input.subject.trim() ||
    input.subject.length > 500 ||
    !input.text.trim() ||
    input.text.length > 20000 ||
    !input.idempotencyKey ||
    (input.parentId !== undefined && !input.parentId.trim())
  )
    return "recipient";
  input = { ...input, recipient: parsed.data };
  const actor = { userId: input.actorUserId, spaceId: input.senderSpaceId };
  const ring = contentEncryptionOf(prisma)?.ring;
  if (!ring?.encryptWrites) return "recipient";
  return runAsSystem(REASON, async () => {
    const owner = await prisma.user.findUnique({
      where: { id: actor.userId },
      select: { botEmailInternalOrgId: true, botEmailLocalOnly: true },
    });
    const org = owner?.botEmailInternalOrgId;
    if (!org || !owner.botEmailLocalOnly) return "disabled";
    const target = await targetBot(prisma, input, org);
    if (!target || target.id === input.senderBotId) return "recipient";
    try {
      return await retry(
        async () => {
          let started = false;
          try {
            return await ring.withExistingKeys([actor.spaceId, target.spaceId], async (keys) => {
              started = true;
              return prisma.$transaction(
                async (tx): Promise<InternalMailResult | InternalMailCode> => {
                  const policy = await lockMailOwner(tx, actor.userId);
                  if (typeof policy === "string") return policy;
                  if (diagnostic && !(await diagnostic.check(tx))) return "recipient";
                  if (policy.botEmailInternalOrgId !== org || !policy.botEmailLocalOnly)
                    return "disabled";
                  if (!(await crossSpaceCommunicationAllowed(tx, input.senderBotId, target.id)))
                    return "recipient";
                  await tx.$queryRaw`SELECT name FROM bot_email_addresses WHERE "botId" IN (${input.senderBotId},${target.id}) ORDER BY name FOR SHARE`;
                  const spaces = await tx.$queryRaw<{ id: string }[]>`SELECT s.id FROM spaces s
              JOIN space_members sm ON sm."spaceId"=s.id
              JOIN member m ON m."organizationId"=s."organizationId" AND m."userId"=sm."userId"
              WHERE s.id IN (${actor.spaceId},${target.spaceId}) AND s."organizationId"=${org}
              AND sm."userId"=${actor.userId} AND m.role='owner' AND sm.role='owner'
              AND s."pausedAt" IS NULL AND s."deletingAt" IS NULL ORDER BY s.id FOR SHARE OF s,sm,m`;
                  if (spaces.length !== keys.size) return "recipient";
                  const sender = await tx.bot.findFirst({
                    where: { id: input.senderBotId, ...actor, archivedAt: null },
                    select: {
                      name: true,
                      emailAddress: { select: { name: true } },
                      internalMailName: true,
                    },
                  });
                  const recipient = await targetBot(tx, input, org);
                  if (
                    !sender ||
                    (!sender.emailAddress && !sender.internalMailName) ||
                    recipient?.id !== target.id ||
                    recipient.spaceId !== target.spaceId
                  )
                    return "recipient";
                  for (const space of spaces) {
                    // Held to the end of this transaction: a rotation waits, then the next
                    // delivery sees its version and retries with it.
                    await tx.$queryRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${spaceKeyLockName(space.id)}, 0))::text AS "lock"`;
                    const [latest] = await tx.$queryRaw<
                      { id: string }[]
                    >`SELECT id FROM space_keys WHERE "spaceId"=${space.id} ORDER BY version DESC LIMIT 1 FOR SHARE`;
                    if (!latest || latest.id !== keys.get(space.id)) throw new KeyChanged();
                  }
                  if (
                    input.run &&
                    !(await authorizeMailRun(tx, actor, input.senderBotId, input.run, input))
                  )
                    return "recipient";
                  const from = sender.emailAddress
                    ? `${sender.emailAddress.name}@${input.inboundDomain}`
                    : `${sender.internalMailName}@${INTERNAL_MAIL_DOMAIN}`;
                  const key = `int-s:${input.idempotencyKey}`;
                  // An external attempt made before enrollment still owns the original request,
                  // whether its Sent item exists or only the quota record of a failed SMTP call
                  // that may have gone out.
                  const routeKey = /^(?:rpc|tool):(.+)$/.exec(input.idempotencyKey)?.[1];
                  const external = routeKey && {
                    botId: input.senderBotId,
                    key: `sent:${routeKey}`,
                  };
                  if (
                    external &&
                    ((await tx.botEmailMessage.findUnique({
                      where: { botId_key: external },
                      select: { id: true },
                    })) ||
                      (await tx.botEmailSend.findFirst({
                        where: { botId: external.botId, requestKey: external.key },
                        select: { id: true },
                      })))
                  )
                    return "conflict";
                  const scope = {
                    internalOwnerId: actor.userId,
                    internalOrgId: org,
                    internalRevoked: false,
                  };
                  const botId = input.senderBotId;
                  const earlier = await tx.botEmailMessage.findUnique({
                    where: { botId_key: { botId, key } },
                    select: {
                      id: true,
                      threadId: true,
                      messageId: true,
                      fromAddress: true,
                      subject: true,
                      text: true,
                      to: true,
                      internalPeerBotId: true,
                      internalParentId: true,
                      internalRevoked: true,
                      internalOwnerId: true,
                      internalOrgId: true,
                    },
                  });
                  const peer = { recipientBotId: target.id, recipientSpaceId: target.spaceId };
                  if (earlier) {
                    if (diagnostic) return "conflict";
                    if (
                      earlier.internalRevoked ||
                      earlier.internalOwnerId !== actor.userId ||
                      earlier.internalOrgId !== org ||
                      earlier.internalPeerBotId !== target.id ||
                      !earlier.messageId ||
                      !earlier.threadId ||
                      earlier.subject !== input.subject ||
                      earlier.text !== input.text ||
                      earlier.to.length !== 1 ||
                      earlier.to[0] !== input.recipient ||
                      (earlier.internalParentId ?? undefined) !== input.parentId
                    )
                      return "conflict";
                    return {
                      ...peer,
                      id: earlier.id,
                      threadId: earlier.threadId,
                      messageId: earlier.messageId,
                      from: earlier.fromAddress,
                      replayed: true,
                    };
                  }
                  const id = createRowId();
                  const inboxId = createRowId();
                  let threadId = id;
                  let peerThread = inboxId;
                  let references: string[] = [];
                  if (input.parentId) {
                    const parent = await tx.botEmailMessage.findFirst({
                      where: {
                        ...scope,
                        id: input.parentId,
                        botId,
                        spaceId: actor.spaceId,
                        sent: false,
                        internalPeerBotId: target.id,
                      },
                      select: { key: true, threadId: true, messageId: true, references: true },
                    });
                    if (!parent?.threadId || !parent.messageId || !parent.key.startsWith("int-r:"))
                      return "reply";
                    const other = await tx.botEmailMessage.findFirst({
                      where: {
                        ...scope,
                        id: parent.key.slice(6),
                        botId: target.id,
                        spaceId: target.spaceId,
                        sent: true,
                        internalPeerBotId: botId,
                        messageId: parent.messageId,
                      },
                      select: { threadId: true },
                    });
                    if (!other?.threadId) return "reply";
                    threadId = parent.threadId;
                    peerThread = other.threadId;
                    for (const pair of [
                      { botId, threadId },
                      { botId: target.id, threadId: peerThread },
                    ]) {
                      if (
                        (await tx.botEmailMessage.count({ where: { ...scope, ...pair } })) >=
                        THREAD_LIMIT
                      )
                        return "thread_limit";
                    }
                    references = [...parent.references, parent.messageId].slice(-20);
                  }
                  // now() is transaction start, before a possible lock wait. Order both copies
                  // after every committed row in either local thread, including equal-ms ties.
                  const [stamp] = await tx.$queryRaw<{ receivedAt: Date }[]>`SELECT GREATEST(
                    date_trunc('milliseconds',clock_timestamp())::timestamp,
                    COALESCE(MAX("receivedAt")+interval '1 millisecond','-infinity'::timestamp)
                    ) AS "receivedAt" FROM bot_email_messages
                    WHERE ("botId"=${botId} AND "threadId"=${threadId})
                       OR ("botId"=${target.id} AND "threadId"=${peerThread})`;
                  if (!stamp) throw new Error("Delivery timestamp unavailable");
                  const receivedAt = stamp.receivedAt;
                  const reserved = await reserveRecipients(
                    tx,
                    actor.userId,
                    botId,
                    policy.botEmailDailyLimit,
                    1,
                    new Date(),
                    4,
                  );
                  if (typeof reserved === "string") return reserved;
                  const messageId = `<${id}@${INTERNAL_MAIL_DOMAIN}>`;
                  const common = {
                    ...scope,
                    receivedAt,
                    messageId,
                    references,
                    fromAddress: from,
                    fromName: sender.name,
                    verified: false,
                    to: [input.recipient],
                    cc: [],
                    subject: input.subject,
                    text: input.text,
                    attachments: [],
                  };
                  await tx.botEmailMessage.create({
                    data: {
                      ...common,
                      id,
                      spaceId: actor.spaceId,
                      botId,
                      key,
                      threadId,
                      sent: true,
                      readAt: new Date(),
                      internalPeerBotId: target.id,
                      internalParentId: input.parentId,
                    },
                    select: { id: true },
                  });
                  await tx.botEmailMessage.create({
                    data: {
                      ...common,
                      id: inboxId,
                      spaceId: target.spaceId,
                      botId: target.id,
                      key: `int-r:${id}`,
                      threadId: peerThread,
                      sent: false,
                      internalPeerBotId: botId,
                    },
                    select: { id: true },
                  });
                  const deliveryId = randomUUID();
                  for (const [action, spaceId, rowId] of [
                    ["sent", actor.spaceId, id],
                    ["received", target.spaceId, inboxId],
                  ] as const) {
                    await recordAuditEventInTransaction(
                      tx,
                      {
                        action: `bot_email.internal.${action}`,
                        actor: diagnostic
                          ? { type: "system", label: "internal-mail-diagnostic" }
                          : action === "sent"
                            ? { type: "bot", id: botId, label: "bot" }
                            : { type: "system", label: "internal-mail" },
                        spaceId,
                        userId: actor.userId,
                        target: { type: "bot_email", id: rowId },
                        metadata: { deliveryId },
                      },
                      { required: true },
                    );
                  }
                  if (diagnostic) await diagnostic.complete(tx, id, inboxId);
                  return { ...peer, id, threadId, messageId, from, replayed: false };
                },
              );
            });
          } catch (error) {
            if (!started) throw new KeyPreflightFailed();
            throw error;
          }
        },
        {
          attempts: 2,
          delayMs: 0,
          retryable: (error) => error instanceof KeyChanged || error instanceof KeyPreflightFailed,
        },
      );
    } catch (error) {
      if (!(error instanceof KeyChanged) && !(error instanceof KeyPreflightFailed)) throw error;
      return "recipient";
    }
  });
}
