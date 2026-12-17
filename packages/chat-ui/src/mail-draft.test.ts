import type { MailMailboxDto, SendMailInput } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { canComposeMail, canSubmitMail, mailSubmission, replyReference } from "./mail-draft";

const virtual: MailMailboxDto = {
  id: "box",
  provider: "bot",
  address: "box@bots.invalid",
  displayName: "Bot",
  unreadCount: 0,
  internalCanSend: true,
};
const draft: SendMailInput = {
  mailboxId: "box",
  to: ["peer@bots.invalid"],
  subject: "Check",
  text: "Fixture",
};

it("gives the local id of an incoming internal message as the reply line, and nothing otherwise", () => {
  const incoming = { id: "local-1", internal: true, sent: false };
  expect(replyReference(virtual, incoming)).toBe("In-Reply-To: local-1");
  expect(replyReference(virtual, { ...incoming, sent: true })).toBeNull();
  expect(replyReference(virtual, { ...incoming, internal: undefined })).toBeNull();
  expect(replyReference({ ...virtual, internalCanSend: false }, incoming)).toBeNull();
  expect(replyReference({ ...virtual, internalCanSend: undefined }, incoming)).toBeNull();
  expect(replyReference(undefined, incoming)).toBeNull();
});

it("keeps legacy claimed external mail while failing closed for reserved addresses and history-only mailboxes", () => {
  const claimed = { ...virtual, address: "box@bots.test", internalCanSend: false };
  const legacy = { ...claimed, internalCanSend: undefined };
  expect(canComposeMail({ ...virtual, internalCanSend: false })).toBe(false);
  expect(canComposeMail({ ...virtual, internalCanSend: undefined })).toBe(false);
  expect(canComposeMail(claimed)).toBe(true);
  for (const box of [claimed, legacy]) {
    expect(canSubmitMail(box, draft)).toBe(false);
    expect(canSubmitMail(box, { ...draft, to: ["outside@example.test"] })).toBe(true);
  }
  expect(canSubmitMail(claimed, { ...draft, to: ["peer@BOTS.TEST"] })).toBe(false);
  expect(canSubmitMail(virtual, { ...draft, to: ["outside@example.test"] })).toBe(false);
  expect(
    canSubmitMail(virtual, { ...draft, to: ["peer@bots.invalid", "third@bots.invalid"] }),
  ).toBe(false);
  expect(canSubmitMail(virtual, { ...draft, cc: ["third@bots.invalid"] })).toBe(false);
  expect(canSubmitMail(undefined, draft)).toBe(false);
  expect(canSubmitMail(virtual, { ...draft, mailboxId: "other" })).toBe(false);
  expect(canSubmitMail(virtual, draft)).toBe(true);
  expect(
    canSubmitMail(
      { ...virtual, internalDomain: "bots.test" },
      { ...draft, to: ["claimed@BOTS.TEST"] },
    ),
  ).toBe(true);
});

it("reuses only identical failed submissions, including cc, subject, parent and mailbox", () => {
  const saved = mailSubmission(draft, { error: null });
  const failed = { error: new Error("offline"), input: saved };
  expect(mailSubmission(draft, failed).idempotencyKey).toBe(saved.idempotencyKey);
  expect(mailSubmission(draft, { ...failed, error: null }).idempotencyKey).not.toBe(
    saved.idempotencyKey,
  );
  for (const edit of [
    { mailboxId: "other" },
    { to: ["other@bots.invalid"] },
    { cc: ["other@bots.invalid"] },
    { subject: "Re: Check" },
    { text: "Changed" },
    { inReplyToMessageId: "parent" },
  ]) {
    expect(mailSubmission({ ...draft, ...edit }, failed).idempotencyKey).not.toBe(
      saved.idempotencyKey,
    );
  }
});
