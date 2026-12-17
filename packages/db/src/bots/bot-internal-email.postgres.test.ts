import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapUserSpace } from "../account/bootstrap-user.js";
import { createDb } from "../database/client.js";
import { asSystem } from "../database/row-security.js";
import { LocalKeyProvider } from "../encryption/content-keys.js";
import { reserveBotEmailSend } from "./bot-email-sends.js";
import { deliverInternalBotEmail } from "./bot-internal-email.js";

const url = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
(url && ownerUrl ? describe : describe.skip)("internal delivery ordering and claims", () => {
  const users: string[] = [];
  let db: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = createDb(url!, {
      encryptContent: true,
      keyProvider: new LocalKeyProvider([{ id: "ordering-fixture", key: randomBytes(32) }]),
    });
  });
  beforeEach(() => vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", "true"));
  afterAll(async () => {
    const system = asSystem(db.prisma);
    await system.organization.deleteMany({
      where: { members: { some: { userId: { in: users } } } },
    });
    await system.user.deleteMany({ where: { id: { in: users } } });
    await db.prisma.$disconnect();
    await db.pool.end();
  });
  async function fixture() {
    const system = asSystem(db.prisma);
    const userId = randomUUID();
    users.push(userId);
    await system.user.create({
      data: { id: userId, name: "Fixture", email: `${userId}@example.test`, emailVerified: true },
    });
    const { spaceId } = await bootstrapUserSpace(system, { id: userId });
    await system.user.update({
      where: { id: userId },
      data: { botEmailInternalOrgId: spaceId, botEmailLocalOnly: true },
    });
    const left = await system.bot.create({
      data: { userId, spaceId, name: "Left", color: "blue" },
    });
    const right = await system.bot.create({
      data: { userId, spaceId, name: "Right", color: "blue" },
    });
    await db.contentKeys.current(spaceId);
    const names = await system.bot.findMany({
      where: { id: { in: [left.id, right.id] } },
      select: { id: true, internalMailName: true },
    });
    const address = (id: string) =>
      `${names.find((bot) => bot.id === id)!.internalMailName}@bots.invalid`;
    return { system, userId, spaceId, left, right, address };
  }

  it("orders a reply after a row committed by a writer that started later but held the lock first", async () => {
    const f = await fixture();
    const base = {
      actorUserId: f.userId,
      senderSpaceId: f.spaceId,
      inboundDomain: "bots.test",
      subject: "Check",
      text: "Fixture",
    };
    const first = await deliverInternalBotEmail(db.prisma, {
      ...base,
      senderBotId: f.left.id,
      recipient: f.address(f.right.id),
      idempotencyKey: "rpc:first",
    });
    expect(typeof first).not.toBe("string");
    const inbox = await f.system.botEmailMessage.findFirstOrThrow({
      where: { botId: f.right.id, sent: false },
    });

    const pg = await import("pg");
    const holder = new pg.Client({ connectionString: ownerUrl });
    await holder.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
        `bot-email-send:${f.userId}`,
      ]);
      // This delivery's transaction starts now and then waits behind the held owner lock.
      const reply = deliverInternalBotEmail(db.prisma, {
        ...base,
        senderBotId: f.right.id,
        recipient: f.address(f.left.id),
        parentId: inbox.id,
        idempotencyKey: "rpc:reply",
      });
      await vi.waitFor(async () => {
        const waiting = await holder.query(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        );
        expect(waiting.rows[0].n).toBeGreaterThan(0);
      });
      // The competing writer commits a thread row stamped after the waiter's transaction began.
      const stamped = await holder.query(
        `UPDATE bot_email_messages SET "receivedAt" = clock_timestamp() WHERE "messageId" = $1 RETURNING "receivedAt"`,
        [inbox.messageId],
      );
      await holder.query("COMMIT");
      const delivered = await reply;
      expect(typeof delivered).not.toBe("string");
      const boundary: Date = stamped.rows[0].receivedAt;
      const rows = await f.system.botEmailMessage.findMany({
        where: { internalOwnerId: f.userId, NOT: { messageId: inbox.messageId }, sent: true },
      });
      const newRows = await f.system.botEmailMessage.findMany({
        where: {
          internalOwnerId: f.userId,
          messageId: (delivered as { messageId: string }).messageId,
        },
      });
      expect(rows).toHaveLength(1);
      expect(newRows).toHaveLength(2);
      for (const row of newRows)
        expect(row.receivedAt.getTime()).toBeGreaterThan(boundary.getTime());
      expect(newRows[0]!.receivedAt).toEqual(newRows[1]!.receivedAt);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
    }
  });

  it("makes a key rotation wait for a delivery that already validated the current version", async () => {
    const f = await fixture();
    const pg = await import("pg");
    const owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const barrier = 7_431_001;
    const waiting = async () =>
      (
        await owner.query(
          "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted",
        )
      ).rows[0].n as number;
    const versions = async () =>
      (
        await owner.query<{ id: string }>(
          `SELECT id FROM space_keys WHERE "spaceId" = $1 ORDER BY version`,
          [f.spaceId],
        )
      ).rows;
    try {
      const before = await versions();
      // The trigger stops the delivery's first insert, after it has validated and sealed.
      await owner.query(
        `CREATE FUNCTION barrier_fixture() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."botId" = '${f.left.id}' THEN PERFORM pg_advisory_xact_lock(${barrier}); END IF; RETURN NEW; END $$`,
      );
      await owner.query(
        `CREATE TRIGGER barrier_fixture BEFORE INSERT ON bot_email_messages FOR EACH ROW EXECUTE FUNCTION barrier_fixture()`,
      );
      await owner.query("SELECT pg_advisory_lock($1)", [barrier]);
      const delivery = deliverInternalBotEmail(db.prisma, {
        actorUserId: f.userId,
        senderSpaceId: f.spaceId,
        senderBotId: f.left.id,
        recipient: f.address(f.right.id),
        inboundDomain: "bots.test",
        subject: "Check",
        text: "No action.",
        idempotencyKey: "rpc:rotation-barrier",
      });
      await vi.waitFor(async () => expect(await waiting()).toBe(1));

      let rotated = false;
      const rotation = db.contentKeys.rotate(f.spaceId).then((key) => {
        rotated = true;
        return key;
      });
      // The rotation is queued behind the validated delivery, not committed ahead of it.
      await vi.waitFor(async () => expect(await waiting()).toBe(2));
      expect(rotated).toBe(false);
      expect(await versions()).toEqual(before);

      await owner.query("SELECT pg_advisory_unlock($1)", [barrier]);
      expect(typeof (await delivery)).not.toBe("string");
      await rotation;
      const after = await versions();
      expect(after).toHaveLength(before.length + 1);
      // Both copies sealed with the version the delivery validated, and charged once.
      const sealed = await f.system.$queryRaw<{ key: string }[]>`
        SELECT DISTINCT split_part(text, ':', 2) AS key FROM bot_email_messages
        WHERE "internalOwnerId" = ${f.userId} AND "spaceId" = ${f.spaceId}`;
      expect(sealed).toEqual([{ key: before.at(-1)!.id }]);
      expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(1);
      expect(
        await f.system.auditEvent.count({
          where: {
            organizationId: f.spaceId,
            action: { in: ["bot_email.internal.sent", "bot_email.internal.received"] },
          },
        }),
      ).toBe(2);

      // The next delivery pins and seals with the new version.
      const next = await deliverInternalBotEmail(db.prisma, {
        actorUserId: f.userId,
        senderSpaceId: f.spaceId,
        senderBotId: f.right.id,
        recipient: f.address(f.left.id),
        inboundDomain: "bots.test",
        subject: "Check",
        text: "No action.",
        idempotencyKey: "rpc:rotation-after",
      });
      expect(typeof next).not.toBe("string");
      const latest = await f.system.$queryRaw<{ key: string }[]>`
        SELECT DISTINCT split_part(text, ':', 2) AS key FROM bot_email_messages
        WHERE "botId" = ${f.right.id} AND sent = true`;
      expect(latest).toEqual([{ key: after.at(-1)!.id }]);
    } finally {
      await owner.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
      await owner.query("DROP TRIGGER IF EXISTS barrier_fixture ON bot_email_messages");
      await owner.query("DROP FUNCTION IF EXISTS barrier_fixture()");
      await owner.end();
    }
  });

  it("refuses an external claim that names another owner's bot or Space", async () => {
    const f = await fixture();
    const other = await fixture();
    await f.system.user.update({ where: { id: f.userId }, data: { botEmailLocalOnly: false } });
    const claim = (bot: { id: string }, spaceId: string) => ({
      id: randomUUID(),
      spaceId,
      botId: bot.id,
      key: `sent:${randomUUID()}`,
      messageId: `<${randomUUID()}@bots.test>`,
      references: [],
      fromAddress: "left@bots.test",
      fromName: "Left",
      verified: true,
      sent: true,
      to: [`${f.userId}@example.test`],
      cc: [],
      subject: "Check",
      text: "Fixture",
    });
    const reserve = (sentMessage: ReturnType<typeof claim>) =>
      reserveBotEmailSend(db.prisma, {
        userId: f.userId,
        botId: sentMessage.botId,
        recipients: [`${f.userId}@example.test`],
        sentMessage,
      });
    const { runAsSystem } = await import("../database/row-security.js");
    expect(await runAsSystem("ownership test", () => reserve(claim(f.left, other.spaceId)))).toBe(
      "recipient",
    );
    expect(
      await runAsSystem("ownership test", () => reserve(claim(other.left, other.spaceId))),
    ).toBe("recipient");
    expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(0);
    expect(await f.system.botEmailMessage.count({ where: { botId: f.left.id } })).toBe(0);
    expect(
      typeof (await runAsSystem("ownership test", () => reserve(claim(f.left, f.spaceId)))),
    ).toBe("object");
    expect(await f.system.botEmailMessage.count({ where: { botId: f.left.id } })).toBe(1);
  });
});
