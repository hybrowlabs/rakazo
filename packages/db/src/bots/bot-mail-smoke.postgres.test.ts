import { randomBytes, randomUUID } from "node:crypto";
import { deferred } from "@rakazo/core/test-async";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapUserSpace } from "../account/bootstrap-user.js";
import { createDb } from "../database/client.js";
import { asSystem, runAsSystem, runAsTenant } from "../database/row-security.js";
import { LocalKeyProvider } from "../encryption/content-keys.js";
import {
  pruneInternalMailSmokes,
  registerInternalMailSmoke,
  runInternalMailSmoke,
} from "./bot-internal-email.js";

const url = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;
(url ? describe : describe.skip)("operator internal-mail diagnostic", () => {
  const users: string[] = [];
  const manifests: string[] = [];
  let db: ReturnType<typeof createDb>;
  beforeAll(() => {
    db = createDb(url!, {
      encryptContent: true,
      keyProvider: new LocalKeyProvider([{ id: "smoke-fixture", key: randomBytes(32) }]),
    });
  });
  beforeEach(() => vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", "true"));
  afterAll(async () => {
    const system = asSystem(db.prisma);
    await system.botMailSmoke.deleteMany({ where: { id: { in: manifests } } });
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
    const second = randomUUID();
    await system.space.create({ data: { id: second, organizationId: spaceId, name: "Second" } });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        spaceId: second,
        organizationId: spaceId,
        userId,
        role: "owner",
        createdAt: new Date(),
      },
    });
    await system.user.update({
      where: { id: userId },
      data: { botEmailInternalOrgId: spaceId, botEmailLocalOnly: true },
    });
    const bots = [];
    for (const space of [spaceId, second, spaceId])
      bots.push(
        await system.bot.create({
          data: { userId, spaceId: space, name: "Fixture", color: "blue" },
        }),
      );
    await db.contentKeys.current(spaceId);
    await db.contentKeys.current(second);
    const input = {
      ownerId: userId,
      organizationId: spaceId,
      charterHash: "a".repeat(64),
      approvalRef: "approval-fixture",
      botIds: bots.map((bot) => bot.id) as [string, string, string],
    };
    const registered = await runAsSystem("register synthetic diagnostic", () =>
      registerInternalMailSmoke(db.prisma, input),
    );
    manifests.push(registered.manifestId);
    const run = () =>
      runAsSystem("execute synthetic diagnostic", () =>
        runInternalMailSmoke(db.prisma, registered.manifestId, "bots.test"),
      );
    return { system, userId, spaceId, input, run, id: registered.manifestId };
  }
  it("commits six ordered actions with system identity, no run and no content in results", async () => {
    const f = await fixture();
    await expect(
      runAsTenant({ userId: f.userId, spaceId: f.spaceId }, () =>
        runInternalMailSmoke(db.prisma, f.id, "bots.test"),
      ),
    ).rejects.toThrow("Operator");
    expect(
      await runAsTenant({ userId: f.userId, spaceId: f.spaceId }, () =>
        db.prisma.botMailSmoke.findMany(),
      ),
    ).toEqual([]);
    for (let step = 1; step <= 6; step++) expect(await f.run()).toEqual({ step, verified: true });
    expect(await f.system.botMailSmoke.findUnique({ where: { id: f.id } })).toBeNull();
    await expect(f.run()).rejects.toThrow("unavailable");
    expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(6);
    expect(await f.system.botEmailMessage.count({ where: { internalOwnerId: f.userId } })).toBe(12);
    expect(await f.system.run.count({ where: { userId: f.userId } })).toBe(0);
    const audit = await f.system.auditEvent.findMany({
      where: { organizationId: f.spaceId, action: "bot_email.internal.sent" },
    });
    expect(audit).toHaveLength(6);
    expect(audit.every((row) => row.actorType === "system")).toBe(true);
  });
  it.each(["expired", "hash", "reordered", "revoked", "transferred", "scope"])(
    "refuses %s without delivery or progress",
    async (kind) => {
      const f = await fixture();
      if (kind === "expired")
        await f.system.botMailSmoke.update({
          where: { id: f.id },
          data: { expiresAt: new Date(0) },
        });
      if (kind === "hash")
        await f.system.botMailSmoke.update({
          where: { id: f.id },
          data: { charterHash: "b".repeat(64) },
        });
      if (kind === "reordered")
        await f.system.botMailSmoke.update({ where: { id: f.id }, data: { step: 2 } });
      if (kind === "revoked")
        await f.system.user.update({
          where: { id: f.userId },
          data: { botEmailInternalOrgId: null },
        });
      if (kind === "transferred")
        await f.system.bot.update({
          where: { id: f.input.botIds[2] },
          data: {
            spaceId: (await f.system.bot.findUniqueOrThrow({ where: { id: f.input.botIds[1] } }))
              .spaceId,
          },
        });
      if (kind === "scope") {
        const row = await f.system.botMailSmoke.findUniqueOrThrow({ where: { id: f.id } });
        await f.system.botMailSmoke.update({
          where: { id: f.id },
          data: {
            botIds: [row.botIds[2]!, row.botIds[1]!, row.botIds[0]!],
            virtualNames: [row.virtualNames[2]!, row.virtualNames[1]!, row.virtualNames[0]!],
          },
        });
      }
      await expect(f.run()).rejects.toThrow();
      expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(0);
      expect(await f.system.botEmailMessage.count({ where: { internalOwnerId: f.userId } })).toBe(
        0,
      );
    },
  );
  it("does not consume two steps from concurrent invocations of the same snapshot", async () => {
    const f = await fixture();
    const preload = db.contentKeys.withExistingKeys.bind(db.contentKeys);
    let arrivals = 0;
    const both = deferred<void>();
    const spy = vi
      .spyOn(db.contentKeys, "withExistingKeys")
      .mockImplementation(async (spaces, work) => {
        if (++arrivals === 2) both.resolve();
        await both.promise;
        return preload(spaces, work);
      });
    let results: PromiseSettledResult<unknown>[];
    try {
      results = await Promise.allSettled([f.run(), f.run()]);
    } finally {
      spy.mockRestore();
    }
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect((await f.system.botMailSmoke.findUniqueOrThrow({ where: { id: f.id } })).step).toBe(1);
    expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(1);
  });
  it("rolls back delivery, audit and advancement together on diagnostic audit failure", async () => {
    const f = await fixture();
    const ddl = await import("pg");
    const owner = new ddl.Client({ connectionString: process.env.DATABASE_MIGRATION_URL });
    await owner.connect();
    try {
      await owner.query(
        `CREATE FUNCTION smoke_fixture_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='bot_email.internal.diagnostic.step' AND NEW."organizationId"='${f.spaceId}' THEN RAISE EXCEPTION 'synthetic diagnostic audit failure'; END IF; RETURN NEW; END $$`,
      );
      await owner.query(
        `CREATE TRIGGER smoke_fixture_fail BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION smoke_fixture_fail()`,
      );
      await expect(f.run()).rejects.toThrow();
      expect((await f.system.botMailSmoke.findUniqueOrThrow({ where: { id: f.id } })).step).toBe(0);
      expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(0);
      expect(await f.system.botEmailMessage.count({ where: { internalOwnerId: f.userId } })).toBe(
        0,
      );
      expect(
        await f.system.auditEvent.count({
          where: { organizationId: f.spaceId, action: "bot_email.internal.sent" },
        }),
      ).toBe(0);
    } finally {
      await owner.query(`DROP TRIGGER IF EXISTS smoke_fixture_fail ON audit_events`);
      await owner.query(`DROP FUNCTION IF EXISTS smoke_fixture_fail()`);
      await owner.end();
    }
    expect(await f.run()).toEqual({ step: 1, verified: true });
  });

  it("refuses a partial smoke when fewer than six slots remain", async () => {
    const f = await fixture();
    await f.system.user.update({ where: { id: f.userId }, data: { botEmailDailyLimit: 5 } });
    await expect(f.run()).rejects.toThrow("every remaining step");
    expect((await f.system.botMailSmoke.findUniqueOrThrow({ where: { id: f.id } })).step).toBe(0);
    expect(await f.system.botEmailSend.count({ where: { userId: f.userId } })).toBe(0);
    await f.system.user.update({ where: { id: f.userId }, data: { botEmailDailyLimit: 6 } });
    expect(await f.run()).toEqual({ step: 1, verified: true });
  });
  it("rechecks the selected account email after taking its lock", async () => {
    const f = await fixture();
    await expect(
      runAsSystem("fixture", () =>
        registerInternalMailSmoke(db.prisma, { ...f.input, expectedEmail: "changed@example.test" }),
      ),
    ).rejects.toThrow("policy unavailable");
    expect(await f.system.botMailSmoke.count({ where: { ownerId: f.userId } })).toBe(1);
  });

  it("prunes expired executable scopes without removing active scopes or audit evidence", async () => {
    const expired = await fixture();
    const active = await fixture();
    await expired.system.botMailSmoke.update({
      where: { id: expired.id },
      data: { expiresAt: new Date(0) },
    });
    await expect(
      runAsTenant({ userId: active.userId, spaceId: active.spaceId }, () =>
        pruneInternalMailSmokes(db.prisma),
      ),
    ).rejects.toThrow("Operator");
    expect(
      await runAsSystem("prune synthetic scopes", () => pruneInternalMailSmokes(db.prisma)),
    ).toEqual({ removed: 1 });
    expect(await expired.system.botMailSmoke.findUnique({ where: { id: expired.id } })).toBeNull();
    expect(
      await active.system.botMailSmoke.findUnique({ where: { id: active.id } }),
    ).not.toBeNull();
    expect(
      await expired.system.auditEvent.count({
        where: {
          organizationId: expired.spaceId,
          action: "bot_email.internal.diagnostic.registered",
        },
      }),
    ).toBe(1);
  });
  it.each(["owner", "organization"])("cascades executable scopes on %s deletion", async (kind) => {
    const f = await fixture();
    if (kind === "owner") await f.system.user.delete({ where: { id: f.userId } });
    else await f.system.organization.delete({ where: { id: f.spaceId } });
    expect(await f.system.botMailSmoke.findUnique({ where: { id: f.id } })).toBeNull();
  });

  it("rejects absent manifests and duplicate active registrations", async () => {
    const f = await fixture();
    await expect(
      runAsSystem("fixture", () => runInternalMailSmoke(db.prisma, randomUUID(), "bots.test")),
    ).rejects.toThrow("unavailable");
    await expect(
      runAsSystem("fixture", () => registerInternalMailSmoke(db.prisma, f.input)),
    ).rejects.toThrow("unexpired");
  });
});
