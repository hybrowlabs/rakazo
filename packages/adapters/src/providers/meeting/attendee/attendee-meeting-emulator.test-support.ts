import { signAttendeePayload } from "./attendee-meeting.js";

export const ATTENDEE_BOT_ID = "bot_01JATTENDEE0001";
const RECORDING_START_MS = 1_763_575_200_000;
const signingKey = Buffer.from("fake-attendee-emulator-signing-key-32b");
export const attendeeWebhookSecret = signingKey.toString("base64");

export function signedAttendeeEvent(value: unknown, secret = attendeeWebhookSecret) {
  const raw = JSON.stringify(value);
  const signature = signAttendeePayload(value, secret);
  return {
    raw,
    headers: new Headers({
      "X-Webhook-Signature": signature,
    }),
  };
}

export class AttendeeMeetingEmulator {
  requests: Array<{ method: string; path: string; search: string; body: unknown }> = [];
  joinStatus = 201;
  botState = "joining";
  recordingState: string | null = "not_started";
  transcriptionState: string | null = "not_started";
  deleteDataStatus = 200;
  recordingStartMs: number | null = RECORDING_START_MS;
  private bot:
    | {
        id: string;
        metadata: Record<string, unknown>;
        deduplication_key: string | null;
        events: Array<{ type: string; sub_type?: string | null; created_at: string }>;
      }
    | undefined;

  participants: unknown[] = [
    { id: "p_100", name: "Alex Rivera", uuid: "u-100", is_host: true },
    { id: "p_101", name: "Sam Chen", uuid: "u-101", is_host: false },
    { id: "p_102", name: "Jordan Lee", uuid: "u-102", is_host: false },
    { id: "p_103", name: "Atlas · Rakazo", uuid: "u-103", is_host: false },
  ];

  participantEvents: unknown[] = [
    {
      id: "pe_1",
      participant_name: "Alex Rivera",
      participant_uuid: "u-100",
      participant_is_host: true,
      event_type: "join",
      timestamp_ms: RECORDING_START_MS,
    },
    {
      id: "pe_2",
      participant_name: "Sam Chen",
      participant_uuid: "u-101",
      participant_is_host: false,
      event_type: "join",
      timestamp_ms: RECORDING_START_MS + 400,
    },
    {
      id: "pe_3",
      participant_name: "Sam Chen",
      participant_uuid: "u-101",
      participant_is_host: false,
      event_type: "speech_start",
      timestamp_ms: RECORDING_START_MS + 1100,
    },
    {
      id: "pe_4",
      participant_name: "Jordan Lee",
      participant_uuid: "u-102",
      participant_is_host: false,
      event_type: "join",
      timestamp_ms: RECORDING_START_MS + 312_000,
    },
    {
      id: "pe_5",
      participant_name: "Sam Chen",
      participant_uuid: "u-101",
      participant_is_host: false,
      event_type: "leave",
      timestamp_ms: RECORDING_START_MS + 600_000,
    },
    {
      id: "pe_6",
      participant_name: "Sam Chen",
      participant_uuid: "u-101",
      participant_is_host: false,
      event_type: "join",
      timestamp_ms: RECORDING_START_MS + 640_250,
    },
    {
      id: "pe_7",
      participant_name: "Jordan Lee",
      participant_uuid: "u-102",
      participant_is_host: false,
      event_type: "leave",
      timestamp_ms: RECORDING_START_MS + 1_140_000,
    },
  ];

  transcript: unknown[] = [
    {
      speaker_name: "Alex Rivera",
      speaker_uuid: "u-100",
      speaker_is_host: true,
      timestamp_ms: RECORDING_START_MS + 2600,
      duration_ms: 900,
      transcription: { transcript: "Friday." },
    },
    {
      speaker_name: "Sam Chen",
      speaker_uuid: "u-101",
      speaker_is_host: false,
      timestamp_ms: RECORDING_START_MS + 1100,
      duration_ms: 600,
      transcription: { transcript: "Yes." },
    },
  ];

  private botPayload() {
    return {
      id: this.bot?.id ?? ATTENDEE_BOT_ID,
      metadata: this.bot?.metadata ?? {},
      deduplication_key: this.bot?.deduplication_key ?? null,
      state: this.botState,
      recording_state: this.recordingState,
      transcription_state: this.transcriptionState,
      events: this.bot?.events ?? [
        { type: "join_requested", created_at: "2026-11-19T18:00:00.000Z" },
      ],
    };
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    this.requests.push({ method, path: url.pathname, search: url.search, body });

    if (new Headers(init?.headers).get("authorization") !== "Token fake-attendee-key") {
      return new Response(null, { status: 401 });
    }

    if (url.pathname === "/api/v1/bots" && method === "POST") {
      if (this.joinStatus !== 201) {
        return new Response(null, { status: this.joinStatus, headers: { "retry-after": "30" } });
      }
      this.bot = {
        id: ATTENDEE_BOT_ID,
        metadata: body.metadata ?? {},
        deduplication_key: body.deduplication_key ?? null,
        events: [{ type: "join_requested", created_at: "2026-11-19T18:00:00.000Z" }],
      };
      return Response.json(this.botPayload(), { status: 201 });
    }

    if (url.pathname === "/api/v1/bots" && method === "GET") {
      const key = url.searchParams.get("deduplication_key");
      const matches =
        this.bot && (!key || this.bot.deduplication_key === key) ? [this.botPayload()] : [];
      return Response.json({ results: matches });
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}` && method === "GET") {
      return Response.json(this.botPayload());
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}` && method === "DELETE") {
      this.botState = "ended";
      return new Response(null, { status: 204 });
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/leave` && method === "POST") {
      this.botState = "leaving";
      return Response.json(this.botPayload());
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/recording` && method === "GET") {
      if (this.recordingStartMs === null) {
        return new Response(null, { status: 404 });
      }
      return Response.json({
        url: "https://storage.example.test/recording.mp3",
        start_timestamp_ms: this.recordingStartMs,
      });
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/transcript` && method === "GET") {
      return Response.json(this.transcript);
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/participants` && method === "GET") {
      return Response.json({ results: this.participants, next: null });
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/participant_events` && method === "GET") {
      return Response.json({ results: this.participantEvents, next: null });
    }

    if (url.pathname === `/api/v1/bots/${ATTENDEE_BOT_ID}/delete_data` && method === "POST") {
      if (this.deleteDataStatus !== 200) {
        return Response.json({ error: "Cannot delete data" }, { status: this.deleteDataStatus });
      }
      this.botState = "data_deleted";
      return Response.json(this.botPayload());
    }

    return new Response(null, { status: 404 });
  };
}
