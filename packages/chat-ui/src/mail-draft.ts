import type { MailMailboxDto, MailThreadDetailDto, SendMailInput } from "@rakazo/contracts";
import { newClientId } from "@rakazo/core";
import { useState } from "react";

const reserved = "bots.invalid";
const domain = (address: string) => address.slice(address.lastIndexOf("@") + 1).toLowerCase();

export function virtualMailbox(mailbox: MailMailboxDto) {
  return mailbox.provider === "bot" && domain(mailbox.address) === reserved;
}

export function canComposeMail(mailbox: MailMailboxDto | undefined) {
  return !!mailbox && (!virtualMailbox(mailbox) || mailbox.internalCanSend === true);
}

/**
 * The first line a reply sent from a shared chat needs: the local id of an incoming internal
 * message the owner can send from. Only the owner's own mailbox shows it, and only while sending
 * is on. It is not the message's email header and not the peer's id.
 */
export function replyReference(
  mailbox: MailMailboxDto | undefined,
  message: Pick<MailThreadDetailDto["messages"][number], "id" | "internal" | "sent">,
) {
  return mailbox?.internalCanSend === true && message.internal && !message.sent
    ? `In-Reply-To: ${message.id}`
    : null;
}

/** A claimed address still has its ordinary external route when internal delivery is off. */
export function canSubmitMail(mailbox: MailMailboxDto | undefined, draft: SendMailInput) {
  if (
    !mailbox ||
    draft.mailboxId !== mailbox.id ||
    !canComposeMail(mailbox) ||
    !draft.to.length ||
    !draft.text.trim() ||
    (!draft.inReplyToMessageId && !draft.subject?.trim())
  )
    return false;
  const recipients = [...draft.to, ...(draft.cc ?? [])];
  const localDomain = mailbox.internalDomain?.toLowerCase() ?? domain(mailbox.address);
  const local =
    virtualMailbox(mailbox) ||
    recipients.some(
      (address) =>
        domain(address) === reserved ||
        (mailbox.internalCanSend !== undefined && domain(address) === localDomain),
    );
  return (
    !local ||
    (mailbox.internalCanSend === true &&
      draft.to.length === 1 &&
      !draft.cc?.length &&
      (!virtualMailbox(mailbox) || [reserved, localDomain].includes(domain(draft.to[0]!))))
  );
}

/** Only a retry of the same failed submission uses the earlier key. No draft is stored on disk. */
export function mailSubmission(
  draft: SendMailInput,
  save: { input?: SendMailInput; error: Error | null },
): SendMailInput {
  const prior = save.error && save.input;
  const same =
    prior &&
    prior.mailboxId === draft.mailboxId &&
    prior.subject === draft.subject &&
    prior.text === draft.text &&
    prior.inReplyToMessageId === draft.inReplyToMessageId &&
    JSON.stringify(prior.to) === JSON.stringify(draft.to) &&
    JSON.stringify(prior.cc ?? []) === JSON.stringify(draft.cc ?? []);
  return { ...draft, idempotencyKey: (same && prior.idempotencyKey) || newClientId() };
}

/** Pin the parent while editing, even when new messages arrive or the mailbox refreshes. */
export function useMailReply(detail: MailThreadDetailDto, mailbox: MailMailboxDto | undefined) {
  const latest = detail.messages.at(-1);
  const inbound = detail.messages.findLast((message) => !message.sent);
  const parent = inbound ?? latest;
  const target = { address: inbound?.fromAddress ?? latest?.to[0] ?? "", id: parent?.id };
  const [editing, setEditing] = useState<{ text: string; target: typeof target } | null>(null);
  const active = editing?.target ?? target;
  const message = detail.messages.find((row) => row.id === active.id);
  const canReply =
    !!message &&
    !!active.address &&
    mailbox?.id === detail.mailboxId &&
    (message.internal
      ? !message.sent && mailbox.internalCanSend === true
      : !virtualMailbox(mailbox));
  const text = editing?.text ?? "";
  return {
    text,
    address: active.address,
    canReply,
    change: (value: string) => setEditing(value ? { text: value, target: active } : null),
    draft: {
      mailboxId: detail.mailboxId,
      to: [active.address],
      text: text.trim(),
      inReplyToMessageId: active.id,
    },
  };
}
