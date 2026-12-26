/** These pass wire validation but cannot act on mail. Only the approval queue can
 * replace them with the exact approved arguments, before the tool checks access. */
export function mailReplayArgs(name: string): Record<string, string | string[]> {
  switch (name) {
    case "send_email":
      return { to: [], text: "" };
    case "delete_email":
      return { ids: [""] };
    case "claim_email_address":
      return { name: "" };
    default:
      return { id: "" };
  }
}
