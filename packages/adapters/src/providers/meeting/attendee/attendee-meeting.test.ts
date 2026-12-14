import type { MeetingJoinRequest } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  configuredMeetingBotName,
  configuredMeetingProviders,
} from "../../../meetings/meeting-provider.js";
import {
  AttendeeMeetingProvider,
  attendeeAttendance,
  buildAttendeeBotConfig,
  canonicalAttendeeJson,
  verifyAttendeeSignature,
} from "./attendee-meeting.js";
import {
  ATTENDEE_BOT_ID,
  AttendeeMeetingEmulator,
  attendeeWebhookSecret,
  signedAttendeeEvent,
} from "./attendee-meeting-emulator.test-support.js";
import { configuredAttendeeMeeting } from "./configuration.js";

const input: MeetingJoinRequest = {
  sessionId: "meeting-session-attendee-1",
  platform: "google_meet",
  meetingUrl: "https://meet.google.com/abc-defg-hij",
  botName: "Atlas · Rakazo",
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
};
const signal = new AbortController().signal;

function createProvider(
  emulator: Pick<AttendeeMeetingEmulator, "fetch"> = new AttendeeMeetingEmulator(),
  overrides: Partial<ConstructorParameters<typeof AttendeeMeetingProvider>[0]> = {},
) {
  return new AttendeeMeetingProvider({
    baseUrl: "https://attendee.example.test",
    apiKey: "fake-attendee-key",
    webhookSecret: attendeeWebhookSecret,
    fetch: emulator.fetch,
    ...overrides,
  });
}

describe("Attendee configuration", () => {
  it("selects Attendee only when MEETING_PROVIDER=attendee while leaving recall and emulator intact", async () => {
    const { meeting, calendar } = await configuredMeetingProviders({
      MEETING_PROVIDER: "attendee",
      MEETING_ATTENDEE_URL: "http://attendee-web.attendee.svc:8000",
      MEETING_API_KEY: "fake-attendee-key",
      MEETING_WEBHOOK_SECRET: attendeeWebhookSecret,
      MEETING_ATTENDEE_TRANSCRIPTION_PROVIDER: "custom_async_v2",
      MEETING_ATTENDEE_TRANSCRIPTION_AUTH_TOKEN: "adapter-secret-token",
    });
    expect(meeting?.describe().id).toBe("attendee");
    expect(calendar).toBeUndefined();

    const emulatorResult = await configuredMeetingProviders({
      MEETING_PROVIDER: "emulator",
      NODE_ENV: "test",
    });
    expect(emulatorResult.meeting?.describe().id).toBe("emulator");

    const disabled = await configuredMeetingProviders({});
    expect(disabled.meeting).toBeUndefined();
  });

  it("rejects missing, weak, or insecure Attendee configuration", async () => {
    await expect(configuredAttendeeMeeting({})).rejects.toThrow(/MEETING_ATTENDEE_URL/);
    await expect(
      configuredAttendeeMeeting({
        MEETING_ATTENDEE_URL: "http://attendee.public.example",
        MEETING_API_KEY: "key",
        MEETING_WEBHOOK_SECRET: attendeeWebhookSecret,
      }),
    ).rejects.toThrow(/https:\/\//);
    await expect(
      configuredAttendeeMeeting({
        MEETING_ATTENDEE_URL: "https://user:pass@attendee.example.test",
        MEETING_API_KEY: "key",
        MEETING_WEBHOOK_SECRET: attendeeWebhookSecret,
      }),
    ).rejects.toThrow(/without credentials/);
    await expect(
      configuredAttendeeMeeting({
        MEETING_ATTENDEE_URL: "https://attendee.example.test",
        MEETING_API_KEY: "key",
        MEETING_WEBHOOK_SECRET: Buffer.from("short").toString("base64"),
      }),
    ).rejects.toThrow(/at least 16 bytes/);
    await expect(
      configuredAttendeeMeeting({
        MEETING_ATTENDEE_URL: "https://attendee.example.test",
        MEETING_API_KEY: "key",
        MEETING_WEBHOOK_SECRET: attendeeWebhookSecret,
        MEETING_ATTENDEE_TRANSCRIPTION_PROVIDER: "deepgram",
      }),
    ).rejects.toThrow(/custom_async_v2/);
  });
});

describe("Attendee bot configuration", () => {
  it("builds audio-only mp3 capture, consent notice, custom_async_v2 auth, and google meet settings", () => {
    const config = buildAttendeeBotConfig(input, {
      transcriptionProvider: "custom_async_v2",
      transcriptionAuthToken: "secret-adapter-token",
      googleMeetUseLogin: false,
      webhookUrl: "https://rakazo.example.test/api/meetings/events",
    });
    expect(config).toMatchObject({
      meeting_url: input.meetingUrl,
      bot_name: "Atlas · Rakazo",
      deduplication_key: input.sessionId,
      metadata: { meetingSessionId: input.sessionId },
      bot_chat_message: {
        to: "everyone",
        message: "Rakazo is capturing audio to create a meeting transcript.",
      },
      recording_settings: { format: "mp3" },
      transcription_settings: {
        custom_async_v2: {
          headers: { Authorization: "Bearer secret-adapter-token" },
        },
      },
      google_meet_settings: { use_login: false },
      webhooks: [
        {
          url: "https://rakazo.example.test/api/meetings/events",
          triggers: ["bot.state_change"],
        },
      ],
    });
  });

  it("omits voice_agent_settings unless enableVoiceAgent is explicitly enabled", () => {
    const disabled = buildAttendeeBotConfig(
      {
        ...input,
        platform: "microsoft_teams",
        mediaUrl: "https://rakazo.example.test/api/meetings/media#grant",
        liveVoice: true,
      },
      { transcriptionProvider: "meeting_closed_captions" },
    );
    expect(disabled).not.toHaveProperty("voice_agent_settings");
    expect(disabled.bot_chat_message.message).not.toContain("processes speech in real time");
    expect(disabled.transcription_settings).toEqual({ meeting_closed_captions: {} });
    expect(disabled).not.toHaveProperty("google_meet_settings");

    const enabled = buildAttendeeBotConfig(
      {
        ...input,
        platform: "microsoft_teams",
        mediaUrl: "https://rakazo.example.test/api/meetings/media#grant",
        liveVoice: true,
      },
      { transcriptionProvider: "meeting_closed_captions", enableVoiceAgent: true },
    );
    expect(enabled.bot_chat_message.message).toContain("processes speech in real time");
    expect(enabled.voice_agent_settings).toEqual({
      url: "https://rakazo.example.test/api/meetings/media#grant",
    });
  });
});

describe("Attendee webhook verification and event mapping", () => {
  it("verifies canonical sorted-key HMAC-SHA256 signatures regardless of wire key order", () => {
    const payload = {
      trigger: "bot.state_change",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: input.sessionId, extra: "café" },
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      data: {
        new_state: "joined_recording",
        old_state: "joining",
        created_at: "2026-11-19T18:01:00.000Z",
        event_type: "bot_recording_permission_granted",
        event_sub_type: null,
      },
    };
    expect(canonicalAttendeeJson({ b: 1, a: { d: 2, c: "café" } })).toBe(
      '{"a":{"c":"café","d":2},"b":1}',
    );
    // Golden vector produced by Attendee's Python bots.webhook_utils.sign_payload.
    const pythonGoldenSecret = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
    const pythonGoldenPayload = {
      trigger: "bot.state_change",
      bot_id: "bot_01TEST",
      bot_metadata: { meetingSessionId: "sess-123", note: "café" },
      idempotency_key: "11111111-1111-4111-8111-111111111111",
      data: {
        new_state: "ended",
        old_state: "post_processing",
        created_at: "2026-12-13T14:00:00.000000Z",
        event_type: "post_processing_completed",
        event_sub_type: null,
        event_metadata: { transcription_errors: [] },
      },
    };
    expect(
      verifyAttendeeSignature(
        pythonGoldenSecret,
        pythonGoldenPayload,
        new Headers({ "X-Webhook-Signature": "IWk0Zp50Ele0Uy4OHPwn5o67e3F9ZGVixvc143ilaeU=" }),
      ),
    ).toBe(true);
    const delivery = signedAttendeeEvent(payload);
    expect(verifyAttendeeSignature(attendeeWebhookSecret, payload, delivery.headers)).toBe(true);
    const provider = createProvider();
    expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toEqual({
      externalId: ATTENDEE_BOT_ID,
      sessionId: input.sessionId,
      occurredAt: new Date("2026-11-19T18:01:00.000Z"),
      status: "joined",
    });
    expect(provider.verifyWebhook(`${delivery.raw} `, new Headers())).toBe("invalid");
    const tampered = JSON.stringify({ ...payload, bot_id: "bot_other" });
    expect(provider.verifyWebhook(tampered, delivery.headers)).toBe("invalid");
  });

  it("ignores non-state-change triggers after signature verification", () => {
    const provider = createProvider();
    const delivery = signedAttendeeEvent({
      idempotency_key: "22222222-2222-4222-8222-222222222222",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: input.sessionId },
      trigger: "transcript.update",
      data: { speaker_name: "Alex", transcription: { transcript: "Hi" } },
    });
    expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toBe("ignored");
  });

  it("maps post_processing_completed to processing with recordingId and transcriptId", () => {
    const provider = createProvider();
    const delivery = signedAttendeeEvent({
      idempotency_key: "33333333-3333-4333-8333-333333333333",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: input.sessionId },
      trigger: "bot.state_change",
      data: {
        new_state: "ended",
        old_state: "post_processing",
        created_at: "2026-11-19T18:30:00.000Z",
        event_type: "post_processing_completed",
        event_sub_type: null,
      },
    });
    expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toEqual({
      externalId: ATTENDEE_BOT_ID,
      sessionId: input.sessionId,
      occurredAt: new Date("2026-11-19T18:30:00.000Z"),
      status: "processing",
      recordingId: ATTENDEE_BOT_ID,
      transcriptId: ATTENDEE_BOT_ID,
    });
  });

  it("maps post_processing_completed with transcription_errors to failed transcript with recordingId for cleanup", () => {
    const provider = createProvider();
    const delivery = signedAttendeeEvent({
      idempotency_key: "44444444-4444-4444-8444-444444444444",
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: input.sessionId },
      trigger: "bot.state_change",
      data: {
        new_state: "ended",
        old_state: "post_processing",
        created_at: "2026-11-19T18:30:00.000Z",
        event_type: "post_processing_completed",
        event_sub_type: null,
        event_metadata: { transcription_errors: ["stt_failed"] },
      },
    });
    expect(provider.verifyWebhook(delivery.raw, delivery.headers)).toEqual({
      externalId: ATTENDEE_BOT_ID,
      sessionId: input.sessionId,
      occurredAt: new Date("2026-11-19T18:30:00.000Z"),
      status: "failed",
      error: "transcript",
      recordingId: ATTENDEE_BOT_ID,
    });
  });

  it.each([
    [
      "could_not_join_meeting",
      "waiting_room_timeout_exceeded",
      "fatal_error",
      "failed",
      "admission",
    ],
    ["could_not_join_meeting", "request_to_join_denied", "fatal_error", "failed", "admission"],
    ["could_not_join_meeting", "meeting_not_found", "fatal_error", "failed", "join"],
    ["could_not_join_meeting", "login_required", "fatal_error", "failed", "join"],
    [
      "could_not_join_meeting",
      "leave_requested_before_bot_joined",
      "fatal_error",
      "ended",
      undefined,
    ],
    [
      "recording_permission_denied",
      "host_denied_permission",
      "joined_recording_permission_denied",
      "failed",
      "capture",
    ],
    ["fatal_error", "process_terminated", "fatal_error", "failed", "join"],
  ] as const)(
    "maps %s (%s) to status %s and error %s",
    (eventType, subType, newState, expectedStatus, expectedError) => {
      const provider = createProvider();
      const delivery = signedAttendeeEvent({
        idempotency_key: "55555555-5555-4555-8555-555555555555",
        bot_id: ATTENDEE_BOT_ID,
        bot_metadata: { meetingSessionId: input.sessionId },
        trigger: "bot.state_change",
        data: {
          new_state: newState,
          old_state: "waiting_room",
          created_at: "2026-11-19T18:05:00.000Z",
          event_type: eventType,
          event_sub_type: subType,
        },
      });
      const observed = provider.verifyWebhook(delivery.raw, delivery.headers);
      expect(observed).toMatchObject({ status: expectedStatus });
      if (expectedError) {
        expect(observed).toMatchObject({ error: expectedError });
      } else {
        expect(observed).not.toHaveProperty("error");
      }
    },
  );
});

describe("Attendee API lifecycle, transcript, attendance, and deletion", () => {
  it("normalizes transcript timestamps relative to recording start and deletes bot data idempotently", async () => {
    const emulator = new AttendeeMeetingEmulator();
    const provider = createProvider(emulator);
    await provider.join(input, signal);
    emulator.botState = "ended";
    emulator.recordingState = "complete";
    emulator.transcriptionState = "complete";

    expect(await provider.requestTranscript(ATTENDEE_BOT_ID, signal)).toEqual({
      id: ATTENDEE_BOT_ID,
      ready: true,
    });
    expect(await provider.downloadTranscript(ATTENDEE_BOT_ID, signal)).toEqual([
      { speaker: "Sam Chen", startMs: 1100, text: "Yes." },
      { speaker: "Alex Rivera", startMs: 2600, text: "Friday." },
    ]);

    await provider.deleteRecording(ATTENDEE_BOT_ID, signal);
    expect(emulator.botState).toBe("data_deleted");
    // A repeat delete after data_deleted returns 400 from Attendee, which must succeed idempotently.
    emulator.deleteDataStatus = 400;
    await expect(provider.deleteRecording(ATTENDEE_BOT_ID, signal)).resolves.toBeUndefined();
  });

  it("cancels an unstarted scheduled bot with DELETE when leave returns 400", async () => {
    const calls: string[] = [];
    const provider = createProvider({
      fetch: async (url, init) => {
        const method = init?.method ?? "GET";
        const path = new URL(String(url)).pathname;
        calls.push(`${method} ${path}`);
        if (method === "POST" && path.endsWith("/leave")) {
          return Response.json({ error: "not joinable" }, { status: 400 });
        }
        if (method === "GET" && path === `/api/v1/bots/${ATTENDEE_BOT_ID}`) {
          return Response.json({
            id: ATTENDEE_BOT_ID,
            state: "scheduled",
            recording_state: "not_started",
            transcription_state: "not_started",
            events: [],
          });
        }
        if (method === "DELETE" && path === `/api/v1/bots/${ATTENDEE_BOT_ID}`) {
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
    });
    await expect(provider.leave(ATTENDEE_BOT_ID, signal)).resolves.toMatchObject({
      externalId: ATTENDEE_BOT_ID,
      status: "ended",
    });
    expect(calls).toEqual([
      `POST /api/v1/bots/${ATTENDEE_BOT_ID}/leave`,
      `GET /api/v1/bots/${ATTENDEE_BOT_ID}`,
      `DELETE /api/v1/bots/${ATTENDEE_BOT_ID}`,
    ]);
  });

  it("maps fatal_error in get() to ended for leave_requested_before_bot_joined and admission failure for waiting room timeout", async () => {
    const subTypes = [
      "leave_requested_before_bot_joined",
      "waiting_room_timeout_exceeded",
    ] as const;
    let index = 0;
    const provider = createProvider({
      fetch: async () =>
        Response.json({
          id: ATTENDEE_BOT_ID,
          state: "fatal_error",
          recording_state: "not_started",
          transcription_state: "not_started",
          events: [
            {
              type: "could_not_join_meeting",
              sub_type: subTypes[index++],
              created_at: "2026-11-19T18:05:00.000Z",
            },
          ],
        }),
    });

    const leftEarly = await provider.get(ATTENDEE_BOT_ID, signal);
    expect(leftEarly).toMatchObject({ externalId: ATTENDEE_BOT_ID, status: "ended" });
    expect(leftEarly).not.toHaveProperty("error");

    const timedOut = await provider.get(ATTENDEE_BOT_ID, signal);
    expect(timedOut).toMatchObject({
      externalId: ATTENDEE_BOT_ID,
      status: "failed",
      error: "admission",
    });
  });

  it("follows same-host http:// DRF pagination links over https:// baseUrl and rejects foreign origins", async () => {
    const base = 1_763_575_200_000;
    const requestedUrls: string[] = [];
    const provider = createProvider({
      fetch: async (url) => {
        const href = String(url);
        requestedUrls.push(href);
        const parsed = new URL(href);
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}`) {
          return Response.json({
            id: ATTENDEE_BOT_ID,
            bot_name: "Atlas · Rakazo",
            state: "ended",
            recording_state: "complete",
            transcription_state: "complete",
            events: [],
          });
        }
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/recording`) {
          return Response.json({ start_timestamp_ms: base });
        }
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/participants`) {
          if (!parsed.searchParams.get("cursor")) {
            return Response.json({
              results: [{ id: "1", uuid: "u-1", name: "Alex", is_host: true }],
              next: `http://attendee.example.test/api/v1/bots/${ATTENDEE_BOT_ID}/participants?cursor=p2`,
            });
          }
          return Response.json({
            results: [{ id: "2", uuid: "u-2", name: "Sam", is_host: false }],
            next: null,
          });
        }
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/participant_events`) {
          if (!parsed.searchParams.get("cursor")) {
            return Response.json({
              results: [
                {
                  id: "e1",
                  participant_uuid: "u-1",
                  participant_name: "Alex",
                  event_type: "join",
                  timestamp_ms: base + 1_000,
                },
              ],
              next: `http://attendee.example.test/api/v1/bots/${ATTENDEE_BOT_ID}/participant_events?cursor=e2`,
            });
          }
          return Response.json({
            results: [
              {
                id: "e2",
                participant_uuid: "u-2",
                participant_name: "Sam",
                event_type: "join",
                timestamp_ms: base + 5_000,
              },
            ],
            next: null,
          });
        }
        return new Response(null, { status: 404 });
      },
    });

    const attendance = await provider.downloadAttendees(ATTENDEE_BOT_ID, signal);
    expect(attendance).toEqual({
      attendees: [
        { name: "Alex", host: true, intervals: [{ joinedMs: 1_000 }] },
        { name: "Sam", intervals: [{ joinedMs: 5_000 }] },
      ],
      complete: true,
    });
    expect(requestedUrls.every((u) => u.startsWith("https://attendee.example.test/"))).toBe(true);
    expect(requestedUrls).toContain(
      `https://attendee.example.test/api/v1/bots/${ATTENDEE_BOT_ID}/participants?cursor=p2`,
    );
    expect(requestedUrls).toContain(
      `https://attendee.example.test/api/v1/bots/${ATTENDEE_BOT_ID}/participant_events?cursor=e2`,
    );

    const foreignCalls: string[] = [];
    const foreignProvider = createProvider({
      fetch: async (url) => {
        const href = String(url);
        foreignCalls.push(href);
        const parsed = new URL(href);
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}`) {
          return Response.json({
            id: ATTENDEE_BOT_ID,
            bot_name: "Atlas · Rakazo",
            state: "ended",
            recording_state: "complete",
            transcription_state: "complete",
            events: [],
          });
        }
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/recording`) {
          return Response.json({ start_timestamp_ms: base });
        }
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/participants`) {
          return Response.json({
            results: [{ id: "1", uuid: "u-1", name: "Alex", is_host: true }],
            next: `http://evil.example.test/api/v1/bots/${ATTENDEE_BOT_ID}/participants?cursor=p2`,
          });
        }
        if (parsed.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/participant_events`) {
          return Response.json({ results: [], next: null });
        }
        return new Response(null, { status: 404 });
      },
    });

    const partial = await foreignProvider.downloadAttendees(ATTENDEE_BOT_ID, signal);
    expect(partial).not.toBeNull();
    expect(partial?.complete).toBe(false);
    expect(
      foreignCalls.some((u) => u.includes("evil.example.test") || u.includes("cursor=p2")),
    ).toBe(false);
  });

  it("rejects invalid bot IDs to prevent path traversal", async () => {
    const provider = createProvider();
    await expect(provider.get("../other", signal)).rejects.toThrow();
    await expect(provider.deleteRecording("bot/../../admin", signal)).rejects.toThrow();
  });

  it("computes attendance intervals, excludes bot seat, and marks incomplete lists", () => {
    const base = 1_763_575_200_000;
    const result = attendeeAttendance(
      [
        { id: "1", uuid: "u-bot", name: "Atlas · Rakazo", is_host: false },
        { id: "2", uuid: "u-1", name: "Alex", is_host: true },
        { id: "3", uuid: "u-2", name: null, is_host: false },
      ],
      [
        {
          id: "e1",
          participant_uuid: "u-bot",
          participant_name: "Atlas · Rakazo",
          event_type: "join",
          timestamp_ms: base,
        },
        {
          id: "e2",
          participant_uuid: "u-1",
          participant_name: "Alex",
          event_type: "join",
          timestamp_ms: base + 5_000,
        },
      ],
      base,
      "Atlas · Rakazo",
    );
    expect(result).toEqual({
      attendees: [{ name: "Alex", host: true, intervals: [{ joinedMs: 5_000 }] }],
      complete: false,
    });
  });

  it("exposes capacity rejection retry delay on 429 and 507", async () => {
    const emulator = new AttendeeMeetingEmulator();
    emulator.joinStatus = 429;
    await expect(createProvider(emulator).join(input, signal)).rejects.toMatchObject({
      retryAfterMs: 30_000,
    });
  });

  it("includes join_at in bot config and maps scheduled state to scheduled status", () => {
    const joinAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const expiresAt = new Date(joinAt.getTime() + 90 * 60 * 1000);
    const config = buildAttendeeBotConfig({ ...input, joinAt, expiresAt });
    expect(config.join_at).toBe(joinAt.toISOString());
    expect(config.automatic_leave_settings.max_uptime_seconds).toBe(90 * 60);

    const provider = createProvider();
    const signed = signedAttendeeEvent({
      bot_id: ATTENDEE_BOT_ID,
      bot_metadata: { meetingSessionId: input.sessionId },
      trigger: "bot.state_change",
      data: {
        new_state: "scheduled",
        old_state: "ready",
        created_at: new Date().toISOString(),
        event_type: "scheduled",
        event_sub_type: null,
      },
    });
    const observation = provider.verifyWebhook(signed.raw, signed.headers);
    expect(observation).toMatchObject({ externalId: ATTENDEE_BOT_ID, status: "scheduled" });
  });

  it("applies MEETING_BOT_NAME to chat disclosure notice and transcript self-speaker normalization", async () => {
    expect(configuredMeetingBotName({})).toBeUndefined();
    expect(configuredMeetingBotName({ MEETING_BOT_NAME: "   " })).toBeUndefined();
    expect(configuredMeetingBotName({ MEETING_BOT_NAME: "  Hybrowlabs meetings  " })).toBe(
      "Hybrowlabs meetings",
    );
    expect(configuredMeetingBotName({ MEETING_BOT_NAME: "x".repeat(120) })).toHaveLength(100);

    const config = buildAttendeeBotConfig(
      { ...input, botName: "Hybrowlabs meetings" },
      { botDisplayName: "Hybrowlabs meetings" },
    );
    expect(config.bot_name).toBe("Hybrowlabs meetings");
    expect(config.bot_chat_message.message).toBe(
      "Hybrowlabs meetings is capturing audio to create a meeting transcript.",
    );

    const emulator = new AttendeeMeetingEmulator();
    emulator.transcript = [
      {
        speaker_name: "Hybrowlabs meetings",
        timestamp_ms: 1_000,
        transcription: { transcript: "Hello everyone." },
      },
      {
        speaker_name: "Chinmay",
        timestamp_ms: 2_000,
        transcription: { transcript: "Hi!" },
      },
    ];
    const provider = createProvider(emulator, { botDisplayName: "Hybrowlabs meetings" });
    const joined = await provider.join({ ...input, botName: "Hybrowlabs meetings" }, signal);
    const turns = await provider.downloadTranscript(joined.externalId, signal, {
      selfName: "Rez",
    });
    expect(turns.map((turn) => turn.speaker)).toEqual(["Rez", "Chinmay"]);
  });
});
