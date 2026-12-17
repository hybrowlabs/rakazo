import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { AgentRunModel } from "@rakazo/adapter-kit";
import { TRANSCRIPT_RESULT_OMITTED } from "../../meetings/meeting-chat.prompt.js";
import { READ_MEETING_TRANSCRIPT } from "../../meetings/meeting-chat.tool-definition.js";
import {
  expireToolResultNotice,
  MAIL_RESULT_OMITTED,
  TOOL_RESULT_UNAVAILABLE,
} from "../../runtime/context/tool-result-recovery.prompt.js";
import { READ_TOOL_RESULT } from "../../runtime/context/tool-result-recovery.tool-definition.js";
import { withoutThinkingFrom } from "../../runtime/thinking-signatures.js";
import { withoutMailSteps } from "../assembly/reply-snapshot.js";
import { mailReplayArgs } from "../lifecycle/mail-replay.js";
import { MAIL_TOOL, mailCall } from "./tool-completion-audit.js";

export interface TurnModelSelection {
  provider: string;
  id: string;
  connectionId?: string;
  fixedPersonalConnection?: true;
  auth: "oauth" | "api-key";
  thinkingLevel?: AgentRunModel["thinkingLevel"];
}

export interface ComputerModeCheckpoint {
  version: 1;
  mode: "main" | "computer";
  main: TurnModelSelection;
  computer: TurnModelSelection;
}

/** Internal, versioned transcript; never a client event payload. */
export interface TurnCheckpoint {
  version: 1;
  /** Credential-free role state; absent on legacy checkpoints. */
  computerMode?: ComputerModeCheckpoint;
  /** Active backup account for a turn saved outside computer mode. */
  backupModel?: TurnModelSelection;
  provider: string;
  model: string;
  systemPrompt: string;
  pendingToolCallId: string;
  messages: Message[];
  historyMessageIds?: string[];
  /** Connector tool IDs shown by find_tool and the connector that owns each one. */
  foundConnectorTools?: [id: string, connectorId: string][];
  /** The instructions the saved system prompt was built from; own writes resume guarding on it. */
  ownInstructionsBaseline?: string;
  /** Executor-assigned occurrences include canonical arguments and the paused call. */
  effectOccurrences?: Array<{ executionId: string; fingerprint: string; occurrence: number }>;
  /** Tool calls the turn made before it was saved; the resumed turn counts on from here. */
  toolCallCount?: number;
  /** The reply so far, saved only when the turn was handed back between steps. */
  reply?: unknown;
  routineItemsEnabled?: true;
  routineItemNotes?: unknown;
  /** Only explicit sequential checkpoints guarantee an unstarted tail. */
  executionMode?: "parallel" | "sequential";
}

export function serializeTurnCheckpoint(checkpoint: TurnCheckpoint): string {
  return JSON.stringify({
    ...checkpoint,
    reply: withoutMailSteps(checkpoint.reply),
    messages: checkpoint.messages.map(savedMessageFilter()),
  });
}

/**
 * A saved turn keeps no mail the bot read or wrote. Mail access can change while a turn waits, so a
 * resumed turn reads it again. Pending mail calls retain only their tool name and wire identity.
 * Match results to calls in transcript order, as wire IDs may repeat.
 */
export function savedMessageFilter() {
  const calls = new Map<string, boolean>();
  return <T extends AgentMessage>(message: T): T => {
    if (message.role === "assistant") {
      const content = message.content.map((part) => {
        if (part.type !== "toolCall") return part;
        const mail = mailCall(part.name, part.arguments);
        calls.set(part.id, mail);
        if (!mail) return part;
        const target = part.name === "use_tool" && part.arguments?.name;
        return {
          ...part,
          argumentsError: undefined,
          arguments:
            typeof target === "string"
              ? { name: target, arguments: mailReplayArgs(target) }
              : mailReplayArgs(part.name),
        };
      });
      return { ...message, content };
    }
    if (message.role === "toolResult") {
      const mail = calls.get(message.toolCallId);
      calls.delete(message.toolCallId);
      if (
        mail ||
        MAIL_TOOL.test(message.toolName) ||
        (mail === undefined && message.toolName === "use_tool")
      )
        return {
          ...message,
          content: [{ type: "text", text: MAIL_RESULT_OMITTED }],
          details: undefined,
        };
    }
    return withoutSavedToolEvidence(message);
  };
}

/** Keep the wire result paired with its call without saving the evidence the tool read. */
function withoutSavedToolEvidence<T extends AgentMessage>(message: T): T {
  if (message.role !== "toolResult") return message;
  const note =
    message.toolName === READ_MEETING_TRANSCRIPT
      ? TRANSCRIPT_RESULT_OMITTED
      : message.toolName === READ_TOOL_RESULT
        ? TOOL_RESULT_UNAVAILABLE
        : undefined;
  if (!note) {
    const content = message.content.map((part) => {
      if (part.type !== "text") return part;
      const text = expireToolResultNotice(part.text);
      return text === part.text ? part : { ...part, text };
    });
    return content.some((part, index) => part !== message.content[index])
      ? { ...message, content }
      : message;
  }
  return {
    ...message,
    content: [{ type: "text", text: note }],
    details: undefined,
  };
}

export function restoreTurnCheckpoint(
  blob: string,
  model: Pick<AgentRunModel, "provider" | "id">,
): TurnCheckpoint {
  const checkpoint = JSON.parse(blob) as TurnCheckpoint;
  if (
    checkpoint.version !== 1 ||
    typeof checkpoint.systemPrompt !== "string" ||
    typeof checkpoint.provider !== "string" ||
    typeof checkpoint.model !== "string" ||
    typeof checkpoint.pendingToolCallId !== "string" ||
    !Array.isArray(checkpoint.messages) ||
    (checkpoint.foundConnectorTools !== undefined &&
      (!Array.isArray(checkpoint.foundConnectorTools) ||
        !checkpoint.foundConnectorTools.every(
          (entry) =>
            Array.isArray(entry) &&
            entry.length === 2 &&
            typeof entry[0] === "string" &&
            typeof entry[1] === "string",
        )))
  ) {
    throw new Error("Unsupported turn checkpoint");
  }
  const messages = checkpoint.messages.map(savedMessageFilter());
  while (messages.at(-1)?.role === "assistant") {
    const tail = messages.at(-1)!;
    if (tail.role !== "assistant" || (tail.stopReason !== "aborted" && tail.stopReason !== "error"))
      break;
    messages.pop();
  }
  return {
    ...checkpoint,
    reply: withoutMailSteps(checkpoint.reply),
    messages:
      checkpoint.provider === model.provider && checkpoint.model === model.id
        ? messages
        : withoutThinkingFrom(messages, 0),
  };
}

/** The calls a saved turn runs when it resumes: the pending one, or every unresolved one in turn. */
export function resumingTurnCheckpointCalls(checkpoint: TurnCheckpoint): ToolCall[] {
  const unresolved = unresolvedTurnCheckpointCalls(checkpoint.messages);
  return checkpoint.executionMode === "sequential"
    ? unresolved
    : unresolved.filter((call) => call.id === checkpoint.pendingToolCallId);
}

/** Match results in transcript order: wire IDs may repeat in later responses. */
export function unresolvedTurnCheckpointCalls(messages: Message[]): ToolCall[] {
  const pending = new Map<string, ToolCall>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.content) if (call.type === "toolCall") pending.set(call.id, call);
    } else if (message.role === "toolResult") {
      pending.delete(message.toolCallId);
    }
  }
  return [...pending.values()];
}
