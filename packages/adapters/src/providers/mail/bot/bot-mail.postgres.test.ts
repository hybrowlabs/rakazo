import { randomBytes } from "node:crypto";
import { approvalEffectKey } from "@rakazo/core/node/approval-effect-key";
import { deferred } from "@rakazo/core/test-async";
import type { PrismaClient } from "@rakazo/db";
import {
  asSystem,
  bootstrapUserSpace,
  contentEncryptionOf,
  createDb,
  deliverInternalBotEmail,
  internalMailStatus,
  LocalKeyProvider,
  removeSpaceMember,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadApprovedEffects, recordEffect } from "../../../runs/lifecycle/run-effects.js";
import { gateToolCall } from "../../../runs/tools/run-tool-gate.js";
import { resolveToolRequest } from "../../../runs/tools/run-tool-request.js";
import { emailTools } from "../../../runs/tools/run-tools-email.js";
import {
  restoreTurnCheckpoint,
  serializeTurnCheckpoint,
} from "../../../runs/turn/turn-checkpoint.js";
import { BotMailProvider, resolveInboundThread } from "./index.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;
const DOMAIN = "bots.test";

describePostgres("BotMailProvider & mail schema (PostgreSQL)", () => {
  const suffix = `${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const users: string[] = [];
  const names: string[] = [];
  const masterKey = randomBytes(32);
  const openWorker = () =>
    createDb(databaseUrl!, {
      encryptContent: true,
      keyProvider: new LocalKeyProvider([{ id: "fixture", key: masterKey }]),
    });
  let db: ReturnType<typeof createDb>;
  let prisma: PrismaClient;
  let system: PrismaClient;
  let sequence = 0;

  async function signup(label: string) {
    const userId = `bot-mail-${++sequence}-${label}-${suffix}`;
    users.push(userId);
    await system.user.create({
      data: { id: userId, name: label, email: `${userId}@example.test`, emailVerified: true },
    });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    return { userId, spaceId };
  }

  async function createBotWithEmail(owner: { userId: string; spaceId: string }, label: string) {
    const bot = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: label, color: "blue" },
    });
    const emailName = `${label.toLowerCase()}-${++sequence}-${suffix}`.slice(0, 48);
    names.push(emailName);
    await system.botEmailAddress.create({ data: { name: emailName, botId: bot.id } });
    return { bot, address: `${emailName}@${DOMAIN}` };
  }

  beforeEach(() => {
    vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", "true");
  });

  beforeAll(() => {
    db = openWorker();
    prisma = db.prisma;
    system = asSystem(prisma);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await system.botEmailAddress.deleteMany({ where: { name: { in: names } } });
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });

  it("has the partial active-inbox index on bot_email_messages", async () => {
    const indexes = await system.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE tablename = 'bot_email_messages'
        AND indexname = 'bot_email_messages_botId_receivedAt_active_idx'
    `;
    expect(indexes).toHaveLength(1);
    expect(indexes[0]?.indexdef).toContain('WHERE ("archivedAt" IS NULL)');
  });

  it("enforces RLS on email_labels and bot_email_message_labels across Spaces", async () => {
    const ownerA = await signup("rls-a");
    const ownerB = await signup("rls-b");
    const { bot: botA } = await createBotWithEmail(ownerA, "BotA");

    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });

    const label = await runAsTenant(ownerA, () =>
      provider.createLabel(ownerA, { mailboxId: botA.id, name: "VIP" }),
    );
    const msg = await system.botEmailMessage.create({
      data: {
        spaceId: ownerA.spaceId,
        botId: botA.id,
        key: `k-rls-${suffix}`,
        fromAddress: "sender@example.test",
        fromName: "Sender",
        verified: true,
        to: ["bota@bots.test"],
        cc: [],
        subject: "Secret",
        text: "Hello",
      },
    });
    await runAsTenant(ownerA, () =>
      provider.setThreadLabels(ownerA, {
        mailboxId: botA.id,
        threadId: msg.id,
        labelIds: [label.id],
      }),
    );

    // Space B cannot see Space A's labels or message-label links under RLS.
    const labelsVisibleToB = await runAsTenant(ownerB, () => prisma.emailLabel.findMany());
    const linksVisibleToB = await runAsTenant(ownerB, () => prisma.botEmailMessageLabel.findMany());
    expect(labelsVisibleToB).toEqual([]);
    expect(linksVisibleToB).toEqual([]);
  });

  it("enforces owner-only authorization within a shared Space", async () => {
    const owner = await signup("shared-owner");
    const peer = await signup("shared-peer");
    const space = await system.space.findUniqueOrThrow({
      where: { id: owner.spaceId },
      select: { organizationId: true },
    });
    // Joining the organization also adds the peer to its default Space (the owner's) as a member.
    await system.member.create({
      data: {
        id: `m-peer-${suffix}`,
        organizationId: space.organizationId,
        userId: peer.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    const peerMembership = await system.spaceMember.findUniqueOrThrow({
      where: { spaceId_userId: { spaceId: owner.spaceId, userId: peer.userId } },
      select: { role: true },
    });
    expect(peerMembership.role).toBe("member");
    const { bot } = await createBotWithEmail(owner, "PrivateBot");
    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });

    const peerActor = { spaceId: owner.spaceId, userId: peer.userId };
    const peerMailboxes = await runAsTenant(peerActor, () => provider.listMailboxes(peerActor));
    expect(peerMailboxes).toEqual([]);

    await expect(
      runAsTenant(peerActor, () => provider.listLabels(peerActor, bot.id)),
    ).rejects.toThrow(/Mailbox not found/);
  });

  it("threads inbound replies by References/Message-ID and merges out-of-order arrivals", async () => {
    const owner = await signup("threading");
    const { bot } = await createBotWithEmail(owner, "ThreadBot");

    // Message 1 arrives first with its own messageId.
    const m1 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `k1-${suffix}`,
        messageId: `<m1-${suffix}@ext.test>`,
        references: [],
        fromAddress: "alice@ext.test",
        fromName: "Alice",
        verified: true,
        to: ["threadbot@bots.test"],
        cc: [],
        subject: "Project",
        text: "First",
        receivedAt: new Date("2026-01-01T10:00:00Z"),
      },
    });
    // Note m1.threadId is null — fallback is m1.id.
    const resolved2 = await resolveInboundThread(system, {
      botId: bot.id,
      messageId: `<m2-${suffix}@ext.test>`,
      references: [`<m1-${suffix}@ext.test>`],
    });
    expect(resolved2).toBe(m1.id);

    // Separate existing thread: untrusted References listing both threads picks the most recent
    // match without merging the two existing threads together.
    const m3 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `k3-${suffix}`,
        messageId: `<m3-${suffix}@ext.test>`,
        references: [],
        fromAddress: "alice@ext.test",
        fromName: "Alice",
        verified: true,
        to: ["threadbot@bots.test"],
        cc: [],
        subject: "Unrelated",
        text: "Separate thread",
        receivedAt: new Date("2026-01-01T10:10:00Z"),
      },
    });

    const resolvedBest = await resolveInboundThread(system, {
      botId: bot.id,
      messageId: `<m4-${suffix}@ext.test>`,
      references: [`<m1-${suffix}@ext.test>`, `<m3-${suffix}@ext.test>`],
    });
    expect(resolvedBest).toBe(m3.id);

    const unchangedM1 = await system.botEmailMessage.findUniqueOrThrow({ where: { id: m1.id } });
    expect(unchangedM1.threadId).toBeNull();
  });

  it("guards against archiving an unseen reply via throughMessageId", async () => {
    const owner = await signup("race-guard");
    const { bot } = await createBotWithEmail(owner, "GuardBot");
    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });

    const m1 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `g1-${suffix}`,
        threadId: `thr-guard-${suffix}`,
        fromAddress: "bob@ext.test",
        fromName: "Bob",
        verified: true,
        to: ["guard@bots.test"],
        cc: [],
        subject: "Update",
        text: "First message",
        receivedAt: new Date("2026-01-01T10:00:00Z"),
      },
    });
    // Unseen reply arrives after the user loaded m1.
    const m2 = await system.botEmailMessage.create({
      data: {
        spaceId: owner.spaceId,
        botId: bot.id,
        key: `g2-${suffix}`,
        threadId: `thr-guard-${suffix}`,
        fromAddress: "bob@ext.test",
        fromName: "Bob",
        verified: true,
        to: ["guard@bots.test"],
        cc: [],
        subject: "Re: Update",
        text: "Urgent follow-up!",
        receivedAt: new Date("2026-01-01T10:01:00Z"),
      },
    });

    await runAsTenant(owner, () =>
      provider.setThreadState(owner, {
        mailboxId: bot.id,
        threadId: `thr-guard-${suffix}`,
        throughMessageId: m1.id,
        archived: true,
        read: true,
      }),
    );

    const [afterM1, afterM2] = await Promise.all([
      system.botEmailMessage.findUniqueOrThrow({ where: { id: m1.id } }),
      system.botEmailMessage.findUniqueOrThrow({ where: { id: m2.id } }),
    ]);
    expect(afterM1.archivedAt).not.toBeNull();
    expect(afterM1.readAt).not.toBeNull();
    // Unseen reply stays active and unread in the inbox!
    expect(afterM2.archivedAt).toBeNull();
    expect(afterM2.readAt).toBeNull();

    const inbox = await runAsTenant(owner, () =>
      provider.listThreads(owner, { mailboxId: bot.id, folder: "inbox" }),
    );
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.unread).toBe(true);
  });

  it("keeps an in-flight synthetic SMTP claim visible across enrollment and retry", async () => {
    const actor = await signup("in-flight");
    const { bot } = await createBotWithEmail(actor, "External");
    const peer = await createBotWithEmail(actor, "Peer");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailAllowedRecipients: [peer.address] },
    });
    const entered = deferred<void>();
    const finish = deferred<void>();
    let sends = 0;
    const provider = new BotMailProvider({
      prisma,
      inboundEmailDomain: DOMAIN,
      email: {
        send: async () => {
          sends++;
          entered.resolve();
          await finish.promise;
        },
      } as never,
    });
    const draft = {
      mailboxId: bot.id,
      to: [peer.address],
      subject: "Check",
      text: "Fixture",
      idempotencyKey: crypto.randomUUID(),
    };
    const first = runAsTenant(actor, () => provider.send(actor, draft));
    await entered.promise;
    try {
      expect(
        await system.botEmailMessage.count({
          where: { botId: bot.id, key: `sent:${draft.idempotencyKey}` },
        }),
      ).toBe(1);
      await system.user.update({
        where: { id: actor.userId },
        data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
      });
      await expect(runAsTenant(actor, () => provider.send(actor, draft))).rejects.toThrow(
        /earlier attempt/i,
      );
      expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(1);
      expect(await system.botEmailMessage.count({ where: { botId: peer.bot.id } })).toBe(0);
      expect(sends).toBe(1);
    } finally {
      finish.resolve();
      await first;
    }
  });

  it("does not deliver locally a request whose SMTP outcome was uncertain", async () => {
    const actor = await signup("uncertain");
    const { bot } = await createBotWithEmail(actor, "External");
    const peer = await createBotWithEmail(actor, "Peer");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailAllowedRecipients: [peer.address] },
    });
    const provider = new BotMailProvider({
      prisma,
      inboundEmailDomain: DOMAIN,
      email: {
        send: async () => {
          throw new Error("connection reset after the message was handed over");
        },
      } as never,
    });
    const draft = {
      mailboxId: bot.id,
      to: [peer.address],
      subject: "Check",
      text: "Fixture",
      idempotencyKey: crypto.randomUUID(),
    };
    await expect(runAsTenant(actor, () => provider.send(actor, draft))).rejects.toThrow(
      /Sending failed/,
    );
    await expect(runAsTenant(actor, () => provider.send(actor, draft))).rejects.toThrow(
      /earlier attempt/i,
    );
    // The failed call leaves no Sent item, but its quota record keeps the request key.
    expect(await system.botEmailMessage.count({ where: { botId: bot.id } })).toBe(0);
    expect(
      await system.botEmailSend.count({
        where: { userId: actor.userId, requestKey: `sent:${draft.idempotencyKey}` },
      }),
    ).toBe(1);

    await db.contentKeys.current(actor.spaceId);
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    await expect(runAsTenant(actor, () => provider.send(actor, draft))).rejects.toThrow(
      /earlier attempt/i,
    );
    expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(1);
    expect(await system.botEmailMessage.count({ where: { botId: peer.bot.id } })).toBe(0);
    // Advance past quota expiry and force pruning with a different successful delivery.
    await system.botEmailSend.updateMany({
      where: { userId: actor.userId },
      data: { sentAt: new Date(0) },
    });
    await system.user.update({ where: { id: actor.userId }, data: { botEmailDailyLimit: 1 } });
    await runAsTenant(actor, () =>
      provider.send(actor, { ...draft, idempotencyKey: crypto.randomUUID() }),
    );
    await expect(runAsTenant(actor, () => provider.send(actor, draft))).rejects.toThrow(
      /earlier attempt/i,
    );
    expect(await system.botEmailMessage.count({ where: { botId: peer.bot.id } })).toBe(1);
  });

  it.each(["rpc", "tool"])(
    "does not redeliver an external %s request after local enrollment",
    async (origin) => {
      const actor = await signup(`transition-${origin}`);
      const { bot } = await createBotWithEmail(actor, "Sender");
      const peer = await createBotWithEmail(actor, "Peer");
      const requestKey = crypto.randomUUID();
      await system.botEmailMessage.create({
        data: {
          spaceId: actor.spaceId,
          botId: bot.id,
          key: `sent:${requestKey}`,
          messageId: "<previous@example.test>",
          references: [],
          fromAddress: "sender@bots.test",
          fromName: "Sender",
          verified: false,
          sent: true,
          to: [peer.address],
          cc: [],
          subject: "Check",
          text: "Fixture",
        },
      });
      await system.botEmailSend.create({
        data: { userId: actor.userId, botId: bot.id, recipientCount: 1 },
      });
      await system.user.update({
        where: { id: actor.userId },
        data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
      });
      await db.contentKeys.current(actor.spaceId);
      const result = await deliverInternalBotEmail(prisma, {
        actorUserId: actor.userId,
        senderBotId: bot.id,
        senderSpaceId: actor.spaceId,
        recipient: peer.address,
        subject: "Check",
        text: "Fixture",
        idempotencyKey: `${origin}:${requestKey}`,
        inboundDomain: DOMAIN,
      });
      expect(result).toBe("conflict");
      expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(1);
      expect(await system.botEmailMessage.count({ where: { botId: peer.bot.id } })).toBe(0);
    },
  );

  it("assigns a shared monotonic delivery timestamp after the existing local thread boundary", async () => {
    const actor = await signup("ordering");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "Left");
    const peer = await createBotWithEmail(actor, "Right");
    await db.contentKeys.current(actor.spaceId);
    const base = {
      actorUserId: actor.userId,
      senderBotId: bot.id,
      senderSpaceId: actor.spaceId,
      recipient: peer.address,
      subject: "Check",
      text: "Fixture",
      idempotencyKey: "rpc:ordered-first",
      inboundDomain: DOMAIN,
    };
    const sent = await deliverInternalBotEmail(prisma, base);
    expect(typeof sent).not.toBe("string");
    const inbox = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: peer.bot.id, sent: false },
    });
    // A committed row ahead of transaction-start time must still precede the next reply.
    const boundary = new Date(Date.now() + 60000);
    await system.botEmailMessage.updateMany({
      where: { messageId: inbox.messageId },
      data: { receivedAt: boundary },
    });
    const reply = await deliverInternalBotEmail(prisma, {
      ...base,
      senderBotId: peer.bot.id,
      recipient: "unused@bots.invalid",
      idempotencyKey: "rpc:ordered-reply",
      parentId: inbox.id,
    });
    expect(reply).toBe("recipient");
    const leftAddress = await system.botEmailAddress.findUniqueOrThrow({
      where: { botId: bot.id },
    });
    const delivered = await deliverInternalBotEmail(prisma, {
      ...base,
      senderBotId: peer.bot.id,
      recipient: `${leftAddress.name}@${DOMAIN}`,
      idempotencyKey: "rpc:ordered-reply",
      parentId: inbox.id,
    });
    expect(typeof delivered).not.toBe("string");
    const rows = await system.botEmailMessage.findMany({
      where: { internalOwnerId: actor.userId, NOT: { messageId: inbox.messageId } },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0]!.receivedAt.getTime()).toBeGreaterThan(boundary.getTime());
    expect(rows[0]!.receivedAt).toEqual(rows[1]!.receivedAt);
    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });
    await runAsTenant(actor, () =>
      provider.setThreadState(actor, {
        mailboxId: bot.id,
        threadId: inbox.key.slice(6),
        throughMessageId: inbox.key.slice(6),
        archived: true,
        read: true,
      }),
    );
    const unseen = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: bot.id, sent: false },
    });
    expect(unseen.archivedAt).toBeNull();
    expect(unseen.readAt).toBeNull();
  });

  it("rolls back the first copy and reservation when sealing the Inbox fails", async () => {
    const actor = await signup("rollback");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "Sent");
    const peer = await createBotWithEmail(actor, "Inbox");
    const ring = db.contentKeys;
    await ring.current(actor.spaceId);
    const current = ring.current.bind(ring);
    let seals = 0;
    const spy = vi.spyOn(ring, "current").mockImplementation(async (...args) => {
      if (++seals === 2) throw new Error("Synthetic Inbox sealing failure");
      return current(...args);
    });
    try {
      await expect(
        deliverInternalBotEmail(prisma, {
          actorUserId: actor.userId,
          senderSpaceId: actor.spaceId,
          senderBotId: bot.id,
          inboundDomain: DOMAIN,
          recipient: peer.address,
          subject: "Check",
          text: "No action.",
          idempotencyKey: "rpc:rollback",
        }),
      ).rejects.toThrow("Synthetic Inbox sealing failure");
      expect(seals).toBe(2);
      expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(0);
      expect(await system.botEmailMessage.count({ where: { internalOwnerId: actor.userId } })).toBe(
        0,
      );
      expect(
        await system.auditEvent.count({
          where: {
            spaceId: actor.spaceId,
            action: { in: ["bot_email.internal.sent", "bot_email.internal.received"] },
          },
        }),
      ).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a recipient transferred after preflight and before delivery", async () => {
    const actor = await signup("transfer");
    const next = await signup("replacement");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "Original");
    const peer = await createBotWithEmail(actor, "Moved");
    const ring = db.contentKeys;
    await ring.current(actor.spaceId);
    const preflight = ring.withExistingKeys.bind(ring);
    const spy = vi.spyOn(ring, "withExistingKeys").mockImplementation((spaces, work) =>
      preflight(spaces, async (versions) => {
        await system.bot.update({ where: { id: peer.bot.id }, data: { userId: next.userId } });
        return work(versions);
      }),
    );
    try {
      expect(
        await deliverInternalBotEmail(prisma, {
          actorUserId: actor.userId,
          senderSpaceId: actor.spaceId,
          senderBotId: bot.id,
          inboundDomain: DOMAIN,
          recipient: peer.address,
          subject: "Check",
          text: "No action.",
          idempotencyKey: "rpc:transfer",
        }),
      ).toBe("recipient");
      expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(0);
      expect(await system.botEmailMessage.count({ where: { internalOwnerId: actor.userId } })).toBe(
        0,
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("retries a key rotation between preflight and delivery without double-charging", async () => {
    const actor = await signup("rotation");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "Source");
    const peer = await createBotWithEmail(actor, "Target");
    const ring = db.contentKeys;
    await ring.current(actor.spaceId);
    const preflight = ring.withExistingKeys.bind(ring);
    let calls = 0;
    const spy = vi.spyOn(ring, "withExistingKeys").mockImplementation((spaces, work) =>
      preflight(spaces, async (versions) => {
        calls++;
        if (calls === 1) await ring.rotate(actor.spaceId);
        return work(versions);
      }),
    );
    try {
      const sent = await deliverInternalBotEmail(prisma, {
        actorUserId: actor.userId,
        senderSpaceId: actor.spaceId,
        senderBotId: bot.id,
        inboundDomain: DOMAIN,
        recipient: peer.address,
        subject: "Check",
        text: "No action.",
        idempotencyKey: "rpc:rotation",
      });
      expect(sent).toMatchObject({ replayed: false });
      expect(calls).toBe(2);
      expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(1);
      expect(await system.botEmailMessage.count({ where: { internalOwnerId: actor.userId } })).toBe(
        2,
      );
      expect(
        await system.auditEvent.count({
          where: {
            spaceId: actor.spaceId,
            action: { in: ["bot_email.internal.sent", "bot_email.internal.received"] },
          },
        }),
      ).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("records content-free refusals only in a proved sender scope", async () => {
    const actor = await signup("denied");
    const outsider = await signup("outside");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "Sender");
    await db.contentKeys.current(actor.spaceId);
    const input = {
      actorUserId: actor.userId,
      senderSpaceId: actor.spaceId,
      senderBotId: bot.id,
      inboundDomain: DOMAIN,
      recipient: "not-issued@bots.invalid",
      subject: "Private subject",
      text: "Private body",
      idempotencyKey: "rpc:denied",
    };
    expect(await deliverInternalBotEmail(prisma, input)).toBe("recipient");
    const provider = new BotMailProvider({
      prisma,
      inboundEmailDomain: DOMAIN,
      email: {
        send: async () => {
          throw new Error("Unexpected SMTP");
        },
      } as never,
    });
    await expect(
      runAsTenant(actor, () =>
        provider.send(actor, {
          mailboxId: bot.id,
          to: [input.recipient, "external@example.test"],
          subject: input.subject,
          text: input.text,
          idempotencyKey: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow(/approved/);
    const rows = await system.auditEvent.findMany({
      where: { actorId: bot.id, action: "bot_email.internal.denied" },
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toMatchObject({
        spaceId: actor.spaceId,
        organizationId: actor.spaceId,
        outcome: "denied",
        targetId: null,
        targetLabel: null,
        metadata: { category: "authorization" },
      });
      const serialized = JSON.stringify(row);
      for (const value of [input.recipient, input.subject, input.text, "external@example.test"])
        expect(serialized).not.toContain(value);
    }
    expect(await deliverInternalBotEmail(prisma, { ...input, actorUserId: outsider.userId })).toBe(
      "disabled",
    );
    expect(
      await system.auditEvent.count({
        where: { actorId: bot.id, action: "bot_email.internal.denied" },
      }),
    ).toBe(2);
    expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(0);
    expect(await system.botEmailMessage.count({ where: { botId: bot.id } })).toBe(0);
  });

  it("charges one slot per committed send and refuses a fifth burst or mixed route", async () => {
    const actor = await signup("quota");
    await system.user.update({
      where: { id: actor.userId },
      data: { botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "From");
    const peer = await createBotWithEmail(actor, "To");
    await db.contentKeys.current(actor.spaceId);
    const input = {
      actorUserId: actor.userId,
      senderBotId: bot.id,
      senderSpaceId: actor.spaceId,
      inboundDomain: DOMAIN,
      recipient: peer.address,
      subject: "Status",
      text: "Fixture",
    };
    const send = (key: string) =>
      deliverInternalBotEmail(prisma, { ...input, idempotencyKey: `rpc:${key}` });
    for (let n = 0; n < 4; n++) expect(await send(String(n))).toMatchObject({ replayed: false });
    expect(await send("4")).toBe("burst");
    expect(await send("0")).toMatchObject({ replayed: true });
    await system.botEmailSend.create({
      data: { userId: actor.userId, botId: peer.bot.id, recipientCount: 5 },
    });
    await system.botEmailSend.updateMany({
      where: { userId: actor.userId },
      data: { sentAt: new Date(Date.now() - 120000) },
    });
    expect(await send("ten")).toMatchObject({ replayed: false });
    expect(await send("eleven")).toBe("limit");
    await system.user.update({ where: { id: actor.userId }, data: { botEmailDailyLimit: 0 } });
    expect(await send("paused")).toBe("disabled");
    const denied = await system.auditEvent.findMany({
      where: { actorId: bot.id, action: "bot_email.internal.denied" },
      orderBy: { createdAt: "asc" },
    });
    expect(denied.map((row) => row.metadata)).toEqual([
      { category: "quota" },
      { category: "quota" },
      { category: "policy" },
    ]);
    expect(await system.botEmailMessage.count({ where: { botId: peer.bot.id } })).toBe(5);
    const provider = new BotMailProvider({
      prisma,
      inboundEmailDomain: DOMAIN,
      email: {
        send: async () => {
          throw new Error("Unexpected SMTP");
        },
      } as never,
    });
    await expect(
      runAsTenant(actor, () =>
        provider.send(actor, {
          mailboxId: bot.id,
          to: [peer.address, "outside@example.test"],
          subject: "Test",
          text: "Test",
          idempotencyKey: crypto.randomUUID(),
        }),
      ),
    ).rejects.toThrow(/recipient isn't approved/);
  });

  // Use the same request resolver and effect gate the executor uses, not the direct handler.
  function gatedMail(ctx: {
    run: { id: string; spaceId: string; userId: string };
    bot: { id: string };
    thread: { id: string };
    privateMemberUserId: string | null;
    secrets: string[];
    deps: { prisma: PrismaClient; email: unknown; inboundEmailDomain: string };
  }) {
    const { run } = ctx;
    return (name: string, args: Record<string, unknown>) =>
      runAsTenant(run, async () => {
        const context = {
          ...ctx,
          runId: run.id,
          deps: { ...ctx.deps, events: { append: async () => undefined } },
          context: { signal: new AbortController().signal },
          source: { ownerStartedRun: true },
          tools: {
            connector: new Map(),
            connectedPlugins: [],
            approvedReplays: (await loadApprovedEffects(ctx.deps, run)).approvedEffectReplays,
          },
          state: {
            tainted: false,
            effects: { consumedIds: new Set(), counts: new Map(), occurrences: [] },
          },
          trust: {
            loadApprovalRules: async () => [],
            loadAutoReviewPreference: async () => ({ enabled: false, skipApprovals: false }),
          },
        } as never;
        const request = await resolveToolRequest(context, name, args, `call-${name}`);
        if ("error" in request) throw new Error(request.error);
        const gate = await gateToolCall(context, request, undefined);
        return "call" in gate ? emailTools[name]!(context, gate.call) : gate.result;
      });
  }

  it("resumes a sealed external approval once on a cold compatible rollback worker with internal delivery off", async () => {
    vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", "false");
    const actor = await signup("rollback");
    const { bot } = await createBotWithEmail(actor, "Sender");
    const thread = await system.thread.create({ data: { ...actor, botId: bot.id } });
    const scope = { ...actor, threadId: thread.id, botId: bot.id };
    const task = await system.task.create({
      data: { ...scope, prompt: "fixture", status: "running" },
    });
    const run = await system.run.create({
      data: { ...scope, taskId: task.id, status: "running", trigger: "user" },
    });
    const draft = {
      to: [`${actor.userId}@example.test`],
      subject: "Check",
      text: "EXTERNAL-MARKER",
    };
    const key = approvalEffectKey(run.id, "send_email", draft);
    const writer = openWorker();
    try {
      await runAsTenant(actor, () =>
        recordEffect({ prisma: writer.prisma } as never, run, "send_email", key, draft),
      );
    } finally {
      await writer.prisma.$disconnect();
      await writer.pool.end();
    }
    const where = { idempotencyKey: key };
    const pending = await system.externalEffect.findUniqueOrThrow({ where });
    expect(pending.status).toBe("intended");
    expect(typeof pending.request).toBe("string");
    expect(JSON.stringify(pending)).not.toContain(draft.text);
    expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(0);

    // No shared key cache or in-memory draft. Only the compatible, send-disabled release may resume it.
    const rollback = openWorker();
    try {
      const send = vi.fn(async () => undefined);
      const gated = gatedMail({
        run,
        bot,
        thread,
        privateMemberUserId: null,
        secrets: [],
        deps: { prisma: rollback.prisma, email: { send }, inboundEmailDomain: DOMAIN },
      });
      await runAsTenant(actor, () =>
        rollback.prisma.externalEffect.update({ where, data: { status: "approved" } }),
      );
      expect(await gated("send_email", { to: [], text: "" })).toMatchObject({ sent: true });
      expect(await gated("send_email", draft)).toEqual({ sent: true });
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(draft));
      expect(await system.externalEffect.findUniqueOrThrow({ where })).toMatchObject({
        status: "completed",
        request: {},
        result: { sent: true },
      });
      expect(await system.botEmailMessage.count({ where: { botId: bot.id, sent: true } })).toBe(1);
      expect(
        await system.botEmailSend.findMany({
          where: { userId: actor.userId },
          select: { recipientCount: true },
        }),
      ).toEqual([{ recipientCount: 1 }]);
      expect(
        await deliverInternalBotEmail(rollback.prisma, {
          actorUserId: actor.userId,
          senderBotId: bot.id,
          senderSpaceId: actor.spaceId,
          inboundDomain: DOMAIN,
          recipient: "unused@bots.invalid",
          subject: "Off",
          text: "Off",
          idempotencyKey: "rpc:off",
        }),
      ).toBe("disabled");
    } finally {
      await rollback.prisma.$disconnect();
      await rollback.pool.end();
    }
  });

  it("checks shared drafts against the stored owner message and limits reads to private runs", async () => {
    const actor = await signup("origin");
    await system.user.update({
      where: { id: actor.userId },
      data: { labs: ["mail"], botEmailLocalOnly: true, botEmailInternalOrgId: actor.spaceId },
    });
    const { bot } = await createBotWithEmail(actor, "Sender");
    const peer = await createBotWithEmail(actor, "Peer");
    const thread = await system.thread.create({ data: { ...actor, botId: bot.id } });
    const scope = { ...actor, threadId: thread.id, botId: bot.id };
    const source = await system.message.create({
      data: {
        threadId: thread.id,
        seq: 1,
        role: "user",
        authorUserId: actor.userId,
        blocks: [{ kind: "text", text: `To: ${peer.address}\nSubject: Status\nBody: Approved` }],
      },
    });
    const task = await system.task.create({
      data: { ...scope, prompt: "fixture", status: "running" },
    });
    const run = await system.run.create({
      data: {
        ...scope,
        taskId: task.id,
        status: "running",
        trigger: "user",
        sourceMessageId: source.id,
      },
    });
    const ctx = {
      bot,
      run,
      thread,
      privateMemberUserId: null as string | null,
      source: {},
      secrets: [],
      deps: {
        prisma,
        inboundEmailDomain: DOMAIN,
        email: {
          send: async () => {
            throw new Error("Unexpected SMTP");
          },
        },
      },
    };
    const invoke = (name: string, args: Record<string, unknown>) =>
      runAsTenant(actor, () =>
        emailTools[name]!(
          ctx as never,
          {
            name,
            args,
            executionId: crypto.randomUUID(),
            effectKey: crypto.randomUUID(),
            finish: async (value: unknown) => value,
          } as never,
        ),
      );
    const draft = { to: peer.address, subject: "Status", text: "Approved" };
    expect(await invoke("send_email", { ...draft, text: "Changed" })).toHaveProperty("error");
    expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(0);
    expect(await invoke("send_email", draft)).toEqual({ sent: true });
    // One nonempty line per field: a multi-line body, or a note the owner wrote after the Body
    // line, is refused even when the tool arguments repeat the owner's text exactly.
    const stored = { botId: peer.bot.id };
    const refusedSends = async (ownerText: string, args: typeof draft) => {
      await system.message.update({
        where: { id: source.id },
        data: { blocks: [{ kind: "text", text: ownerText }] },
      });
      expect(await invoke("send_email", args)).toHaveProperty("error");
      expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(1);
      expect(await system.botEmailMessage.count({ where: stored })).toBe(1);
    };
    const lines = "First line\nSecond line";
    await refusedSends(`To: ${peer.address}\nSubject: Lines\nBody: ${lines}`, {
      ...draft,
      subject: "Lines",
      text: lines,
    });
    await refusedSends(`To: ${peer.address}\nSubject: Status\nBody: Approved\nNote: hold this`, {
      ...draft,
      text: "Approved\nNote: hold this",
    });
    await refusedSends(
      `To: ${peer.address}\nSubject: Status\nBody: Approved\nNote: hold this`,
      draft,
    );
    await system.message.update({
      where: { id: source.id },
      data: {
        blocks: [{ kind: "text", text: `To: ${peer.address}\nSubject: Status\nBody: Approved` }],
      },
    });
    expect(await invoke("read_email", {})).toMatchObject({ emails: [] });
    const sent = await system.botEmailMessage.findFirstOrThrow({ where: { botId: bot.id } });
    expect(await invoke("read_email", { id: sent.id })).toHaveProperty("error");
    // The owner's copied reference must identify the local Inbox copy, never its peer's Sent row.
    const back = await deliverInternalBotEmail(prisma, {
      actorUserId: actor.userId,
      senderSpaceId: actor.spaceId,
      senderBotId: peer.bot.id,
      inboundDomain: DOMAIN,
      recipient: sent.fromAddress,
      subject: "Question",
      text: "Private question",
      idempotencyKey: "rpc:question",
    });
    expect(back).toMatchObject({ replayed: false });
    const incoming = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: bot.id, sent: false },
    });
    await system.message.update({
      where: { id: source.id },
      data: {
        blocks: [
          {
            kind: "text",
            text: `In-Reply-To: ${incoming.id}\nTo: ${peer.address}\nSubject: Status\nBody: Approved`,
          },
        ],
      },
    });
    expect(
      await invoke("send_email", { ...draft, inReplyTo: incoming.key.slice(6) }),
    ).toHaveProperty("error");
    expect(await invoke("send_email", { ...draft, inReplyTo: incoming.id })).toEqual({
      sent: true,
    });
    expect(
      await system.botEmailMessage.count({ where: { botId: bot.id, threadId: incoming.threadId } }),
    ).toBe(2);
    await system.bot.update({ where: { id: bot.id }, data: { conversationMode: "private" } });
    ctx.thread = await system.thread.update({
      where: { id: thread.id },
      data: { botId: null, memberBotId: bot.id, memberUserId: actor.userId },
    });
    ctx.privateMemberUserId = actor.userId;
    expect(await invoke("read_email", { id: sent.id })).toMatchObject({
      untrusted: true,
      email: { internal: true, text: "Approved" },
    });
    const gated = gatedMail(ctx);
    const privateDraft = { ...draft, text: "PRIVATE-MAIL-MARKER" };
    const key = approvalEffectKey(run.id, "send_email", privateDraft);
    const pending = await runAsTenant(actor, () =>
      recordEffect(ctx.deps as never, run, "send_email", key, privateDraft),
    );
    expect(JSON.stringify(pending.effect)).not.toContain(privateDraft.text);
    await system.externalEffect.update({
      where: { id: pending.effect.id },
      data: { status: "approved" },
    });
    // Resume with the empty wire arguments; only the approved queue can supply the actual payload.
    const delivery = await gated("send_email", { to: [], text: "" });
    expect(delivery).toMatchObject({ sent: true });
    const readArgs = { id: (delivery as { id: string }).id };
    const result = await gated("read_email", readArgs);
    expect(result).toMatchObject({ email: { text: privateDraft.text } });
    const checkpoint = serializeTurnCheckpoint({
      version: 1,
      provider: "fixture",
      model: "test",
      systemPrompt: "Test",
      pendingToolCallId: "pause",
      messages: [
        {
          role: "assistant",
          content: [
            { type: "toolCall", id: "send", name: "send_email", arguments: privateDraft },
            { type: "toolCall", id: "read", name: "read_email", arguments: readArgs },
            { type: "toolCall", id: "pause", name: "ask_user", arguments: {} },
          ],
        },
        ...[delivery, result].map((details, i) => ({
          role: "toolResult",
          toolName: i ? "read_email" : "send_email",
          toolCallId: i ? "read" : "send",
          details,
          content: [{ type: "text", text: JSON.stringify(details) }],
        })),
      ] as never,
    });
    expect(checkpoint).not.toContain(privateDraft.text);
    const effects = await system.externalEffect.findMany({ where: { runId: run.id } });
    expect(effects).toContainEqual(
      expect.objectContaining({
        kind: "send_email",
        status: "completed",
        request: {},
        result: { sent: true },
      }),
    );
    expect(JSON.stringify(effects)).not.toContain(privateDraft.text);
    await system.run.update({ where: { id: run.id }, data: { trigger: "webhook" } });
    const resumed = restoreTurnCheckpoint(checkpoint, { provider: "fixture", id: "test" });
    expect(JSON.stringify(resumed)).not.toContain(privateDraft.text);
    expect(await gated("read_email", readArgs)).toHaveProperty("error");
    expect(await gated("send_email", privateDraft)).toEqual({ sent: true });
    expect(await system.botEmailSend.count({ where: { userId: actor.userId } })).toBe(4);
    expect(await system.botEmailMessage.count({ where: stored })).toBe(4);
    expect(await invoke("read_email", { id: sent.id })).toHaveProperty("error");
    expect(await invoke("send_email", draft)).toHaveProperty("error");
  });

  it("delivers internal mail once across Spaces and denies another owner", async () => {
    const owner = await signup("internal");
    const stranger = await signup("stranger");
    const home = await system.space.findUniqueOrThrow({
      where: { id: owner.spaceId },
      select: { organizationId: true },
    });
    const now = new Date();
    const second = await system.space.create({
      data: {
        id: `space-b-${suffix}`,
        organizationId: home.organizationId,
        name: "Second",
        createdByUserId: owner.userId,
        createdAt: now,
      },
    });
    await system.spaceMember.create({
      data: {
        id: `member-b-${suffix}`,
        spaceId: second.id,
        organizationId: home.organizationId,
        userId: owner.userId,
        role: "owner",
        createdAt: now,
      },
    });
    await system.user.update({
      where: { id: owner.userId },
      data: { botEmailInternalOrgId: home.organizationId, botEmailLocalOnly: true },
    });
    const left = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: "Left", color: "blue" },
    });
    const right = await system.bot.create({
      data: { spaceId: second.id, userId: owner.userId, name: "Right", color: "blue" },
    });
    const foreign = await system.bot.create({
      data: { spaceId: stranger.spaceId, userId: stranger.userId, name: "Foreign", color: "blue" },
    });
    expect(foreign.internalMailName).toBeNull();
    expect(right.internalMailName).toMatch(/^bot-[a-f0-9]{32}$/);
    await system.user.update({
      where: { id: stranger.userId },
      data: { botEmailInternalOrgId: stranger.spaceId, botEmailLocalOnly: true },
    });
    const outsider = await createBotWithEmail(stranger, "Other");
    const input = {
      actorUserId: owner.userId,
      senderBotId: left.id,
      senderSpaceId: left.spaceId,
      recipient: `${right.internalMailName}@bots.invalid`,
      subject: "Check",
      text: "No action.",
      idempotencyKey: `rpc:once-${suffix}`,
      inboundDomain: DOMAIN,
    };
    const ring = contentEncryptionOf(prisma)!.ring;
    await ring.current(left.spaceId);
    expect(await deliverInternalBotEmail(prisma, input)).toBe("recipient");
    expect(await system.botEmailSend.count({ where: { userId: owner.userId } })).toBe(0);
    await ring.current(right.spaceId);
    const attempts = await Promise.all([
      deliverInternalBotEmail(prisma, input),
      deliverInternalBotEmail(prisma, input),
    ]);
    const sent = attempts.find((row) => typeof row !== "string" && !row.replayed);
    const replay = attempts.find((row) => typeof row !== "string" && row.replayed);
    const ciphertext = await system.$queryRaw<
      { sealed: boolean; distinctKeys: boolean }[]
    >`SELECT bool_and(text LIKE 'rkz1:%' AND subject LIKE 'rkz1:%' AND cardinality("searchTokens")>0) AS sealed, count(DISTINCT split_part(text,':',2))=2 AS "distinctKeys" FROM bot_email_messages WHERE "internalOwnerId"=${owner.userId}`;
    expect(ciphertext).toEqual([{ sealed: true, distinctKeys: true }]);
    expect(
      await system.auditEvent.count({
        where: {
          spaceId: { in: [owner.spaceId, second.id] },
          action: { in: ["bot_email.internal.sent", "bot_email.internal.received"] },
        },
      }),
    ).toBe(2);
    expect(await system.run.count({ where: { botId: right.id } })).toBe(0);
    expect(sent).toMatchObject({ recipientBotId: right.id, replayed: false });
    expect(replay).toMatchObject({ id: (sent as { id: string }).id, replayed: true });
    expect(
      await system.botEmailMessage.count({
        where: { messageId: (sent as { messageId: string }).messageId },
      }),
    ).toBe(2);
    expect(
      await system.botEmailSend.count({ where: { userId: owner.userId, botId: left.id } }),
    ).toBe(1);
    expect(
      await deliverInternalBotEmail(prisma, {
        ...input,
        idempotencyKey: `rpc:foreign-${suffix}`,
        recipient: outsider.address,
      }),
    ).toBe("recipient");
    expect(await deliverInternalBotEmail(prisma, { ...input, text: "Changed" })).toBe("conflict");
    const inbox = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: right.id, sent: false },
    });
    const peer = { userId: owner.userId, spaceId: second.id };
    const provider = new BotMailProvider({
      prisma,
      inboundEmailDomain: DOMAIN,
      email: {
        send: async () => {
          throw new Error("SMTP not permitted");
        },
      } as never,
    });
    const draft = {
      mailboxId: right.id,
      to: [`${left.internalMailName}@bots.invalid`],
      subject: "Re: Check",
      text: "Confirmed",
      inReplyToMessageId: inbox.id,
      idempotencyKey: crypto.randomUUID(),
    };
    const reply = await runAsTenant(peer, () => provider.send(peer, draft));
    expect(reply.threadId).toBe(inbox.threadId);
    expect(reply.from).toBe(input.recipient);
    const incoming = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: left.id, sent: false },
    });
    expect(incoming.threadId).toBe((sent as { threadId: string }).threadId);
    expect(incoming.references).toEqual([inbox.messageId]);
    expect(
      await runAsTenant(peer, () =>
        resolveInboundThread(prisma, {
          botId: right.id,
          domain: DOMAIN,
          recipient: `peer+t.${inbox.threadId}@${DOMAIN}`,
          references: [inbox.messageId!],
          messageId: reply.messageId,
        }),
      ),
    ).toBeNull();
    expect(await runAsTenant(peer, () => provider.listMailboxes(peer))).toMatchObject([
      {
        id: right.id,
        unreadCount: 1,
        address: input.recipient,
        internalCanSend: true,
        internalDomain: DOMAIN,
      },
    ]);
    expect(
      await runAsTenant(peer, () =>
        provider.deleteMessages(peer, { mailboxId: right.id, messageIds: [inbox.id] }),
      ),
    ).toBe(0);
    const sibling = await createBotWithEmail(owner, "Sibling");
    expect(
      await deliverInternalBotEmail(prisma, {
        ...input,
        recipient: sibling.address,
        idempotencyKey: "rpc:same-space",
      }),
    ).toMatchObject({ recipientBotId: sibling.bot.id });
    expect(await system.botEmailSend.count({ where: { userId: owner.userId } })).toBe(3);
    const status = () =>
      system.$transaction((tx) => internalMailStatus(tx, owner.userId, home.organizationId));
    const before = await status();
    expect(before).toMatchObject({
      serverEnabled: true,
      enrolled: true,
      sendingPolicyEnabled: true,
      retainedCopies: 6,
    });
    vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", undefined);
    expect(await status()).toEqual({
      ...before,
      serverEnabled: false,
      sendingPolicyEnabled: false,
    });
    expect(await deliverInternalBotEmail(prisma, { ...input, idempotencyKey: "rpc:off" })).toBe(
      "disabled",
    );
    expect(await runAsTenant(peer, () => provider.listMailboxes(peer))).toMatchObject([
      { internalCanSend: false },
    ]);
    expect(
      await runAsTenant(peer, () => provider.getThread(peer, right.id, inbox.threadId!)),
    ).not.toBeNull();
    vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", "true");
    await system.user.update({
      where: { id: owner.userId },
      data: { botEmailInternalOrgId: null },
    });
    expect(await status()).toEqual({ ...before, enrolled: false, sendingPolicyEnabled: false });
    expect(await runAsTenant(peer, () => provider.listMailboxes(peer))).toMatchObject([
      { id: right.id, internalCanSend: false },
    ]);
    expect(
      await runAsTenant(peer, () => provider.getThread(peer, right.id, inbox.threadId!)),
    ).toMatchObject({ messages: [{ internal: true }, { internal: true }] });
    await system.bot.update({ where: { id: right.id }, data: { userId: stranger.userId } });
    await system.bot.update({ where: { id: right.id }, data: { userId: owner.userId } });
    expect(
      await runAsTenant(peer, () => provider.getThread(peer, right.id, inbox.threadId!)),
    ).toBeNull();
    expect(
      await runAsTenant(peer, () =>
        provider.listThreads(peer, { mailboxId: right.id, folder: "inbox", search: "Check" }),
      ),
    ).toEqual([]);
    expect(
      await runAsTenant(owner, () => provider.getThread(owner, left.id, incoming.threadId!)),
    ).not.toBeNull();
  });

  // One enrolled owner with a bot in each of two Spaces of one organization.
  async function enrolledPair(label: string) {
    const owner = await signup(label);
    const home = await system.space.findUniqueOrThrow({
      where: { id: owner.spaceId },
      select: { organizationId: true },
    });
    const second = await system.space.create({
      data: {
        id: `space-${label}-${suffix}`,
        organizationId: home.organizationId,
        name: "Second",
        createdByUserId: owner.userId,
        createdAt: new Date(),
      },
    });
    await system.spaceMember.create({
      data: {
        id: `member-${label}-${suffix}`,
        spaceId: second.id,
        organizationId: home.organizationId,
        userId: owner.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.user.update({
      where: { id: owner.userId },
      data: { botEmailInternalOrgId: home.organizationId, botEmailLocalOnly: true },
    });
    const left = await system.bot.create({
      data: { spaceId: owner.spaceId, userId: owner.userId, name: "Left", color: "blue" },
    });
    const right = await system.bot.create({
      data: { spaceId: second.id, userId: owner.userId, name: "Right", color: "blue" },
    });
    await db.contentKeys.current(owner.spaceId);
    await db.contentKeys.current(second.id);
    const from = (sender: { id: string; spaceId: string }, recipient: string, key: string) =>
      deliverInternalBotEmail(prisma, {
        actorUserId: owner.userId,
        senderBotId: sender.id,
        senderSpaceId: sender.spaceId,
        recipient,
        subject: "Check",
        text: "No action.",
        idempotencyKey: `rpc:${label}-${key}-${suffix}`,
        inboundDomain: DOMAIN,
      });
    // What a refusal must leave untouched: the owner's charged slots and the named bots' rows.
    const state = async (...botIds: string[]) => ({
      charged: await system.botEmailSend.count({ where: { userId: owner.userId } }),
      rows: await system.botEmailMessage.count({ where: { botId: { in: botIds } } }),
    });
    return { owner, home, second, left, right, from, state };
  }
  const virtual = (bot: { internalMailName: string | null }) =>
    `${bot.internalMailName}@bots.invalid`;

  it("refuses the same owner's bot in another organization, in both directions", async () => {
    const f = await enrolledPair("otherorg");
    const orgId = `org-other-${suffix}`;
    const spaceId = `space-${orgId}`;
    await system.organization.create({
      data: { id: orgId, name: "Other", slug: orgId, createdAt: new Date() },
    });
    await system.member.create({
      data: {
        id: `m-${orgId}`,
        organizationId: orgId,
        userId: f.owner.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.space.create({
      data: { id: spaceId, organizationId: orgId, name: "Other", createdByUserId: f.owner.userId },
    });
    await system.spaceMember.create({
      data: {
        id: `sm-${orgId}`,
        spaceId,
        organizationId: orgId,
        userId: f.owner.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const elsewhere = await createBotWithEmail({ userId: f.owner.userId, spaceId }, "Elsewhere");
    await db.contentKeys.current(spaceId);
    expect(elsewhere.bot.internalMailName).toBeNull();
    const before = await f.state(f.left.id, f.right.id, elsewhere.bot.id);

    expect(await f.from(f.left, elsewhere.address, "to-other")).toBe("recipient");
    expect(await f.from(elsewhere.bot, virtual(f.right), "from-other")).toBe("recipient");
    expect(await f.state(f.left.id, f.right.id, elsewhere.bot.id)).toEqual(before);
    // The same sender reaches the in-organization bot, so the refusals are about the organization.
    expect(await f.from(f.left, virtual(f.right), "control")).toMatchObject({ replayed: false });
  });

  it("keeps history hidden when the real member-removal path reassigns the bot", async () => {
    const f = await enrolledPair("removal");
    const keeper = await signup("keeper");
    const orgId = f.home.organizationId;
    await system.member.create({
      data: {
        id: `m-keeper-${suffix}`,
        organizationId: orgId,
        userId: keeper.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    await system.spaceMember.create({
      data: {
        id: `sm-keeper-${suffix}`,
        spaceId: f.second.id,
        organizationId: orgId,
        userId: keeper.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    const provider = new BotMailProvider({ prisma, inboundEmailDomain: DOMAIN });
    const oldAddress = virtual(f.right);
    const sent = await f.from(f.left, oldAddress, "before");
    expect(typeof sent).not.toBe("string");
    const inbox = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: f.right.id, sent: false },
    });
    const peer = { userId: f.owner.userId, spaceId: f.second.id };
    expect(
      await runAsTenant(peer, () => provider.getThread(peer, f.right.id, inbox.threadId!)),
    ).not.toBeNull();

    // The Space owner removes the member through the same function the product uses.
    await system.spaceMember.update({
      where: { spaceId_userId: { spaceId: f.second.id, userId: f.owner.userId } },
      data: { role: "member" },
    });
    await runAsTenant({ userId: keeper.userId, spaceId: f.second.id }, () =>
      removeSpaceMember(
        { prisma, jobs: { enqueueManyIn: async () => undefined } },
        { spaceId: f.second.id, userId: keeper.userId, memberUserId: f.owner.userId },
      ),
    );
    const moved = await system.bot.findUniqueOrThrow({ where: { id: f.right.id } });
    expect(moved.userId).toBe(keeper.userId);
    expect(moved.internalMailName).toBeNull();
    expect(
      await system.botEmailMessage.count({ where: { botId: f.right.id, internalRevoked: true } }),
    ).toBe(1);
    // The removed owner no longer owns the bot, so the mailbox itself is gone for them. The new
    // owner owns it but never sees the previous owner's internal history.
    await expect(
      runAsTenant(peer, () => provider.getThread(peer, f.right.id, inbox.threadId!)),
    ).rejects.toThrow("Mailbox not found");
    await expect(
      runAsTenant(peer, () =>
        provider.listThreads(peer, { mailboxId: f.right.id, folder: "inbox", search: "Check" }),
      ),
    ).rejects.toThrow("Mailbox not found");
    const keeperActor = { userId: keeper.userId, spaceId: f.second.id };
    expect(
      await runAsTenant(keeperActor, () =>
        provider.getThread(keeperActor, f.right.id, inbox.threadId!),
      ),
    ).toBeNull();
    expect(
      await runAsTenant(keeperActor, () =>
        provider.listThreads(keeperActor, {
          mailboxId: f.right.id,
          folder: "inbox",
          search: "Check",
        }),
      ),
    ).toEqual([]);

    // Returning the bot and the membership never brings the old history back.
    await system.spaceMember.create({
      data: {
        id: `sm-back-${suffix}`,
        spaceId: f.second.id,
        organizationId: orgId,
        userId: f.owner.userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.bot.update({ where: { id: f.right.id }, data: { userId: f.owner.userId } });
    const returned = await system.bot.findUniqueOrThrow({ where: { id: f.right.id } });
    expect(returned.internalMailName).toMatch(/^bot-[a-f0-9]{32}$/);
    expect(returned.internalMailName).not.toBe(f.right.internalMailName);
    expect(
      await runAsTenant(peer, () => provider.getThread(peer, f.right.id, inbox.threadId!)),
    ).toBeNull();
    const before = await f.state(f.left.id, f.right.id);
    expect(await f.from(f.left, oldAddress, "old-name")).toBe("recipient");
    expect(await f.state(f.left.id, f.right.id)).toEqual(before);
    expect(await f.from(f.left, virtual(returned), "new-name")).toMatchObject({ replayed: false });
    // The sender's own Sent copy is not the removed side's history.
    const own = { userId: f.owner.userId, spaceId: f.left.spaceId };
    const sentRow = await system.botEmailMessage.findFirstOrThrow({
      where: { botId: f.left.id, sent: true, messageId: (sent as { messageId: string }).messageId },
    });
    expect(
      await runAsTenant(own, () => provider.getThread(own, f.left.id, sentRow.threadId!)),
    ).not.toBeNull();
  });

  it("refuses disabled cross-Space and selected-access bots without delivery or charge", async () => {
    const f = await enrolledPair("access");
    const sibling = await system.bot.create({
      data: { spaceId: f.owner.spaceId, userId: f.owner.userId, name: "Sibling", color: "blue" },
    });
    const ids = [f.left.id, f.right.id, sibling.id];
    const refused = async (to: { internalMailName: string | null }, key: string) => {
      const before = await f.state(...ids);
      expect(await f.from(f.left, virtual(to), key)).toBe("recipient");
      expect(await f.state(...ids)).toEqual(before);
    };
    const set = (id: string, data: { crossSpaceCommunication?: boolean; access?: string }) =>
      system.bot.update({ where: { id }, data });

    // Target opted out of cross-Space mail: refused across Spaces, still fine in its own Space.
    await set(f.right.id, { crossSpaceCommunication: false });
    await refused(f.right, "target-off");
    expect(await f.from(f.left, virtual(sibling), "sibling-ok")).toMatchObject({ replayed: false });
    // The sender's own opt-out refuses the same send.
    await set(f.right.id, { crossSpaceCommunication: true });
    await set(f.left.id, { crossSpaceCommunication: false });
    await refused(f.right, "sender-off");
    await set(f.left.id, { crossSpaceCommunication: true });
    expect(await f.from(f.left, virtual(f.right), "restored")).toMatchObject({ replayed: false });
    // Selected access is refused even inside one Space.
    await set(sibling.id, { access: "selected" });
    await refused(sibling, "selected-sibling");
    await set(f.right.id, { access: "selected" });
    await refused(f.right, "selected-right");
  });
});
