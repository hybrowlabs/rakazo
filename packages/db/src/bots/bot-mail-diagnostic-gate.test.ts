import { expect, it, vi } from "vitest";
import { createDb, isLoopbackTestClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";
import { registerInternalMailSmoke, runInternalMailSmoke } from "./bot-internal-email.js";

it.each([
  ["postgresql://fixture@127.0.0.1:55439/test", true],
  ["postgresql://fixture@[::1]:55439/test", true],
  ["postgresql://fixture@db.example.test/test", false],
  ["postgresql://fixture@localhost/test", false],
  ["postgresql://fixture@127.0.0.1/test?host=db.example.test", false],
] as const)(
  "binds diagnostic test authority to the actual createDb input %s",
  async (url, expected) => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERIFY_DATABASE", "1");
    vi.stubEnv("DATABASE_URL", "postgresql://fixture@127.0.0.1/environment-only");
    vi.stubEnv("PGHOST", undefined);
    vi.stubEnv("PGHOSTADDR", undefined);
    vi.stubEnv("PGSERVICE", undefined);
    vi.stubEnv("PGSERVICEFILE", undefined);
    const db = createDb(url, { encryptContent: false });
    try {
      expect(isLoopbackTestClient(db.prisma)).toBe(expected);
      expect(isLoopbackTestClient(new Proxy(db.prisma, {}))).toBe(false);
      if (!expected) {
        const query = vi.spyOn(db.prisma.botMailSmoke, "findUnique");
        await expect(
          runAsSystem("offline binding test", () =>
            runInternalMailSmoke(db.prisma, "manifest", "bots.test"),
          ),
        ).rejects.toThrow("approval verification pending");
        expect(query).not.toHaveBeenCalled();
      }
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);

it.each(["PGHOST", "PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE"])(
  "does not grant fixture eligibility with %s overrides",
  async (key) => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("VERIFY_DATABASE", "1");
    vi.stubEnv(key, "not-a-fixture");
    const db = createDb("postgresql://fixture@127.0.0.1:55439/test", { encryptContent: false });
    try {
      expect(isLoopbackTestClient(db.prisma)).toBe(false);
    } finally {
      await db.prisma.$disconnect();
      await db.pool.end();
    }
  },
);

it.each([
  { mode: "production", verify: "1", url: "postgresql://fixture@127.0.0.1/test" },
  { mode: "development", verify: "1", url: "postgresql://fixture@127.0.0.1/test" },
  { mode: "test", verify: "0", url: "postgresql://fixture@127.0.0.1/test" },
  { mode: "test", verify: "1", url: "postgresql://fixture@db.example.test/test" },
  { mode: "test", verify: "1", url: "postgresql://fixture@127.0.0.1.example.test/test" },
  { mode: "test", verify: "1", url: "" },
  { mode: "test", verify: "1", url: "postgresql://fixture@127.0.0.1/test" },
])(
  "refuses diagnostic authority before any DB access for $mode $verify $url",
  async ({ mode, verify, url }) => {
    vi.stubEnv("NODE_ENV", mode);
    vi.stubEnv("VERIFY_DATABASE", verify);
    vi.stubEnv("DATABASE_URL", url);
    const access = vi.fn(() => {
      throw new Error("No DB operation should occur");
    });
    const db = new Proxy({}, { get: access });
    const scope = {
      ownerId: "fixture",
      organizationId: "org",
      charterHash: "a".repeat(64),
      approvalRef: "approval-fixture",
      botIds: ["a", "b", "c"] as [string, string, string],
    };
    await expect(
      runAsSystem("offline gate test", () => registerInternalMailSmoke(db as never, scope)),
    ).rejects.toThrow("approval verification pending");
    await expect(
      runAsSystem("offline gate test", () =>
        runInternalMailSmoke(db as never, "manifest", "bots.test"),
      ),
    ).rejects.toThrow("approval verification pending");
    expect(access).not.toHaveBeenCalled();
  },
);
