import { ClientError, toolRequiresApproval, toolResultTaintsRun } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { selectBuiltinToolsForRun } from "../runs/tools/run-tool-selection.js";
import { findTools, partitionTools } from "../tools/builtin-tool-bridge.js";
import type { MeetingService } from "./meeting-service.js";
import {
  meetingBotToolAccess,
  meetingBotToolHandlers,
  prepareMeetingTool,
} from "./meeting-tools.js";
import {
  JOIN_MEETING,
  LEAVE_MEETING,
  LIST_MEETINGS,
  MEETING_BOT_TOOL_NAMES,
  SCHEDULE_MEETING_BOT,
} from "./meeting-tools.tool-definition.js";

function makeCtx(meetings?: Partial<MeetingService>, prisma?: Record<string, unknown>): RunContext {
  return {
    run: { id: "run-1", spaceId: "space-1", userId: "user-1", trigger: "user" },
    bot: { id: "bot-1", name: "Rez", userId: "user-1" },
    deps: {
      meetings: meetings as MeetingService | undefined,
      prisma,
    },
  } as unknown as RunContext;
}

function makeCall(name: string, args: Record<string, unknown>): ToolCall {
  return {
    name,
    args,
    finish: vi.fn(async (result: unknown) => result),
  } as unknown as ToolCall;
}

describe("meeting bot tool selection and bridge", () => {
  const baseOptions = {
    graphicalToolsAllowed: false,
    groupId: null,
    trigger: "user",
    semanticMemoryEnabled: false,
    messagingChannelRun: false,
  };

  it("offers all four meeting bot tools only when meetingsEnabled is true in owner chat", () => {
    const enabled = selectBuiltinToolsForRun({ ...baseOptions, meetingsEnabled: true });
    const names = enabled.map((tool) => tool.name);
    for (const toolName of MEETING_BOT_TOOL_NAMES) {
      expect(names).toContain(toolName);
    }

    const disabled = selectBuiltinToolsForRun({ ...baseOptions, meetingsEnabled: false });
    for (const toolName of MEETING_BOT_TOOL_NAMES) {
      expect(disabled.map((tool) => tool.name)).not.toContain(toolName);
    }

    const groupRun = selectBuiltinToolsForRun({
      ...baseOptions,
      groupId: "group-1",
      meetingsEnabled: true,
    });
    for (const toolName of MEETING_BOT_TOOL_NAMES) {
      expect(groupRun.map((tool) => tool.name)).not.toContain(toolName);
    }

    const channelRun = selectBuiltinToolsForRun({
      ...baseOptions,
      messagingChannelRun: true,
      meetingsEnabled: true,
    });
    for (const toolName of MEETING_BOT_TOOL_NAMES) {
      expect(channelRun.map((tool) => tool.name)).not.toContain(toolName);
    }
  });

  it("groups all four deferred meeting tools under the meetings area in find_tool", async () => {
    const offered = selectBuiltinToolsForRun({ ...baseOptions, meetingsEnabled: true });
    const { listed, deferred } = partitionTools(offered);
    const findTool = listed.find((tool) => tool.name === "find_tool");
    expect(findTool?.description).toContain("meetings:");
    expect(findTool?.description).toContain(SCHEDULE_MEETING_BOT);
    expect(findTool?.description).toContain(JOIN_MEETING);
    expect(findTool?.description).toContain(LEAVE_MEETING);
    expect(findTool?.description).toContain(LIST_MEETINGS);

    const search = await findTools({ deferred }, { names: [SCHEDULE_MEETING_BOT, JOIN_MEETING] });
    expect(search.hits.map((hit) => hit.name).sort()).toEqual([JOIN_MEETING, SCHEDULE_MEETING_BOT]);
  });

  it("requires approval for write meeting tools and leaves list_meetings read-only and untainting", () => {
    expect(toolRequiresApproval(JOIN_MEETING, false)).toBe(true);
    expect(toolRequiresApproval(SCHEDULE_MEETING_BOT, false)).toBe(true);
    expect(toolRequiresApproval(LEAVE_MEETING, false)).toBe(true);
    expect(toolRequiresApproval(LIST_MEETINGS, false)).toBe(false);

    expect(toolResultTaintsRun(JOIN_MEETING)).toBe(false);
    expect(toolResultTaintsRun(SCHEDULE_MEETING_BOT)).toBe(false);
    expect(toolResultTaintsRun(LEAVE_MEETING)).toBe(false);
    expect(toolResultTaintsRun(LIST_MEETINGS)).toBe(false);
  });

  it("gates meetingBotToolAccess strictly to the bot owner's direct app chat", () => {
    const enabledMeetings = { enabled: vi.fn(() => true) } as unknown as MeetingService;
    const baseParts = {
      records: {
        bot: { userId: "user-1" },
        conversationThread: { groupId: null, externalConversationId: null },
        nonOwnerChatRun: false,
        privateMemberUserId: null,
      },
      capabilities: { ownerStartedRun: true },
    };
    expect(
      meetingBotToolAccess(
        { meetings: enabledMeetings },
        { userId: "user-1", spaceId: "space-1", trigger: "user" },
        baseParts,
      ),
    ).toBe(true);
    expect(
      meetingBotToolAccess(
        { meetings: enabledMeetings },
        { userId: "user-2", spaceId: "space-1", trigger: "user" },
        baseParts,
      ),
    ).toBe(false);
    expect(
      meetingBotToolAccess(
        { meetings: enabledMeetings },
        { userId: "user-1", spaceId: "space-1", trigger: "routine" },
        { ...baseParts, capabilities: { ownerStartedRun: false } },
      ),
    ).toBe(false);
    expect(
      meetingBotToolAccess(
        { meetings: enabledMeetings },
        { userId: "user-1", spaceId: "space-1", trigger: "user" },
        {
          ...baseParts,
          records: {
            ...baseParts.records,
            conversationThread: { groupId: "group-1", externalConversationId: null },
          },
        },
      ),
    ).toBe(false);
  });
});

describe("prepareMeetingTool and meetingBotToolHandlers", () => {
  it("canonicalizes join_meeting and schedule_meeting_bot requests and rejects invalid inputs", async () => {
    const ctx = makeCtx({ enabled: () => true });
    const joinPrepared = await prepareMeetingTool(ctx, JOIN_MEETING, {
      meeting_url: "https://meet.google.com/abc-defg-hij?authuser=0",
    });
    expect("summary" in joinPrepared).toBe(true);
    if ("summary" in joinPrepared) {
      expect(joinPrepared.args).toEqual({
        meeting_url: "https://meet.google.com/abc-defg-hij",
        share_transcript: true,
      });
      expect(joinPrepared.summary.title).toContain("Google Meet");
    }

    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const schedPrepared = await prepareMeetingTool(ctx, SCHEDULE_MEETING_BOT, {
      meeting_url: "https://meet.google.com/abc-defg-hij",
      join_at: futureIso,
      share_transcript: false,
    });
    expect("summary" in schedPrepared).toBe(true);
    if ("summary" in schedPrepared) {
      expect(schedPrepared.args).toEqual({
        meeting_url: "https://meet.google.com/abc-defg-hij",
        join_at: futureIso,
        share_transcript: false,
      });
      expect(schedPrepared.summary.lines).toContain(`Join at: ${futureIso}`);
    }

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const pastRejected = await prepareMeetingTool(ctx, SCHEDULE_MEETING_BOT, {
      meeting_url: "https://meet.google.com/abc-defg-hij",
      join_at: pastIso,
    });
    expect("error" in pastRejected).toBe(true);

    const badUrl = await prepareMeetingTool(ctx, JOIN_MEETING, {
      meeting_url: "https://example.com/not-a-meeting",
    });
    expect("error" in badUrl).toBe(true);
  });

  it("executes join_meeting, schedule_meeting_bot, leave_meeting, and list_meetings through MeetingService", async () => {
    const scheduledFor = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const createdAt = new Date();
    const startSession = vi.fn(async (_actor, _botId, _url, opts) => ({
      id: opts?.scheduledFor ? "sess-sched" : "sess-now",
      platform: "google_meet" as const,
      status: opts?.scheduledFor ? ("scheduled" as const) : ("joining" as const),
      scheduledFor: opts?.scheduledFor ?? null,
    }));
    const leave = vi.fn(async () => {});
    const findMany = vi.fn(async () => [
      {
        id: "sess-sched",
        platform: "google_meet",
        status: "scheduled",
        scheduledFor,
        createdAt,
        closedAt: null,
        shareTranscript: true,
        error: null,
      },
    ]);
    const prisma = {
      meetingSession: {
        findMany,
        findFirst: vi.fn(async () => ({
          id: "sess-sched",
          status: "scheduled",
          closedAt: null,
        })),
        findUnique: vi.fn(async () => ({ status: "ended" })),
      },
    };

    const ctx = makeCtx(
      {
        enabled: () => true,
        startSession,
        leave,
      },
      prisma,
    );

    const joinResult = await meetingBotToolHandlers[JOIN_MEETING]!(
      ctx,
      makeCall(JOIN_MEETING, { meeting_url: "https://meet.google.com/abc-defg-hij" }),
    );
    expect(joinResult).toEqual({
      meeting_id: "sess-now",
      platform: "google_meet",
      status: "joining",
      share_transcript: true,
    });

    const schedResult = await meetingBotToolHandlers[SCHEDULE_MEETING_BOT]!(
      ctx,
      makeCall(SCHEDULE_MEETING_BOT, {
        meeting_url: "https://meet.google.com/abc-defg-hij",
        join_at: scheduledFor.toISOString(),
      }),
    );
    expect(schedResult).toEqual({
      meeting_id: "sess-sched",
      platform: "google_meet",
      status: "scheduled",
      scheduled_for: scheduledFor.toISOString(),
      share_transcript: true,
    });

    const listResult = await meetingBotToolHandlers[LIST_MEETINGS]!(
      ctx,
      makeCall(LIST_MEETINGS, { limit: 10 }),
    );
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { spaceId: "space-1", userId: "user-1", botId: "bot-1" },
        take: 10,
      }),
    );
    expect(listResult).toMatchObject({ enabled: true });

    const leaveResult = await meetingBotToolHandlers[LEAVE_MEETING]!(
      ctx,
      makeCall(LEAVE_MEETING, { meeting_id: "sess-sched" }),
    );
    expect(leave).toHaveBeenCalledWith({ userId: "user-1", spaceId: "space-1" }, "sess-sched");
    expect(leaveResult).toEqual({
      meeting_id: "sess-sched",
      status: "ended",
      cancelled: true,
    });
  });

  it("surfaces ClientError messages cleanly instead of throwing", async () => {
    const ctx = makeCtx({
      enabled: () => true,
      startSession: vi.fn(async () => {
        throw new ClientError("CONFLICT", "This bot has already been sent to that meeting.");
      }),
    });
    const result = await meetingBotToolHandlers[JOIN_MEETING]!(
      ctx,
      makeCall(JOIN_MEETING, { meeting_url: "https://meet.google.com/abc-defg-hij" }),
    );
    expect(result).toEqual({ error: "This bot has already been sent to that meeting." });
  });
});
