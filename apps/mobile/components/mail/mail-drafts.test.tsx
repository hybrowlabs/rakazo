// @vitest-environment jsdom
import type { MailMailboxDto, MailThreadDetailDto } from "@rakazo/contracts";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMailCompose, useMailReplyController } from "./mail-draft-controller";

function ComposeHarness({ mailbox, onClose }: { mailbox: MailMailboxDto; onClose: () => void }) {
  const draft = useMailCompose(mailbox, onClose, () => {});
  return (
    <div>
      <input value={draft.to} onChange={(e) => draft.setTo(e.target.value)} />
      <input value={draft.subject} onChange={(e) => draft.setSubject(e.target.value)} />
      <input value={draft.text} onChange={(e) => draft.setText(e.target.value)} />
      <button type="button" disabled={!draft.ready || draft.pending} onClick={draft.submit}>
        Send
      </button>
    </div>
  );
}
function ReplyHarness({
  mailbox,
  detail,
}: {
  mailbox: MailMailboxDto;
  detail: MailThreadDetailDto;
}) {
  const reply = useMailReplyController(mailbox, detail, () => {});
  return reply.canReply ? (
    <div>
      <input value={reply.text} onChange={(e) => reply.change(e.target.value)} />
      <button type="button" disabled={!reply.ready || reply.pending} onClick={reply.submit}>
        Send
      </button>
    </div>
  ) : null;
}

const rpc = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api/api", () => ({
  rpc,
  currentApiBase: () => "http://api.test",
  selectedSpaceId: () => "space",
  captureApiRequestContext: async () => ({
    apiBase: "http://api.test",
    sessionGeneration: 1,
    headers: { "x-rakazo-space-id": "space" },
  }),
}));
vi.mock("../../lib/api/session", () => ({ currentSessionGeneration: () => 1 }));
const mailbox: MailMailboxDto = {
  provider: "bot",
  id: "box",
  address: "box@bots.invalid",
  internalCanSend: true,
  displayName: "Fixture",
  unreadCount: 0,
};
const detail: MailThreadDetailDto = {
  id: "thread",
  subject: "Check",
  mailboxId: "box",
  labels: [],
  messages: [
    {
      id: "first",
      threadId: "thread",
      mailboxId: "box",
      messageId: null,
      references: [],
      fromName: "Peer",
      fromAddress: "peer@bots.invalid",
      to: [mailbox.address],
      cc: [],
      subject: "Check",
      text: "Fixture",
      sent: false,
      verified: false,
      internal: true,
      readAt: null,
      archivedAt: null,
      receivedAt: "2026-01-01T00:00:00Z",
      attachments: [],
      labelIds: [],
    },
  ],
};
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  rpc.mockReset().mockRejectedValue(new Error("offline"));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});
function type(index: number, text: string) {
  const field = container.querySelectorAll("input")[index]!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function send() {
  await act(async () => container.querySelector("button")!.click());
}
it("keeps the compose key on a failed tap, rotates on edit and closes after success", async () => {
  const close = vi.fn();
  await act(async () => root.render(<ComposeHarness mailbox={mailbox} onClose={close} />));
  type(0, "peer@bots.invalid");
  type(1, "Check");
  type(2, "One");
  await act(async () => {
    container.querySelector("button")!.click();
    container.querySelector("button")!.click();
  });
  expect(rpc).toHaveBeenCalledTimes(1);
  await send();
  expect(close).not.toHaveBeenCalled();
  const first = rpc.mock.calls[0]![1];
  expect(first).toMatchObject({
    mailboxId: "box",
    text: "One",
    idempotencyKey: expect.any(String),
  });
  expect(rpc.mock.calls[1]![1]).toEqual(first);
  rpc.mockResolvedValueOnce({});
  type(2, "Two");
  await send();
  expect(rpc.mock.calls[2]![1].idempotencyKey).not.toBe(first.idempotencyKey);
  expect(close).toHaveBeenCalledOnce();
});
it("pins the original reply through refresh and suppresses it on disable", async () => {
  await act(async () => root.render(<ReplyHarness mailbox={mailbox} detail={detail} />));
  type(0, "Reply");
  await send();
  const changed = {
    ...detail,
    messages: [...detail.messages, { ...detail.messages[0]!, id: "newer" }],
  };
  await act(async () => root.render(<ReplyHarness mailbox={mailbox} detail={changed} />));
  await send();
  expect(rpc.mock.calls[0]![1]).toMatchObject({
    inReplyToMessageId: "first",
    idempotencyKey: expect.any(String),
  });
  expect(rpc.mock.calls[1]![1]).toEqual(rpc.mock.calls[0]![1]);
  await act(async () =>
    root.render(<ReplyHarness mailbox={{ ...mailbox, internalCanSend: false }} detail={changed} />),
  );
  expect(container.querySelector("button")).toBeNull();
});
it("does not compose from retained virtual history or reply from an internal Sent copy", async () => {
  await act(async () =>
    root.render(
      <ComposeHarness mailbox={{ ...mailbox, internalCanSend: false }} onClose={() => {}} />,
    ),
  );
  type(0, "peer@bots.invalid");
  type(1, "Check");
  type(2, "Fixture");
  expect(container.querySelector("button")!.disabled).toBe(true);
  await send();
  expect(rpc).not.toHaveBeenCalled();
  const sent = { ...detail, messages: [{ ...detail.messages[0]!, sent: true }] };
  await act(async () => root.render(<ReplyHarness mailbox={mailbox} detail={sent} />));
  expect(container.querySelector("input,button")).toBeNull();
});
it("clears a successful reply and gives the next intentional reply a new key", async () => {
  rpc.mockResolvedValue({});
  await act(async () => root.render(<ReplyHarness mailbox={mailbox} detail={detail} />));
  type(0, "Same text");
  await send();
  expect(container.querySelector("input")!.value).toBe("");
  type(0, "Same text");
  await send();
  expect(rpc.mock.calls[0]![1].idempotencyKey).not.toBe(rpc.mock.calls[1]![1].idempotencyKey);
});
