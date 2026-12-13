import type { ConnectorTool } from "@rakazo/adapter-kit";
import { z } from "zod";

export const JOIN_MEETING = "join_meeting";
export const SCHEDULE_MEETING_BOT = "schedule_meeting_bot";
export const LEAVE_MEETING = "leave_meeting";
export const LIST_MEETINGS = "list_meetings";

export const MEETING_BOT_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  JOIN_MEETING,
  SCHEDULE_MEETING_BOT,
  LEAVE_MEETING,
]);

export const MEETING_BOT_TOOL_NAMES: ReadonlySet<string> = new Set([
  JOIN_MEETING,
  SCHEDULE_MEETING_BOT,
  LEAVE_MEETING,
  LIST_MEETINGS,
]);

export const joinMeetingArgs = z.object({
  meeting_url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .describe("Google Meet, Zoom, or Microsoft Teams meeting URL to join now."),
  share_transcript: z
    .boolean()
    .default(true)
    .describe(
      "Share the finished transcript with this bot's chat and Artifacts so it can be read later.",
    ),
});

export const scheduleMeetingBotArgs = z.object({
  meeting_url: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .describe("Google Meet, Zoom, or Microsoft Teams meeting URL to join at join_at."),
  join_at: z.iso
    .datetime({ offset: true })
    .describe(
      "ISO-8601 timestamp with timezone offset (e.g. 2026-12-14T15:00:00+05:30 or Z), at least 1 minute and at most 30 days in the future.",
    ),
  share_transcript: z
    .boolean()
    .default(true)
    .describe(
      "Share the finished transcript with this bot's chat and Artifacts so it can be read later.",
    ),
});

export const leaveMeetingArgs = z.object({
  meeting_id: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .describe("The meeting_id returned by join_meeting, schedule_meeting_bot, or list_meetings."),
});

export const listMeetingsArgs = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of recent or scheduled meetings to return (1 to 50)."),
});

export const meetingBotTools: ConnectorTool[] = [
  {
    name: JOIN_MEETING,
    description:
      "Send this bot to join an active Google Meet, Zoom, or Microsoft Teams meeting right now to record and transcribe it. Returns meeting_id and current status. Use schedule_meeting_bot for a future meeting.",
    inputSchema: z.toJSONSchema(joinMeetingArgs, { io: "input" }),
  },
  {
    name: SCHEDULE_MEETING_BOT,
    description:
      "Schedule this bot to automatically join a future Google Meet, Zoom, or Microsoft Teams meeting at join_at to record and transcribe it. When asked to schedule a Google Meet and add this bot, create the calendar event with a Meet link first, then pass that meeting_url and the event start time as join_at here.",
    inputSchema: z.toJSONSchema(scheduleMeetingBotArgs, { io: "input" }),
  },
  {
    name: LEAVE_MEETING,
    description:
      "Remove this bot from an active meeting or cancel a scheduled meeting bot before it joins. Pass meeting_id from join_meeting, schedule_meeting_bot, or list_meetings.",
    inputSchema: z.toJSONSchema(leaveMeetingArgs, { io: "input" }),
  },
  {
    name: LIST_MEETINGS,
    description:
      "List this bot's scheduled, active, and recent meetings with their meeting_id, platform, status, scheduled_for, and transcript_available.",
    inputSchema: z.toJSONSchema(listMeetingsArgs, { io: "input" }),
    readOnly: true,
  },
];
