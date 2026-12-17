import type { MailFolder, MailMessage, MailThreadSummary } from "@rakazo/adapter-kit";
import { storedEmailAttachments } from "@rakazo/db";
import { effectiveThreadId } from "./bot-mail-threading.js";

export type BotEmailRow = {
  id: string;
  botId: string;
  threadId: string | null;
  messageId: string | null;
  references: string[];
  fromAddress: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  sent: boolean;
  verified: boolean;
  internalOwnerId?: string | null;
  readAt: Date | null;
  archivedAt: Date | null;
  receivedAt: Date;
  attachments: unknown;
  labels?: Array<{ labelId: string }>;
};

export function toMailMessage(row: BotEmailRow): MailMessage {
  return {
    id: row.id,
    threadId: effectiveThreadId(row),
    mailboxId: row.botId,
    messageId: row.messageId,
    references: row.references,
    fromAddress: row.fromAddress,
    fromName: row.fromName,
    to: row.to,
    cc: row.cc,
    subject: row.subject,
    text: row.text,
    sent: row.sent,
    verified: row.verified,
    ...(row.internalOwnerId ? { internal: true } : {}),
    readAt: row.readAt ? row.readAt.toISOString() : null,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    receivedAt: row.receivedAt.toISOString(),
    attachments: storedEmailAttachments(row),
    labelIds: row.labels ? row.labels.map((l) => l.labelId) : [],
  };
}

function snippetOf(text: string): string {
  return text.slice(0, 160).replace(/\s+/g, " ").trim();
}

/** Group authorized, decrypted rows into folder-specific local thread summaries. */
export function groupRowsIntoThreadSummaries(
  rows: readonly BotEmailRow[],
  options: { folder: MailFolder; labelId?: string; limit?: number },
): MailThreadSummary[] {
  const byThread = new Map<string, BotEmailRow[]>();
  for (const row of rows) {
    const key = `${row.botId}:${effectiveThreadId(row)}`;
    const list = byThread.get(key);
    if (list) list.push(row);
    else byThread.set(key, [row]);
  }
  const summaries: MailThreadSummary[] = [];
  for (const group of byThread.values()) {
    group.sort(
      (a, b) => a.receivedAt.getTime() - b.receivedAt.getTime() || a.id.localeCompare(b.id),
    );
    const first = group[0]!;
    const latest = group.at(-1)!;
    const threadId = effectiveThreadId(first);
    const labelIds = [...new Set(group.flatMap((m) => (m.labels ?? []).map((l) => l.labelId)))];
    if (options.labelId && !labelIds.includes(options.labelId)) continue;
    const hasActiveInbound = group.some((m) => !m.sent && m.archivedAt === null);
    const hasUnread = group.some((m) => !m.sent && m.readAt === null && m.archivedAt === null);
    const hasSent = group.some((m) => m.sent);
    const isArchived = group.every((m) => m.archivedAt !== null);
    if (!options.labelId) {
      if (options.folder === "inbox" && !hasActiveInbound) continue;
      if (options.folder === "sent" && !hasSent) continue;
      if (options.folder === "archived" && !isArchived) continue;
      if (options.folder === "unread" && !hasUnread) continue;
    }
    const participants = [
      ...new Set(group.map((m) => m.fromName || m.fromAddress).filter(Boolean)),
    ];
    summaries.push({
      id: threadId,
      mailboxId: first.botId,
      subject: first.subject || latest.subject,
      snippet: snippetOf(latest.text),
      fromAddress: latest.fromAddress,
      fromName: latest.fromName,
      participants,
      lastMessageId: latest.id,
      lastMessageAt: latest.receivedAt.toISOString(),
      messageCount: group.length,
      unread: hasUnread,
      archived: isArchived,
      hasSent,
      hasAttachments: group.some((m) => storedEmailAttachments(m).length > 0),
      labelIds,
    });
  }
  summaries.sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt));
  return summaries.slice(0, options.limit ?? 50);
}
