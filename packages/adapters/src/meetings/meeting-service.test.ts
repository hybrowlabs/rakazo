import type { BackgroundJob, JobPublisher, MeetingProvider } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { MeetingService } from "./meeting-service.js";

describe("MeetingService terminal transcript failure handling", () => {
  it("closes the session, clears activeKey, runs cleanup, and skips leave when transcript failure arrives directly from joined", async () => {
    const leave = vi.fn(async () => undefined);
    const deleteRecording = vi.fn(async () => undefined);
    const provider: MeetingProvider = {
      describe: () => ({
        id: "attendee",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { platforms: ["google_meet"], attendees: true },
      }),
      join: vi.fn(),
      find: vi.fn(),
      get: vi.fn(),
      leave,
      requestTranscript: vi.fn(),
      transcriptReady: vi.fn(),
      downloadTranscript: vi.fn(),
      deleteRecording,
      verifyWebhook: vi.fn(),
    };

    const row: Record<string, unknown> = {
      id: "session-tx-fail",
      spaceId: "space-1",
      botId: "bot-1",
      userId: "user-1",
      provider: "attendee",
      platform: "google_meet",
      status: "joined",
      meetingUrl: null,
      activeKey: "active-key-1",
      externalId: "bot_01TXFAIL",
      recordingId: null,
      transcriptId: null,
      transcript: null,
      error: null,
      requestedAt: new Date("2026-11-19T18:00:00.000Z"),
      receivedAt: new Date("2026-11-19T18:01:00.000Z"),
      closedAt: null,
      expiresAt: new Date("2026-11-19T20:00:00.000Z"),
      createdAt: new Date("2026-11-19T18:00:00.000Z"),
      scheduledFor: null,
      shareTranscript: true,
      attendees: null,
    };

    const enqueued: BackgroundJob[] = [];
    const jobs: JobPublisher = {
      enqueue: vi.fn(async () => {}),
      enqueueIn: vi.fn(async (_tx, job) => {
        enqueued.push(job);
      }),
      enqueueManyIn: vi.fn(async (_tx, list) => {
        enqueued.push(...list);
      }),
      cancel: vi.fn(async () => {}),
      cancelIn: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    const tx = {
      $queryRaw: vi.fn(async () => [{ id: row.id }]),
      meetingSession: {
        findUnique: vi.fn(async () => ({ ...row })),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(row, data);
          return { ...row };
        }),
      },
    };

    const prisma = {
      $queryRaw: vi.fn(async () => [{ fence: 1n }]),
      meetingSession: {
        findUnique: vi.fn(async () => ({ ...row })),
        findFirst: vi.fn(async ({ where }: { where?: { id?: string } }) =>
          where?.id === row.id ? { ...row } : null,
        ),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(row, data);
          return { count: 1 };
        }),
      },
      spaceMember: {
        findFirst: vi.fn(async () => ({ id: "member-1" })),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    const events: ThreadEvents = {
      publishSpaceChange: vi.fn(async () => {}),
    } as unknown as ThreadEvents;

    const service = new MeetingService({
      prisma,
      jobs,
      events,
      spaceIds: new Set(["space-1"]),
      provider,
    });

    const occurredAt = new Date("2026-11-19T18:30:00.000Z");
    await service.accept({
      externalId: "bot_01TXFAIL",
      sessionId: "session-tx-fail",
      occurredAt,
      status: "failed",
      error: "transcript",
      recordingId: "bot_01TXFAIL",
    });

    await vi.waitFor(() => {
      expect(deleteRecording).toHaveBeenCalledWith("bot_01TXFAIL", expect.any(AbortSignal));
    });

    expect(row.status).toBe("failed");
    expect(row.closedAt).toEqual(occurredAt);
    expect(row.activeKey).toBeNull();
    expect(row.recordingId).toBeNull();
    expect(enqueued.map((j) => (j.name === "meeting.work" ? j.payload.action : j.name))).toEqual([
      "cleanup",
    ]);
    expect(leave).not.toHaveBeenCalled();
  });

  it("schedules a future meeting bot with joinAt, expiresAt after joinAt, and deferred reconcile", async () => {
    const scheduledFor = new Date(Date.now() + 3 * 60 * 60 * 1000);
    const join = vi.fn(async (req) => ({
      externalId: "bot_01SCHED",
      sessionId: req.sessionId,
      occurredAt: new Date(),
      status: "scheduled" as const,
    }));
    const provider: MeetingProvider = {
      describe: () => ({
        id: "attendee",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { platforms: ["google_meet"], attendees: true },
      }),
      join,
      find: vi.fn(),
      get: vi.fn(),
      leave: vi.fn(),
      requestTranscript: vi.fn(),
      transcriptReady: vi.fn(),
      downloadTranscript: vi.fn(),
      deleteRecording: vi.fn(),
      verifyWebhook: vi.fn(),
    };

    let stored: Record<string, unknown> | null = null;
    const enqueued: BackgroundJob[] = [];
    const jobs: JobPublisher = {
      enqueue: vi.fn(async (job) => {
        enqueued.push(job);
      }),
      enqueueIn: vi.fn(async (_tx, job) => {
        enqueued.push(job);
      }),
      enqueueManyIn: vi.fn(async (_tx, list) => {
        enqueued.push(...list);
      }),
      cancel: vi.fn(async () => {}),
      cancelIn: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };

    const tx = {
      $queryRaw: vi.fn(async () => (stored ? [{ id: stored.id }] : [])),
      meetingSession: {
        count: vi.fn(async () => 0),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          stored = {
            ...data,
            externalId: null,
            recordingId: null,
            transcriptId: null,
            transcript: null,
            attendees: null,
            error: null,
            requestedAt: null,
            receivedAt: null,
            closedAt: null,
            createdAt: new Date(),
          };
          return { ...stored };
        }),
        findUnique: vi.fn(async () => (stored ? { ...stored } : null)),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(stored!, data);
          return { ...stored! };
        }),
      },
      meetingAllowanceUse: {
        count: vi.fn(async () => 0),
      },
    };

    const prisma = {
      $queryRaw: vi.fn(async () => [{ fence: 1n }]),
      bot: {
        findFirst: vi.fn(async () => ({ id: "bot-1", name: "Rez" })),
      },
      meetingSession: {
        findFirst: vi.fn(async () => (stored ? { ...stored } : null)),
        findUnique: vi.fn(async () => (stored ? { ...stored } : null)),
        count: vi.fn(async () => (stored ? 1 : 0)),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(stored!, data);
          return { count: 1 };
        }),
      },
      spaceMember: {
        findFirst: vi.fn(async () => ({ id: "member-1" })),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    const events: ThreadEvents = {
      publishSpaceChange: vi.fn(async () => {}),
    } as unknown as ThreadEvents;

    const service = new MeetingService({
      prisma,
      jobs,
      events,
      spaceIds: new Set(["space-1"]),
      provider,
    });

    const result = await service.startSession(
      { spaceId: "space-1", userId: "user-1" },
      "bot-1",
      "https://meet.google.com/abc-defg-hij",
      { shareTranscript: true, scheduledFor },
    );

    expect(result.status).toBe("scheduled");
    expect(result.scheduledFor?.getTime()).toBe(scheduledFor.getTime());
    expect(join).toHaveBeenCalledWith(
      expect.objectContaining({
        meetingUrl: "https://meet.google.com/abc-defg-hij",
        joinAt: scheduledFor,
      }),
      expect.any(AbortSignal),
    );
    const reconcileJob = enqueued.find(
      (job) => job.name === "meeting.work" && job.payload.action === "reconcile",
    );
    expect(reconcileJob?.availableAt?.getTime()).toBeGreaterThanOrEqual(
      scheduledFor.getTime() + 4 * 60_000,
    );
  });

  it("uses configured botName override instead of '<bot> · Rakazo' when joining a call", async () => {
    const join = vi.fn(async (req) => ({
      externalId: "attendee-bot-override",
      sessionId: req.sessionId,
      occurredAt: new Date(),
      status: "joining" as const,
    }));
    const provider: MeetingProvider = {
      describe: () => ({
        id: "attendee",
        contractVersion: "1",
        adapterVersion: "1",
        capabilities: { platforms: ["google_meet"], attendees: true },
      }),
      join,
      find: vi.fn(),
      get: vi.fn(),
      leave: vi.fn(),
      requestTranscript: vi.fn(),
      transcriptReady: vi.fn(),
      downloadTranscript: vi.fn(),
      deleteRecording: vi.fn(),
      verifyWebhook: vi.fn(),
    };

    let stored: Record<string, unknown> | null = null;
    const jobs: JobPublisher = {
      enqueue: vi.fn(async () => {}),
      enqueueIn: vi.fn(async () => {}),
      enqueueManyIn: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      cancelIn: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    };
    const tx = {
      $queryRaw: vi.fn(async () => (stored ? [{ id: stored.id }] : [])),
      meetingSession: {
        count: vi.fn(async () => 0),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          stored = {
            ...data,
            externalId: null,
            recordingId: null,
            transcriptId: null,
            transcript: null,
            attendees: null,
            error: null,
            requestedAt: null,
            receivedAt: null,
            closedAt: null,
            createdAt: new Date(),
          };
          return { ...stored };
        }),
        findUnique: vi.fn(async () => (stored ? { ...stored } : null)),
        update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(stored!, data);
          return { ...stored! };
        }),
      },
      meetingAllowanceUse: {
        count: vi.fn(async () => 0),
      },
    };
    const prisma = {
      $queryRaw: vi.fn(async () => [{ fence: 1n }]),
      bot: {
        findFirst: vi.fn(async () => ({ id: "bot-1", name: "Rez" })),
      },
      meetingSession: {
        findFirst: vi.fn(async () => (stored ? { ...stored } : null)),
        findUnique: vi.fn(async () => (stored ? { ...stored } : null)),
        count: vi.fn(async () => (stored ? 1 : 0)),
        updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(stored!, data);
          return { count: 1 };
        }),
      },
      spaceMember: {
        findFirst: vi.fn(async () => ({ id: "member-1" })),
      },
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
    } as unknown as PrismaClient;

    const events: ThreadEvents = {
      publishSpaceChange: vi.fn(async () => {}),
    } as unknown as ThreadEvents;

    const service = new MeetingService({
      prisma,
      jobs,
      events,
      spaceIds: new Set(["space-1"]),
      provider,
      botName: "Hybrowlabs meetings",
    });

    await service.startSession(
      { spaceId: "space-1", userId: "user-1" },
      "bot-1",
      "https://meet.google.com/abc-defg-hij",
      { shareTranscript: false },
    );

    expect(join).toHaveBeenCalledWith(
      expect.objectContaining({
        botName: "Hybrowlabs meetings",
      }),
      expect.any(AbortSignal),
    );
  });
});
