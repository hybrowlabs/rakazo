import { createHmac } from "node:crypto";
import type { MeetingService } from "@rakazo/adapters";
import { configuredMeetingProviders } from "@rakazo/adapters";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { mountMeetingWebhook } from "./meeting-routes.js";

const ATTENDEE_BOT_ID = "bot_01JATTENDEE000000000000001";
const WEBHOOK_SECRET = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`)
    .join(",")}}`;
}

function signedAttendeePayload(payload: Record<string, unknown>) {
  const raw = JSON.stringify(payload);
  const sig = createHmac("sha256", Buffer.from(WEBHOOK_SECRET, "base64"))
    .update(canonicalJson(payload), "utf8")
    .digest("base64");
  return { raw, headers: { "x-webhook-signature": sig } };
}

describe("meeting webhook route with Attendee provider", () => {
  async function setup() {
    const { meeting } = await configuredMeetingProviders({
      MEETING_PROVIDER: "attendee",
      MEETING_ATTENDEE_URL: "https://attendee.example.test",
      MEETING_API_KEY: "fake-attendee-key",
      MEETING_WEBHOOK_SECRET: WEBHOOK_SECRET,
    });
    if (!meeting) throw new Error("Expected Attendee meeting provider");
    const accept = vi.fn(async () => {});
    const service = {
      parseWebhook: (body: string, headers: Headers) => meeting.verifyWebhook(body, headers),
      accept,
    } as unknown as MeetingService;
    const app = new Hono();
    mountMeetingWebhook(app, service);
    return { app, accept };
  }

  it("accepts signed Attendee state-change webhooks and rejects unsigned or tampered payloads", async () => {
    const { app, accept } = await setup();
    const delivery = signedAttendeePayload({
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
      headers: { "content-type": "application/json", ...delivery.headers },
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
      headers: { "content-type": "application/json", ...delivery.headers },
      body: delivery.raw.replace("session-1", "session-2"),
    });
    expect(tampered.status).toBe(401);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it("returns 204 without calling accept for ignored triggers and 413 for oversized payloads", async () => {
    const { app, accept } = await setup();
    const ignored = signedAttendeePayload({
      idempotency_key: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: "session-1" },
      trigger: "bot_logs.update",
      data: { level: "info", message: "ok" },
    });
    const ignoredResp = await app.request("/api/meetings/events", {
      method: "POST",
      headers: { "content-type": "application/json", ...ignored.headers },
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
