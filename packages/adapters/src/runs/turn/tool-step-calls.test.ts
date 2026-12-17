import { expect, it } from "vitest";
import { messageTranscript } from "../assembly/reply-context.js";
import { toolCompletionAuditPayload } from "./tool-completion-audit.js";
import { keepToolStepResult, keptToolResult, keptTurnTranscript } from "./tool-step-calls.js";

it.each(["read_email", "send_email", "delete_email", "claim_email_address"])(
  "does not retain %s results, early completions or failure details",
  (name) => {
    const completion = { name, executionId: "call", durationMs: 1, error: "private mail text" };
    const reply = {
      toolStepCalls: new Map(),
      keptResultChars: 0,
      earlyCompletions: new Map(),
      latestScreenshot: undefined,
    };
    keepToolStepResult(reply, completion, []);
    expect(reply.earlyCompletions.size).toBe(0);
    expect(keptToolResult(completion, [])).toBeUndefined();
    expect(JSON.stringify(toolCompletionAuditPayload(completion))).not.toContain(completion.error);
  },
);

it.each(["read_email", "use_tool", "list_files"])(
  "checks new and legacy transcripts for %s before replay",
  (name) => {
    const transcript = JSON.stringify({
      version: 1,
      represents: ["source"],
      messages: [
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "one",
              name,
              arguments:
                name === "use_tool" ? { name: "send_email", args: { text: "private" } } : {},
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "one",
          toolName: name,
          content: [{ type: "text", text: "sample" }],
        },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
      ],
    });
    const stored = JSON.stringify({ steps: [], transcript });
    for (const result of [
      keptTurnTranscript(transcript, []),
      messageTranscript({ toolHistory: stored }),
    ]) {
      if (name === "list_files") expect(result).toContain("sample");
      else expect(result).toBeUndefined();
    }
  },
);
