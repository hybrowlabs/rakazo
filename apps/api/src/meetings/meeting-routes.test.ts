import type { MeetingService } from "@rakazo/adapters";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { AttendeeMeetingProvider } from "../../../../packages/adapters/src/providers/meeting/attendee/attendee-meeting.js";
import {
  ATTENDEE_BOT_ID,
  AttendeeMeetingEmulator,
  attendeeWebhookSecret,
  signedAttendeeEvent,
} from "../../../../packages/adapters/src/providers/meeting/attendee/attendee-meeting-emulator.test-support.js";
import { mountMeetingWebhook } from "./meeting-routes.js";

describe("meeting webhook route with Attendee provider", () => {
  function setup() {
    const provider = new AttendeeMeetingProvider({
      baseUrl: "https://attendee.example.test",
      apiKey: "fake-attendee-key",
      webhookSecret: attendeeWebhookSecret,
      fetch: new AttendeeMeetingEmulator().fetch,
    });
    const accept = vi.fn(async () => {});
    const service = {
      parseWebhook: (body: string, headers: Headers) => provider.verifyWebhook(body, headers),
      accept,
    } as unknown as MeetingService;
    const app = new Hono();
    mountMeetingWebhook(app, service);
    return { app, accept };
  }

  it("accepts signed Attendee state-change webhooks and rejects unsigned or tampered payloads", async () => {
    const { app, accept } = setup();
    const delivery = signedAttendeeEvent({
      idempotency_key: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: "session-1" },
      trigger: "bot.state_change",
      data: {
        new_state: "ended",
        old_state: "post_processing",
        created_at: "2026-11-19T18:30:00.000Z",
        event_type: "post_processing_completed",
        event_sub_type: null,
      },
    });

    const ok = await app.request("/api/meetings/events", {
      method: "POST",
      headers: { "content-type": "application/json", ...Object.fromEntries(delivery.headers) },
      body: delivery.raw,
    });
    expect(ok.status).toBe(204);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledWith(
      expect.objectContaining({
        externalId: ATTENDEE_BOT_ID,
        sessionId: "session-1",
        status: "processing",
        recordingId: ATTENDEE_BOT_ID,
        transcriptId: ATTENDEE_BOT_ID,
      }),
    );

    const unsigned = await app.request("/api/meetings/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: delivery.raw,
    });
    expect(unsigned.status).toBe(401);
    expect(accept).toHaveBeenCalledTimes(1);

    const tampered = await app.request("/api/meetings/events", {
      method: "POST",
      headers: { "content-type": "application/json", ...Object.fromEntries(delivery.headers) },
      body: delivery.raw.replace("session-1", "session-2"),
    });
    expect(tampered.status).toBe(401);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it("returns 204 without calling accept for ignored triggers and 413 for oversized payloads", async () => {
    const { app, accept } = setup();
    const ignored = signedAttendeeEvent({
      idempotency_key: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: "session-1" },
      trigger: "bot_logs.update",
      data: { level: "info", message: "ok" },
    });
    const ignoredResp = await app.request("/api/meetings/events", {
      method: "POST",
      headers: { "content-type": "application/json", ...Object.fromEntries(ignored.headers) },
      body: ignored.raw,
    });
    expect(ignoredResp.status).toBe(204);
    expect(accept).not.toHaveBeenCalled();

    const huge = await app.request("/api/meetings/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(130 * 1024),
    });
    expect(huge.status).toBe(413);
  });
});
