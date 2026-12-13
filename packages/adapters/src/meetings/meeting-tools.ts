import type { MeetingPlatform } from "@rakazo/contracts";
import { hasLeftMeeting, MeetingPlatformSchema, MeetingStatusSchema } from "@rakazo/contracts";
import { ClientError, isBackgroundRunTrigger } from "@rakazo/core";
import type { FleetCardSummary } from "../approvals/approval-ask.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import type { ToolHandlers } from "../runs/tools/run-tool-gate.js";
import { refusal } from "../runs/turn/tool-refusal.js";
import { parseMeetingUrl } from "./meeting-link.js";
import { MAX_MEETING_SCHEDULE_AHEAD_MS, MIN_MEETING_SCHEDULE_LEAD_MS } from "./meeting-service.js";
import {
  JOIN_MEETING,
  joinMeetingArgs,
  LEAVE_MEETING,
  LIST_MEETINGS,
  leaveMeetingArgs,
  listMeetingsArgs,
  SCHEDULE_MEETING_BOT,
  scheduleMeetingBotArgs,
} from "./meeting-tools.tool-definition.js";

const PLATFORM_LABELS: Record<MeetingPlatform, string> = {
  google_meet: "Google Meet",
  zoom: "Zoom",
  microsoft_teams: "Microsoft Teams",
};

/**
 * Whether a run is offered meeting bot tools. Meetings belong to the bot owner's own app chat,
 * never a group, external messaging channel, private member chat, or background trigger.
 */
export function meetingBotToolAccess(
  deps: Pick<ExecutorDeps, "meetings">,
  run: { userId: string; spaceId: string; trigger: string },
  parts: {
    records: {
      bot: { userId: string };
      conversationThread: { groupId: string | null; externalConversationId: string | null };
      nonOwnerChatRun: boolean;
      privateMemberUserId: string | null;
    };
    capabilities: { ownerStartedRun: boolean };
  },
): boolean {
  const { bot, conversationThread: thread, nonOwnerChatRun, privateMemberUserId } = parts.records;
  return (
    Boolean(deps.meetings?.enabled(run.spaceId)) &&
    parts.capabilities.ownerStartedRun &&
    run.userId === bot.userId &&
    !privateMemberUserId &&
    !thread.groupId &&
    !thread.externalConversationId &&
    !nonOwnerChatRun &&
    !isBackgroundRunTrigger(run.trigger)
  );
}

/** Validates and canonicalizes a meeting write call before showing an approval card. */
export async function prepareMeetingTool(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
): Promise<{ args: Record<string, unknown>; summary: FleetCardSummary } | { error: string }> {
  const meetings = ctx.deps.meetings;
  if (!meetings?.enabled(ctx.run.spaceId)) {
    return refusal("meetings_unavailable", "Meetings are not available in this Space.");
  }
  if (name === JOIN_MEETING) {
    const parsed = joinMeetingArgs.safeParse(args);
    if (!parsed.success) {
      return refusal("meeting_args_invalid", parsed.error.issues[0]!.message);
    }
    let meeting: ReturnType<typeof parseMeetingUrl>;
    try {
      meeting = parseMeetingUrl(parsed.data.meeting_url);
    } catch (error) {
      return refusal(
        "meeting_url_invalid",
        error instanceof ClientError ? error.message : "Enter a valid meeting link.",
      );
    }
    const canonical = {
      meeting_url: meeting.url,
      share_transcript: parsed.data.share_transcript,
    };
    return {
      args: canonical,
      summary: {
        title: `Join ${PLATFORM_LABELS[meeting.platform]} meeting now?`,
        lines: [
          `Link: ${meeting.url}`,
          canonical.share_transcript
            ? "Transcript will be shared with this bot's chat and Artifacts."
            : "Transcript will stay private to the Meetings tab.",
          "Joins as a meeting bot and announces recording in chat.",
        ],
      },
    };
  }
  if (name === SCHEDULE_MEETING_BOT) {
    const parsed = scheduleMeetingBotArgs.safeParse(args);
    if (!parsed.success) {
      return refusal("meeting_args_invalid", parsed.error.issues[0]!.message);
    }
    let meeting: ReturnType<typeof parseMeetingUrl>;
    try {
      meeting = parseMeetingUrl(parsed.data.meeting_url);
    } catch (error) {
      return refusal(
        "meeting_url_invalid",
        error instanceof ClientError ? error.message : "Enter a valid meeting link.",
      );
    }
    const scheduledFor = new Date(parsed.data.join_at);
    const targetMs = scheduledFor.getTime();
    const nowMs = Date.now();
    if (!Number.isFinite(targetMs) || targetMs < nowMs + MIN_MEETING_SCHEDULE_LEAD_MS) {
      return refusal(
        "meeting_schedule_invalid",
        "join_at must be at least 1 minute in the future; use join_meeting to join immediately.",
      );
    }
    if (targetMs > nowMs + MAX_MEETING_SCHEDULE_AHEAD_MS) {
      return refusal("meeting_schedule_invalid", "join_at can be at most 30 days in the future.");
    }
    const canonical = {
      meeting_url: meeting.url,
      join_at: scheduledFor.toISOString(),
      share_transcript: parsed.data.share_transcript,
    };
    return {
      args: canonical,
      summary: {
        title: `Schedule bot for ${PLATFORM_LABELS[meeting.platform]} meeting?`,
        lines: [
          `Link: ${meeting.url}`,
          `Join at: ${canonical.join_at}`,
          canonical.share_transcript
            ? "Transcript will be shared with this bot's chat and Artifacts."
            : "Transcript will stay private to the Meetings tab.",
          "Joins as a meeting bot and announces recording in chat.",
        ],
      },
    };
  }
  if (name === LEAVE_MEETING) {
    const parsed = leaveMeetingArgs.safeParse(args);
    if (!parsed.success) {
      return refusal("meeting_args_invalid", parsed.error.issues[0]!.message);
    }
    const canonical = { meeting_id: parsed.data.meeting_id };
    return {
      args: canonical,
      summary: {
        title: "Leave or cancel scheduled meeting?",
        lines: [`Meeting ID: ${canonical.meeting_id}`],
      },
    };
  }
  return refusal("meetings_unavailable", `${name} is not a meeting write tool.`);
}

function actorFor(ctx: RunContext) {
  return { userId: ctx.run.userId, spaceId: ctx.run.spaceId };
}

function formatMeetingError(error: unknown): { error: string } {
  if (error instanceof ClientError) return { error: error.message };
  throw error;
}

/** Meeting bot tools: join immediately, schedule for a future time, leave/cancel, or list. */
export const meetingBotToolHandlers: ToolHandlers = {
  async [JOIN_MEETING](ctx, call) {
    const meetings = ctx.deps.meetings;
    if (!meetings?.enabled(ctx.run.spaceId)) {
      return call.finish({ error: "Meetings are not available in this Space." });
    }
    const parsed = joinMeetingArgs.safeParse(call.args);
    if (!parsed.success) {
      return call.finish({ error: parsed.error.issues[0]!.message });
    }
    try {
      const session = await meetings.startSession(
        actorFor(ctx),
        ctx.bot.id,
        parsed.data.meeting_url,
        {
          shareTranscript: parsed.data.share_transcript,
        },
      );
      return call.finish({
        meeting_id: session.id,
        platform: session.platform,
        status: session.status,
        share_transcript: parsed.data.share_transcript,
        ...(session.error ? { error: session.error } : {}),
      });
    } catch (error) {
      return call.finish(formatMeetingError(error));
    }
  },

  async [SCHEDULE_MEETING_BOT](ctx, call) {
    const meetings = ctx.deps.meetings;
    if (!meetings?.enabled(ctx.run.spaceId)) {
      return call.finish({ error: "Meetings are not available in this Space." });
    }
    const parsed = scheduleMeetingBotArgs.safeParse(call.args);
    if (!parsed.success) {
      return call.finish({ error: parsed.error.issues[0]!.message });
    }
    try {
      const session = await meetings.startSession(
        actorFor(ctx),
        ctx.bot.id,
        parsed.data.meeting_url,
        {
          shareTranscript: parsed.data.share_transcript,
          scheduledFor: new Date(parsed.data.join_at),
        },
      );
      return call.finish({
        meeting_id: session.id,
        platform: session.platform,
        status: session.status,
        scheduled_for: session.scheduledFor?.toISOString() ?? parsed.data.join_at,
        share_transcript: parsed.data.share_transcript,
        ...(session.error ? { error: session.error } : {}),
      });
    } catch (error) {
      return call.finish(formatMeetingError(error));
    }
  },

  async [LEAVE_MEETING](ctx, call) {
    const meetings = ctx.deps.meetings;
    if (!meetings?.enabled(ctx.run.spaceId)) {
      return call.finish({ error: "Meetings are not available in this Space." });
    }
    const parsed = leaveMeetingArgs.safeParse(call.args);
    if (!parsed.success) {
      return call.finish({ error: parsed.error.issues[0]!.message });
    }
    try {
      const row = await ctx.deps.prisma.meetingSession.findFirst({
        where: {
          id: parsed.data.meeting_id,
          spaceId: ctx.run.spaceId,
          userId: ctx.run.userId,
          botId: ctx.bot.id,
        },
        select: { id: true, status: true, closedAt: true },
      });
      if (!row) {
        return call.finish({ error: "Meeting not found." });
      }
      const wasScheduled = row.status === "scheduled";
      if (row.closedAt || hasLeftMeeting(row.status)) {
        return call.finish({
          meeting_id: row.id,
          status: MeetingStatusSchema.parse(row.status),
          already_ended: true,
        });
      }
      await meetings.leave(actorFor(ctx), row.id);
      const updated = await ctx.deps.prisma.meetingSession.findUnique({
        where: { id: row.id },
        select: { status: true },
      });
      return call.finish({
        meeting_id: row.id,
        status: MeetingStatusSchema.parse(updated?.status ?? "leaving"),
        ...(wasScheduled ? { cancelled: true } : {}),
      });
    } catch (error) {
      return call.finish(formatMeetingError(error));
    }
  },

  async [LIST_MEETINGS](ctx, call) {
    const meetings = ctx.deps.meetings;
    if (!meetings?.enabled(ctx.run.spaceId)) {
      return call.finish({ error: "Meetings are not available in this Space." });
    }
    const parsed = listMeetingsArgs.safeParse(call.args);
    if (!parsed.success) {
      return call.finish({ error: parsed.error.issues[0]!.message });
    }
    try {
      const rows = await ctx.deps.prisma.meetingSession.findMany({
        where: {
          spaceId: ctx.run.spaceId,
          userId: ctx.run.userId,
          botId: ctx.bot.id,
        },
        orderBy: { createdAt: "desc" },
        take: parsed.data.limit,
      });
      return call.finish({
        enabled: true,
        meetings: rows.map((row) => ({
          meeting_id: row.id,
          platform: MeetingPlatformSchema.parse(row.platform),
          status: MeetingStatusSchema.parse(row.status),
          scheduled_for: row.scheduledFor?.toISOString() ?? null,
          created_at: row.createdAt.toISOString(),
          ended_at: row.closedAt?.toISOString() ?? null,
          transcript_available: row.status === "ready",
          share_transcript: row.shareTranscript,
          ...(row.error ? { error: row.error } : {}),
        })),
      });
    } catch (error) {
      return call.finish(formatMeetingError(error));
    }
  },
};
