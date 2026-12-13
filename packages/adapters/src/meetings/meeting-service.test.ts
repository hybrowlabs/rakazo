import type { BackgroundJob, JobPublisher, MeetingProvider } from "@rakazo/adapter-kit";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";

vi.mock("@rakazo/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rakazo/db")>();
  return {
    ...actual,
    withLease: async (
      _prisma: unknown,
      _key: string,
      options: { signal?: AbortSignal },
      fn: (ctx: { signal: AbortSignal }) => Promise<unknown>,
    ) => fn({ signal: options.signal ?? new AbortController().signal }),
  };
});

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
      spaceIds: new Set(["*"]),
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
});
