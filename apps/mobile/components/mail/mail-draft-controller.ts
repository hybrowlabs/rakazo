import { canSubmitMail, mailSubmission, useMailReply } from "@rakazo/chat-ui/hooks";
import type { MailMailboxDto, MailThreadDetailDto, SendMailInput } from "@rakazo/contracts";
import { useState } from "react";
import { refreshRpcQueries, useSave } from "../../lib/query/query";

function useMailSend(onSent: () => void, onFailed: (cause: Error) => void) {
  const save = useSave({
    save: (input: SendMailInput, send) => send("mail/send", input),
    onSaved: () => {
      onSent();
      void refreshRpcQueries("mail/threads");
      void refreshRpcQueries("mail/thread");
    },
    onFailed,
  });
  return {
    pending: save.pending,
    submit(draft: SendMailInput) {
      if (!save.pending) save.run(mailSubmission(draft, save));
    },
  };
}

export function useMailCompose(
  mailbox: MailMailboxDto,
  onClose: () => void,
  onFailed: (cause: Error) => void,
) {
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [text, setText] = useState("");
  const send = useMailSend(onClose, onFailed);
  const draft = {
    mailboxId: mailbox.id,
    to: [to.trim()],
    subject: subject.trim(),
    text: text.trim(),
  };
  const ready = !!to.trim() && canSubmitMail(mailbox, draft);
  return {
    to,
    setTo,
    subject,
    setSubject,
    text,
    setText,
    ready,
    pending: send.pending,
    submit() {
      if (ready) send.submit(draft);
    },
  };
}

export function useMailReplyController(
  mailbox: MailMailboxDto | undefined,
  detail: MailThreadDetailDto,
  onFailed: (cause: Error) => void,
) {
  const reply = useMailReply(detail, mailbox);
  const send = useMailSend(() => reply.change(""), onFailed);
  const ready = reply.canReply && canSubmitMail(mailbox, reply.draft);
  return {
    ...reply,
    ready,
    pending: send.pending,
    submit() {
      if (ready) send.submit(reply.draft);
    },
  };
}
