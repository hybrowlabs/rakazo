import { randomUUID } from "node:crypto";
import { createAdapterContext } from "@rakazo/adapter-kit";
import { createDb, createThreadEvents, runAsSystem, runAsTenant } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { listChatTranscripts, readChatMeeting } from "../../../meetings/meeting-chat.js";
import { MeetingService } from "../../../meetings/meeting-service.js";
import { GraphileJobPublisher } from "../../../runs/wakeups/wakeup.js";
import { createArtifactStore } from "../../../storage/artifact-store-factory.js";
import { AttendeeMeetingProvider } from "./attendee-meeting.js";
import {
  ATTENDEE_BOT_ID,
  AttendeeMeetingEmulator,
  attendeeWebhookSecret,
  signedAttendeeEvent,
} from "./attendee-meeting-emulator.test-support.js";

const databaseUrl = process.env.VERIFY_DATABASE === "1" ? process.env.DATABASE_URL : undefined;

describe.skipIf(!databaseUrl)("Attendee MeetingService PostgreSQL lifecycle", () => {
  it("handles signed webhooks, duplicate events, artifact import, deletion, failed joins, and cross-space isolation", async () => {
    const { prisma, pool } = createDb(databaseUrl!);
    const jobs = new GraphileJobPublisher(pool);
    const emulator = new AttendeeMeetingEmulator();
    const provider = new AttendeeMeetingProvider({
      baseUrl: "https://attendee.example.test",
      apiKey: "fake-attendee-key",
      webhookSecret: attendeeWebhookSecret,
      fetch: emulator.fetch,
    });
    const events = createThreadEvents(prisma);
    const publish = vi.spyOn(events, "publishSpaceChange");

    const organizationId = randomUUID();
    const userId = randomUUID();
    const spaceA = randomUUID();
    const spaceB = randomUUID();
    const botA = randomUUID();
    const botB = randomUUID();
    const outsiderUserId = randomUUID();

    const actorA = {
      userId,
      spaceId: spaceA,
      email: "owner-a@attendee.example.test",
      isDeploymentOwner: false,
    };
    const actorB = {
      userId: outsiderUserId,
      spaceId: spaceB,
      email: "owner-b@attendee.example.test",
      isDeploymentOwner: false,
    };

    const service = new MeetingService({
      prisma,
      jobs,
      provider,
      events,
      spaceIds: new Set([spaceA]),
    });
    const artifactStore = createArtifactStore(".", prisma, {});

    try {
      await runAsSystem("seed attendee meeting fixtures", async () => {
        const now = new Date();
        await prisma.user.createMany({
          data: [
            { id: userId, email: actorA.email, name: "Owner A" },
            { id: outsiderUserId, email: actorB.email, name: "Owner B" },
          ],
        });
        await prisma.organization.create({
          data: {
            id: organizationId,
            name: "Attendee Test Org",
            slug: organizationId,
            createdAt: now,
          },
        });
        await prisma.space.createMany({
          data: [
            { id: spaceA, organizationId, name: "Space A" },
            { id: spaceB, organizationId, name: "Space B" },
          ],
        });
        await prisma.member.createMany({
          data: [
            { id: randomUUID(), organizationId, userId, role: "owner", createdAt: now },
            {
              id: randomUUID(),
              organizationId,
              userId: outsiderUserId,
              role: "member",
              createdAt: now,
            },
          ],
        });
        await prisma.spaceMember.createMany({
          data: [
            {
              id: randomUUID(),
              organizationId,
              userId,
              spaceId: spaceA,
              role: "owner",
              createdAt: now,
            },
            {
              id: randomUUID(),
              organizationId,
              userId: outsiderUserId,
              spaceId: spaceB,
              role: "owner",
              createdAt: now,
            },
          ],
        });
        await prisma.bot.createMany({
          data: [
            { id: botA, userId, spaceId: spaceA, color: "ink", name: "Atlas" },
            { id: botB, userId: outsiderUserId, spaceId: spaceB, color: "ink", name: "OtherBot" },
          ],
        });
      });

      // 1. Space allowlist enforcement (Space B is not in spaceIds).
      await runAsTenant(actorB, async () => {
        await expect(
          service.join(actorB, botB, "https://meet.google.com/abc-defg-hij", true),
        ).rejects.toMatchObject({ kind: "FORBIDDEN" });
      });

      // 2. Join -> signed webhooks -> duplicate post_processing_completed -> single Artifact + delete_data.
      const sessionId = await runAsTenant(actorA, async () => {
        await service.join(actorA, botA, "https://meet.google.com/abc-defg-hij", true);
        const { meetings } = await service.list(actorA, botA);
        expect(meetings).toHaveLength(1);
        return meetings[0]!.id;
      });

      const joinedWebhook = signedAttendeeEvent({
        idempotency_key: "11111111-1111-4111-8111-111111111111",
        bot_id: ATTENDEE_BOT_ID,
        bot_metadata: { meetingSessionId: sessionId },
        trigger: "bot.state_change",
        data: {
          new_state: "joined_recording",
          old_state: "joining",
          created_at: "2026-11-19T18:01:00.000Z",
          event_type: "recording_permission_granted",
          event_sub_type: null,
        },
      });
      const parsedJoined = service.parseWebhook(joinedWebhook.raw, joinedWebhook.headers);
      expect(parsedJoined).not.toBe("invalid");
      if (parsedJoined !== "invalid" && parsedJoined !== "ignored") {
        await service.accept(parsedJoined);
      }

      emulator.botState = "ended";
      emulator.recordingState = "complete";
      emulator.transcriptionState = "complete";
      const doneWebhook = signedAttendeeEvent({
        idempotency_key: "22222222-2222-4222-8222-222222222222",
        bot_id: ATTENDEE_BOT_ID,
        bot_metadata: { meetingSessionId: sessionId },
        trigger: "bot.state_change",
        data: {
          new_state: "ended",
          old_state: "post_processing",
          created_at: "2026-11-19T18:20:00.000Z",
          event_type: "post_processing_completed",
          event_sub_type: null,
        },
      });
      const parsedDone = service.parseWebhook(doneWebhook.raw, doneWebhook.headers);
      expect(parsedDone).not.toBe("invalid");
      if (parsedDone !== "invalid" && parsedDone !== "ignored") {
        await service.accept(parsedDone);
        // Wait for async import initiated by accept().
        await service.work({ sessionId, action: "transcript" });
        // Deliver exact duplicate event — must stay idempotent with a single artifact.
        await service.accept(parsedDone);
      }

      await runAsTenant(actorA, async () => {
        const result = await service.transcript(actorA, sessionId);
        expect(result.artifactAvailable).toBe(true);
        expect(result.turns).toEqual([
          { speaker: "Sam Chen", startMs: 1100, text: "Yes." },
          { speaker: "Alex Rivera", startMs: 2600, text: "Friday." },
        ]);
        expect(result.attendees?.map(({ name }) => name)).toEqual([
          "Alex Rivera",
          "Sam Chen",
          "Jordan Lee",
        ]);
        const artifacts = await prisma.artifact.findMany({
          where: { meetingSessionId: sessionId },
        });
        expect(artifacts).toHaveLength(1);
        expect(artifacts[0]!.spaceId).toBe(spaceA);
        const bytes = await artifactStore.get(
          artifacts[0]!.storageKey,
          createAdapterContext(actorA, botA, "read-attendee-artifact"),
        );
        expect(Buffer.from(bytes).toString("utf8")).toContain("Sam Chen: Yes.");
      });

      expect(
        emulator.requests.filter((r) => r.method === "POST" && r.path.endsWith("/delete_data")),
      ).toHaveLength(1);
      expect(publish).toHaveBeenCalledWith(spaceA, "artifacts");

      // 3. Cross-space isolation: Space B cannot list, read, or delete Space A's meeting or artifact.
      await runAsTenant(actorB, async () => {
        await expect(listChatTranscripts(prisma, { ...actorB, botId: botA })).resolves.toEqual({
          meetings: [],
          next_before: null,
        });
        await expect(
          readChatMeeting(prisma, { ...actorB, botId: botA }, sessionId, 0),
        ).resolves.toBeNull();
        await expect(service.transcript(actorB, sessionId)).rejects.toMatchObject({
          kind: "NOT_FOUND",
        });
        await expect(service.deleteTranscript(actorB, sessionId)).rejects.toMatchObject({
          kind: "NOT_FOUND",
        });
      });

      // 4. Transcript deletion removes Space A's artifact and clears transcript/attendees.
      await runAsTenant(actorA, async () => {
        await service.deleteTranscript(actorA, sessionId);
        await expect(
          prisma.artifact.findUnique({ where: { meetingSessionId: sessionId } }),
        ).resolves.toBeNull();
        await expect(service.transcript(actorA, sessionId)).rejects.toMatchObject({
          kind: "NOT_FOUND",
        });
      });

      // 5. Failed join (waiting room timeout) cleans up activeKey so a fresh join is allowed.
      emulator.botState = "joining";
      emulator.recordingState = "not_started";
      emulator.transcriptionState = "not_started";
      const failedSessionId = await runAsTenant(actorA, async () => {
        await service.join(actorA, botA, "https://meet.google.com/xyz-uvwx-yzq", true);
        const { meetings } = await service.list(actorA, botA);
        return meetings[0]!.id;
      });
      const deniedWebhook = signedAttendeeEvent({
        idempotency_key: "33333333-3333-4333-8333-333333333333",
        bot_id: ATTENDEE_BOT_ID,
        bot_metadata: { meetingSessionId: failedSessionId },
        trigger: "bot.state_change",
        data: {
          new_state: "ended",
          old_state: "waiting_room",
          created_at: "2026-11-19T18:25:00.000Z",
          event_type: "could_not_join_meeting",
          event_sub_type: "waiting_room_timeout_exceeded",
        },
      });
      const parsedDenied = service.parseWebhook(deniedWebhook.raw, deniedWebhook.headers);
      if (parsedDenied !== "invalid" && parsedDenied !== "ignored") {
        await service.accept(parsedDenied);
      }
      await runAsTenant(actorA, async () => {
        const failed = await prisma.meetingSession.findUniqueOrThrow({
          where: { id: failedSessionId },
        });
        expect(failed.status).toBe("failed");
        expect(failed.error).toContain("admitted");
        expect(failed.activeKey).toBeNull();
        expect(failed.closedAt).not.toBeNull();
      });
    } finally {
      await jobs.close();
      await pool.end();
    }
  });
});
