// Operator-only: bot-email-policy.js status <email> | internal-status <email> <organization-id> | internal <email> <organization-id|off> | limit <email> <0..1000> | replies <email> on|off | allow|deny <email> <recipient>
import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import { BotEmailRecipientSchema } from "@rakazo/contracts";
import {
  createDb,
  internalMailStatus,
  pruneInternalMailSmokes,
  registerInternalMailSmoke,
  runAsSystem,
  runInternalMailSmoke,
} from "@rakazo/db";
import { loadEnv } from "../env.js";

const [action, rawAddress, value, ...extra] = process.argv.slice(2);
const address = rawAddress ?? "";
const recipient = BotEmailRecipientSchema.safeParse(value?.trim());
if (
  (!address && action !== "internal-prune") ||
  (extra.length && action !== "internal-register") ||
  !(
    (action === "internal-prune" && rawAddress === undefined && value === undefined) ||
    (action === "internal-smoke" && value === undefined && /^[a-f0-9-]{36}$/.test(address)) ||
    (action === "internal-register" &&
      Boolean(value) &&
      extra.length === 5 &&
      /^[a-f0-9]{64}$/.test(extra[0]!) &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(extra[1]!)) ||
    ((action === "internal" || action === "internal-status") && Boolean(value?.trim())) ||
    (action === "status" && value === undefined) ||
    (action === "limit" && /^(?:0|[1-9]\d{0,3})$/.test(value ?? "") && Number(value) <= 1000) ||
    (action === "replies" && (value === "on" || value === "off")) ||
    ((action === "allow" || action === "deny") && recipient.success)
  )
) {
  process.stderr.write(
    "Usage: bot-email-policy.js status <email> | internal-status <email> <organization-id> | internal <email> <organization-id|off> | limit <email> <0..1000> | replies <email> on|off | allow|deny <email> <recipient>\n",
  );
  process.exit(2);
}

await unwrapEnvFromKeyManager();
const env = loadEnv();
const { prisma, pool } = createDb(env.databaseUrl, { keyProvider: contentKeyProviderFromEnv() });
try {
  if (action === "internal-prune") {
    const result = await runAsSystem("operator prune expired internal-mail diagnostics", () =>
      pruneInternalMailSmokes(prisma),
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (action === "internal-smoke") {
    const result = await runAsSystem("operator registered internal-mail diagnostic", () =>
      runInternalMailSmoke(prisma, address, env.inboundEmail?.domain ?? ""),
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else if (action === "internal-register") {
    const matches = await runAsSystem("resolve a diagnostic account", () =>
      prisma.user.findMany({
        where: { email: { equals: address.trim(), mode: "insensitive" } },
        select: { id: true },
        take: 2,
      }),
    );
    if (matches.length !== 1) throw new Error("No single account has that email");
    const result = await runAsSystem("operator register approved diagnostic", () =>
      registerInternalMailSmoke(prisma, {
        ownerId: matches[0]!.id,
        expectedEmail: address.trim(),
        organizationId: value!,
        charterHash: extra[0]!,
        approvalRef: extra[1]!,
        botIds: [extra[2]!, extra[3]!, extra[4]!],
      }),
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    const report = await runAsSystem("manage an account's bot email sending policy", () =>
      prisma.$transaction(async (tx) => {
        const matches = await tx.user.findMany({
          where: { email: { equals: address.trim(), mode: "insensitive" } },
          select: { id: true },
          take: 2,
        });
        if (matches.length !== 1) throw new Error("No single account has that email");
        const userId = matches[0]!.id;
        if (action === "internal-status")
          return `${JSON.stringify(await internalMailStatus(tx, userId, value!.trim()))}\n`;
        await tx.$queryRaw`SELECT id FROM "user" WHERE id=${userId} FOR NO KEY UPDATE`;
        const select = {
          botEmailDailyLimit: true,
          botEmailRepliesEnabled: true,
          botEmailAllowedRecipients: true,
        } as const;
        const previous = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { ...select, email: true },
        });
        if (previous.email.toLowerCase() !== address.trim().toLowerCase())
          throw new Error("Account email changed while waiting; no policy change was applied");
        if (action === "internal") {
          const org = value === "off" ? null : value!.trim();
          const account = await tx.user.findUniqueOrThrow({
            where: { id: userId },
            select: { emailVerified: true, deactivatedAt: true, botEmailInternalOrgId: true },
          });
          if (!account.emailVerified || account.deactivatedAt)
            throw new Error("A verified active account is required");
          const scope = org ?? account.botEmailInternalOrgId;
          if (org) {
            const member =
              await tx.$queryRaw`SELECT id FROM member WHERE "organizationId"=${org} AND "userId"=${userId} AND role='owner' FOR SHARE`;
            if (!Array.isArray(member) || member.length !== 1)
              throw new Error("Organization owner required");
            if (account.botEmailInternalOrgId && account.botEmailInternalOrgId !== org)
              throw new Error("Disable the previous scope first");
            const bots = await tx.$queryRaw<
              { id: string; archivedAt: Date | null; internalMailName: string | null }[]
            >`
            SELECT b.id,b."archivedAt",b."internalMailName" FROM bots b JOIN spaces s ON s.id=b."spaceId"
            JOIN space_members sm ON sm."spaceId"=s.id AND sm."userId"=b."userId"
            WHERE b."userId"=${userId} AND s."organizationId"=${org} AND sm.role='owner'
              AND s."pausedAt" IS NULL AND s."deletingAt" IS NULL ORDER BY b.id LIMIT 51 FOR UPDATE OF b FOR SHARE OF s,sm`;
            if (bots.length > 50)
              throw new Error("Internal mail enrollment supports up to 50 bots");
            for (const bot of bots) {
              if (bot.archivedAt) continue;
              if (!bot.internalMailName)
                await tx.$executeRaw`UPDATE bots SET "internalMailName"=bot_internal_mail_name() WHERE id=${bot.id} AND "internalMailName" IS NULL`;
            }
          }
          await tx.user.update({
            where: { id: userId },
            data: { botEmailInternalOrgId: org, ...(org ? { botEmailLocalOnly: true } : {}) },
          });
          const report = scope ? await internalMailStatus(tx, userId, scope) : null;
          await tx.securityEvent.create({
            data: {
              type: "bot_email.internal.policy",
              userId,
              metadata: {
                by: "operator",
                enabled: Boolean(org),
                ...(report && { active: report.active, addressed: report.addressed }),
                changed: account.botEmailInternalOrgId !== org,
              },
            },
          });
          if (!report) return "Internal mail: off; no prior scope\n";
          return `Internal mail: ${org ? "on" : "off"}; active: ${report.active}; addressed: ${report.addressed}\n`;
        }
        const policy =
          action === "status"
            ? previous
            : await tx.user.update({
                where: { id: userId },
                data:
                  action === "limit"
                    ? { botEmailDailyLimit: Number(value) }
                    : action === "replies"
                      ? { botEmailRepliesEnabled: value === "on" }
                      : {
                          botEmailAllowedRecipients:
                            action === "allow"
                              ? [
                                  ...new Set([
                                    ...previous.botEmailAllowedRecipients,
                                    recipient.data!,
                                  ]),
                                ]
                              : previous.botEmailAllowedRecipients.filter(
                                  (address) => address !== recipient.data!,
                                ),
                        },
                select,
              });
        if (action !== "status")
          await tx.securityEvent.create({
            data: {
              type: "bot_email.policy.changed",
              userId,
              metadata: {
                by: "operator",
                previousLimit: previous.botEmailDailyLimit,
                previousReplies: previous.botEmailRepliesEnabled,
                limit: policy.botEmailDailyLimit,
                replies: policy.botEmailRepliesEnabled,
                recipientCount: policy.botEmailAllowedRecipients.length,
                previousRecipientCount: previous.botEmailAllowedRecipients.length,
                change: action,
                changed:
                  previous.botEmailDailyLimit !== policy.botEmailDailyLimit ||
                  previous.botEmailRepliesEnabled !== policy.botEmailRepliesEnabled ||
                  previous.botEmailAllowedRecipients.length !==
                    policy.botEmailAllowedRecipients.length,
                ...((action === "allow" || action === "deny") && recipient.success
                  ? { recipient: recipient.data }
                  : {}),
              },
            },
          });
        process.stdout.write(
          `Daily recipient allowance: ${policy.botEmailDailyLimit}\nExternal replies: ${policy.botEmailRepliesEnabled ? "on" : "off"}\nApproved recipients: ${policy.botEmailAllowedRecipients.length}\n`,
        );
        if (action === "status")
          for (const approved of policy.botEmailAllowedRecipients)
            process.stdout.write(`${approved}\n`);
      }),
    );
    if (report) process.stdout.write(report);
  }
} finally {
  await prisma.$disconnect();
  await pool.end();
}
