import { expect, it, vi } from "vitest";
import { mailAccess } from "./bot-mail-access.js";

it("retains owner history scope but disables compose when the account allowance is zero", async () => {
  vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", "true");
  let limit = 0;
  const db = {
    spaceMember: { findFirst: async () => ({ organizationId: "org" }) },
    user: {
      findUnique: async () => ({
        emailVerified: true,
        deactivatedAt: null,
        botEmailLocalOnly: true,
        botEmailInternalOrgId: "org",
        botEmailDailyLimit: limit,
      }),
    },
  };
  const actor = { spaceId: "space", userId: "owner" };
  expect(await mailAccess(db as never, actor)).toEqual({ organizationId: "org", enabled: false });
  limit = 10;
  expect(await mailAccess(db as never, actor)).toEqual({ organizationId: "org", enabled: true });
  vi.stubEnv("BOT_INTERNAL_MAIL_ENABLED", undefined);
  expect(await mailAccess(db as never, actor)).toEqual({ organizationId: "org", enabled: false });
});
