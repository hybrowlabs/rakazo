import { createHmac, timingSafeEqual } from "node:crypto";
import type { MeetingJoinRequest, MeetingObservation, MeetingProvider } from "@rakazo/adapter-kit";
import { MeetingJoinRejected } from "@rakazo/adapter-kit";
import type { MeetingAttendance, MeetingAttendee, MeetingTurn } from "@rakazo/contracts";
import { cancelResponseBody, parseRetryAfter, readBoundedJsonResponse } from "@rakazo/core";
import { z } from "zod";

const attendeeId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
const metadataSchema = z
  .record(z.string(), z.unknown())
  .nullish()
  .transform((value) => {
    const raw = value?.meetingSessionId;
    return typeof raw === "string" && raw.length > 0 && raw.length <= 128 ? raw : undefined;
  });

const botEventSchema = z.object({
  type: z.string(),
  sub_type: z.string().nullish(),
  created_at: date,
});

const botSchema = z.object({
  id: attendeeId,
  metadata: metadataSchema,
  deduplication_key: z.string().nullish(),
  state: z.string(),
  recording_state: z.string().nullish(),
  transcription_state: z.string().nullish(),
  events: z.array(botEventSchema).optional(),
});

const botListSchema = z.object({
  results: z.array(botSchema),
});

const recordingSchema = z.object({
  url: z.string().nullish(),
  start_timestamp_ms: z.number().int().nonnegative().nullish(),
});

const utteranceSchema = z.object({
  speaker_name: z.string().nullish(),
  speaker_uuid: z.string().nullish(),
  speaker_is_host: z.boolean().nullish(),
  timestamp_ms: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative().optional(),
  transcription: z
    .union([
      z.string(),
      z.object({
        transcript: z.string().nullish(),
      }),
    ])
    .nullish(),
});

const transcriptSchema = z.array(utteranceSchema);

const participantSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullish(),
  uuid: z.string().min(1),
  is_host: z.boolean().nullish(),
});

const participantListSchema = z.object({
  results: z.array(participantSchema),
  next: z.string().nullish(),
});

const participantEventSchema = z.object({
  id: z.string().min(1),
  participant_name: z.string().nullish(),
  participant_uuid: z.string().min(1),
  participant_is_host: z.boolean().nullish(),
  event_type: z.string(),
  timestamp_ms: z.number().int().nonnegative(),
});

const participantEventListSchema = z.object({
  results: z.array(participantEventSchema),
  next: z.string().nullish(),
});

const webhookEnvelopeSchema = z.object({
  idempotency_key: z.string().min(1).max(128).optional(),
  bot_id: attendeeId.optional(),
  bot_metadata: metadataSchema,
  trigger: z.string(),
  data: z.unknown(),
});

const stateChangeDataSchema = z.object({
  new_state: z.string(),
  old_state: z.string().nullish(),
  created_at: date,
  event_type: z.string(),
  event_sub_type: z.string().nullish(),
  event_metadata: z.record(z.string(), z.unknown()).nullish(),
});

const MAX_ATTENDEES = 1000;
const MAX_INTERVALS = 100;
const MAX_PAGES = 25;
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MIN_UPTIME_SECONDS = 60;
const MAX_UPTIME_SECONDS = 2 * 60 * 60;

export type AttendeeTranscriptionProvider = "custom_async_v2" | "meeting_closed_captions";

interface AttendeeBotOptions {
  transcriptionProvider?: AttendeeTranscriptionProvider;
  transcriptionAuthToken?: string;
  googleMeetUseLogin?: boolean;
  enableVoiceAgent?: boolean;
  webhookUrl?: string;
  botDisplayName?: string;
}

interface AttendeeProviderConfig extends AttendeeBotOptions {
  baseUrl: string;
  apiKey: string;
  webhookSecret: string;
  fetch?: typeof fetch;
}

export function buildAttendeeBotConfig(
  input: MeetingJoinRequest,
  options: AttendeeBotOptions = {},
) {
  const voiceAgentEnabled = Boolean(options.enableVoiceAgent && input.mediaUrl);
  const liveVoice = Boolean(voiceAgentEnabled && input.liveVoice);
  const noticeActor = options.botDisplayName?.trim() || "Rakazo";
  const recordingNotice = `${noticeActor} is capturing audio to create a meeting transcript.`;
  const liveNotice =
    " It also processes speech in real time with AI services and may reply aloud when addressed by name.";
  const transcriptionProvider = options.transcriptionProvider ?? "custom_async_v2";
  const transcriptionSettings =
    transcriptionProvider === "meeting_closed_captions"
      ? { meeting_closed_captions: {} }
      : {
          custom_async_v2: options.transcriptionAuthToken
            ? { headers: { Authorization: `Bearer ${options.transcriptionAuthToken}` } }
            : {},
        };
  const uptimeStartMs = input.joinAt ? Math.max(Date.now(), input.joinAt.getTime()) : Date.now();
  const remainingSeconds = Math.round((input.expiresAt.getTime() - uptimeStartMs) / 1000);
  const maxUptimeSeconds = Number.isFinite(remainingSeconds)
    ? Math.max(MIN_UPTIME_SECONDS, Math.min(MAX_UPTIME_SECONDS, remainingSeconds))
    : MAX_UPTIME_SECONDS;

  return {
    meeting_url: input.meetingUrl,
    bot_name: input.botName.slice(0, 100),
    deduplication_key: input.sessionId,
    metadata: { meetingSessionId: input.sessionId },
    ...(input.joinAt ? { join_at: input.joinAt.toISOString() } : {}),
    bot_chat_message: {
      to: "everyone",
      message: liveVoice ? recordingNotice + liveNotice : recordingNotice,
    },
    recording_settings: {
      format: "mp3",
    },
    transcription_settings: transcriptionSettings,
    automatic_leave_settings: {
      waiting_room_timeout_seconds: 180,
      wait_for_host_to_start_meeting_timeout_seconds: 180,
      only_participant_in_meeting_timeout_seconds: 15,
      max_uptime_seconds: maxUptimeSeconds,
    },
    ...(input.platform === "google_meet"
      ? { google_meet_settings: { use_login: Boolean(options.googleMeetUseLogin) } }
      : {}),
    ...(voiceAgentEnabled && input.mediaUrl
      ? { voice_agent_settings: { url: input.mediaUrl } }
      : {}),
    ...(options.webhookUrl
      ? {
          webhooks: [
            {
              url: options.webhookUrl,
              triggers: ["bot.state_change"],
            },
          ],
        }
      : {}),
  };
}

export class AttendeeMeetingProvider implements MeetingProvider {
  private readonly baseUrl: string;

  constructor(private readonly config: AttendeeProviderConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
  }

  describe() {
    return {
      id: "attendee",
      contractVersion: "1",
      adapterVersion: "1",
      capabilities: {
        platforms: ["zoom", "google_meet", "microsoft_teams"] as const,
        attendees: true,
      },
    };
  }

  async join(input: MeetingJoinRequest, signal: AbortSignal): Promise<MeetingObservation> {
    const response = await this.call(
      "bots",
      signal,
      "POST",
      buildAttendeeBotConfig(input, {
        transcriptionProvider: this.config.transcriptionProvider,
        transcriptionAuthToken: this.config.transcriptionAuthToken,
        googleMeetUseLogin: this.config.googleMeetUseLogin,
        enableVoiceAgent: this.config.enableVoiceAgent,
        webhookUrl: this.config.webhookUrl,
        botDisplayName: this.config.botDisplayName,
      }),
    );
    if ([400, 401, 403, 404, 409, 422, 429, 507].includes(response.status)) {
      cancelResponseBody(response);
      throw new MeetingJoinRejected(
        response.status === 429 || response.status === 507
          ? (parseRetryAfter(response.headers.get("retry-after")) ?? 30_000)
          : undefined,
      );
    }
    const result = await this.read(response, botSchema, signal);
    return this.observe(result, input.sessionId);
  }

  async find(sessionId: string, signal: AbortSignal): Promise<MeetingObservation | null> {
    const query = new URLSearchParams({ deduplication_key: sessionId });
    const { results } = await this.read(
      await this.call(`bots?${query}`, signal),
      botListSchema,
      signal,
    );
    const match = results.find(
      (item) => item.deduplication_key === sessionId || item.metadata === sessionId,
    );
    return match ? this.observe(match, sessionId) : null;
  }

  async get(externalId: string, signal: AbortSignal): Promise<MeetingObservation | null> {
    const id = attendeeId.parse(externalId);
    const response = await this.call(`bots/${id}`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    return this.observe(await this.read(response, botSchema, signal));
  }

  async leave(externalId: string, signal: AbortSignal): Promise<MeetingObservation | undefined> {
    const id = attendeeId.parse(externalId);
    const response = await this.call(`bots/${id}/leave`, signal, "POST", {});
    cancelResponseBody(response);
    if (response.ok) return undefined;
    if (response.status === 400 || response.status === 404) {
      const detail = await this.fetchBot(id, signal);
      if (!detail) return { externalId: id, occurredAt: new Date(), status: "ended" };
      if (detail.state === "ready" || detail.state === "scheduled") {
        const deleted = await this.call(`bots/${id}`, signal, "DELETE");
        cancelResponseBody(deleted);
        if (deleted.ok || deleted.status === 404) {
          return { externalId: id, occurredAt: new Date(), status: "ended" };
        }
      }
      if (detail.state === "leaving") return undefined;
      const actual = this.observe(detail);
      if (
        actual.status === "ended" ||
        actual.status === "processing" ||
        actual.status === "failed"
      ) {
        return actual;
      }
    }
    throw new Error(`Meeting provider could not remove participant (HTTP ${response.status})`);
  }

  async requestTranscript(
    recordingId: string,
    signal: AbortSignal,
  ): Promise<{ id: string; ready: boolean }> {
    const id = attendeeId.parse(recordingId);
    const bot = await this.fetchBot(id, signal);
    if (!bot) return { id, ready: false };
    return { id, ready: isTranscriptReady(bot) };
  }

  async transcriptReady(transcriptId: string, signal: AbortSignal): Promise<boolean> {
    const id = attendeeId.parse(transcriptId);
    const bot = await this.fetchBot(id, signal);
    return bot ? isTranscriptReady(bot) : false;
  }

  async downloadTranscript(
    transcriptId: string,
    signal: AbortSignal,
    options?: { selfName?: string },
  ): Promise<MeetingTurn[]> {
    const id = attendeeId.parse(transcriptId);
    const rows = await this.read(
      await this.call(`bots/${id}/transcript`, signal),
      transcriptSchema,
      signal,
      MAX_DOWNLOAD_BYTES,
    );
    const spoken = rows.flatMap((row) => {
      const rawText =
        typeof row.transcription === "string"
          ? row.transcription
          : (row.transcription?.transcript ?? "");
      const text = rawText.trim();
      if (!text) return [];
      const speaker = (row.speaker_name?.trim() || "Unknown speaker").slice(0, 256);
      return [{ speaker, timestampMs: row.timestamp_ms, text: text.slice(0, 32_000) }];
    });
    if (!spoken.length) return [];
    const recordingStartMs =
      (await this.recordingStartMs(id, signal)) ??
      spoken.reduce((min, item) => Math.min(min, item.timestampMs), Infinity);
    const selfName = options?.selfName?.trim();
    const botDisplayName = this.config.botDisplayName?.trim();
    return spoken
      .map(({ speaker, timestampMs, text }) => ({
        speaker:
          selfName &&
          (speaker === `${selfName} · Rakazo` || (botDisplayName && speaker === botDisplayName))
            ? selfName
            : speaker,
        startMs: Math.max(0, timestampMs - recordingStartMs),
        text,
      }))
      .sort((a, b) => a.startMs - b.startMs);
  }

  async downloadAttendees(
    recordingId: string,
    signal: AbortSignal,
    options?: { selfName?: string },
  ): Promise<MeetingAttendance | null> {
    const id = attendeeId.parse(recordingId);
    const [people, events, recordingStartMs] = await Promise.all([
      this.collectPages(`bots/${id}/participants`, participantListSchema, signal),
      this.collectPages(`bots/${id}/participant_events`, participantEventListSchema, signal),
      this.recordingStartMs(id, signal),
    ]);
    if (!people || !events) return null;
    if (!people.items.length && !events.items.length) return null;
    return attendeeAttendance(
      people.items,
      events.items,
      recordingStartMs,
      options?.selfName,
      !people.truncated && !events.truncated,
    );
  }

  async deleteRecording(recordingId: string, signal: AbortSignal): Promise<void> {
    const id = attendeeId.parse(recordingId);
    const response = await this.call(`bots/${id}/delete_data`, signal, "POST", {});
    cancelResponseBody(response);
    if (response.ok || response.status === 404) return;
    if (response.status === 400) {
      const current = await this.fetchBot(id, signal);
      if (!current || current.state === "data_deleted") return;
    }
    throw new Error(`Meeting provider could not remove recording (HTTP ${response.status})`);
  }

  verifyWebhook(body: string, headers: Headers): MeetingObservation | "ignored" | "invalid" {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(body);
    } catch (error) {
      if (error instanceof SyntaxError) return "invalid";
      throw error;
    }
    if (!verifyAttendeeSignature(this.config.webhookSecret, parsedJson, headers)) {
      return "invalid";
    }
    const envelope = webhookEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) return "invalid";
    const { trigger, bot_id: botId, bot_metadata: sessionId, data } = envelope.data;
    if (trigger !== "bot.state_change") return "ignored";
    if (!botId) return "ignored";
    const change = stateChangeDataSchema.safeParse(data);
    if (!change.success) return "invalid";
    const {
      new_state: newState,
      event_type: eventType,
      event_sub_type: subType,
      created_at: occurredAt,
      event_metadata: eventMetadata,
    } = change.data;
    return {
      externalId: botId,
      sessionId,
      occurredAt,
      ...webhookStatusFor(botId, newState, eventType, subType, eventMetadata),
    };
  }

  private observe(
    bot: z.infer<typeof botSchema>,
    sessionId = bot.metadata ?? bot.deduplication_key ?? undefined,
  ): MeetingObservation {
    const latest = bot.events?.at(-1);
    return {
      externalId: bot.id,
      sessionId,
      occurredAt: latest?.created_at ?? new Date(0),
      ...botStatusFor(bot),
    };
  }

  private async fetchBot(id: string, signal: AbortSignal) {
    const response = await this.call(`bots/${id}`, signal);
    if (response.status === 404) {
      cancelResponseBody(response);
      return null;
    }
    return this.read(response, botSchema, signal);
  }

  private async recordingStartMs(id: string, signal: AbortSignal): Promise<number | null> {
    const response = await this.call(`bots/${id}/recording`, signal);
    if (response.status === 404 || response.status === 400) {
      cancelResponseBody(response);
      return null;
    }
    const data = await this.read(response, recordingSchema, signal);
    return typeof data.start_timestamp_ms === "number" && data.start_timestamp_ms > 0
      ? data.start_timestamp_ms
      : null;
  }

  private async collectPages<T>(
    initialPath: string,
    schema: z.ZodType<{ results: T[]; next?: string | null }>,
    signal: AbortSignal,
  ): Promise<{ items: T[]; truncated: boolean } | null> {
    const items: T[] = [];
    let nextPath: string | null = initialPath;
    for (let page = 0; page < MAX_PAGES && nextPath; page++) {
      const response = await this.call(nextPath, signal);
      if (response.status === 404) {
        cancelResponseBody(response);
        return page === 0 ? null : { items, truncated: true };
      }
      const data = await this.read(response, schema, signal, MAX_DOWNLOAD_BYTES);
      items.push(...data.results);
      if (!data.next) return { items, truncated: false };
      nextPath = resolveNextApiPath(this.baseUrl, data.next);
      if (!nextPath) return { items, truncated: true };
    }
    return { items, truncated: true };
  }

  private call(path: string, signal: AbortSignal, method = "GET", body?: unknown) {
    const cleanPath = path.replace(/^\/+/, "");
    return (this.config.fetch ?? fetch)(new URL(`${this.baseUrl}/api/v1/${cleanPath}`), {
      method,
      headers: {
        Authorization: `Token ${this.config.apiKey}`,
        Accept: "application/json",
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      signal,
      redirect: "error",
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  }

  private async read<T>(
    response: Response,
    schema: z.ZodType<T>,
    signal: AbortSignal,
    maxBytes = 2 * 1024 * 1024,
  ) {
    if (!response.ok) {
      cancelResponseBody(response);
      throw new Error(`Meeting provider returned HTTP ${response.status}`);
    }
    const parsed = schema.safeParse(
      await readBoundedJsonResponse<unknown>(response, maxBytes, signal),
    );
    if (!parsed.success) throw new Error("Meeting provider returned an unexpected response");
    return parsed.data;
  }
}

function isCompatibleNextOrigin(base: URL, target: URL): boolean {
  if (base.username || base.password || target.username || target.password) return false;
  if (target.origin === base.origin) return true;
  // Attendee behind TLS-terminating ingress with DJANGO_SSL_REQUIRE=false emits http:// DRF
  // pagination links for the same host; call() always issues the request against this.baseUrl.
  if (base.protocol !== "https:" || target.protocol !== "http:") return false;
  if (target.hostname !== base.hostname) return false;
  const defaultPorts =
    (base.port === "" || base.port === "443") && (target.port === "" || target.port === "80");
  return defaultPorts || (base.port !== "" && target.port === base.port);
}

function resolveNextApiPath(baseUrl: string, nextHref: string): string | null {
  let target: URL;
  try {
    target = new URL(nextHref, `${baseUrl}/`);
  } catch {
    return null;
  }
  const base = new URL(`${baseUrl}/`);
  if (!isCompatibleNextOrigin(base, target)) return null;
  const apiPrefix = `${base.pathname.replace(/\/+$/, "")}/api/v1/`;
  if (!target.pathname.startsWith(apiPrefix)) return null;
  return `${target.pathname.slice(apiPrefix.length)}${target.search}`;
}

function isTranscriptReady(bot: z.infer<typeof botSchema>): boolean {
  if (bot.state !== "ended") return false;
  if (bot.recording_state === "failed" || bot.transcription_state === "failed") return false;
  if (bot.transcription_state === "complete") return true;
  // A silent meeting with a completed recording may end with transcription_state "not_started".
  return bot.recording_state === "complete" && bot.transcription_state === "not_started";
}

function isAdmissionSubType(subType?: string | null): boolean {
  if (!subType) return false;
  return (
    subType.includes("waiting_room") ||
    subType === "request_to_join_denied" ||
    subType === "authorized_user_not_in_meeting_timeout_exceeded"
  );
}

function hasTranscriptionErrors(metadata?: Record<string, unknown> | null): boolean {
  const errors = metadata?.transcription_errors;
  return Array.isArray(errors) && errors.length > 0;
}

function webhookStatusFor(
  botId: string,
  newState: string,
  eventType: string,
  subType?: string | null,
  eventMetadata?: Record<string, unknown> | null,
): Pick<MeetingObservation, "status" | "error" | "recordingId" | "transcriptId"> {
  if (
    eventType === "recording_permission_denied" ||
    newState === "joined_recording_permission_denied"
  ) {
    return { status: "failed", error: "capture" };
  }
  if (eventType === "could_not_join_meeting") {
    if (subType === "leave_requested_before_bot_joined") return { status: "ended" };
    return { status: "failed", error: isAdmissionSubType(subType) ? "admission" : "join" };
  }
  if (eventType === "post_processing_completed" && newState === "ended") {
    if (hasTranscriptionErrors(eventMetadata)) {
      return { status: "failed", error: "transcript", recordingId: botId };
    }
    return { status: "processing", recordingId: botId, transcriptId: botId };
  }
  switch (newState) {
    case "scheduled":
      return { status: "scheduled" };
    case "staged":
    case "ready":
    case "joining":
      return { status: "joining" };
    case "waiting_room":
      return { status: "waiting" };
    case "joined_not_recording":
    case "joined_recording":
    case "joined_recording_paused":
    case "joining_breakout_room":
    case "leaving_breakout_room":
      return { status: "joined" };
    case "leaving":
      return {};
    case "post_processing":
      return { status: "processing" };
    case "fatal_error":
      return { status: "failed", error: isAdmissionSubType(subType) ? "admission" : "join" };
    case "ended":
    case "data_deleted":
      return { status: "ended" };
    default:
      return {};
  }
}

function botStatusFor(
  bot: z.infer<typeof botSchema>,
): Pick<MeetingObservation, "status" | "error" | "recordingId" | "transcriptId"> {
  const events = bot.events ?? [];
  const lastEvent = events.at(-1);
  if (bot.state === "ended") {
    if (bot.recording_state === "failed") {
      return { status: "failed", error: "capture", recordingId: bot.id };
    }
    if (bot.recording_state === "complete") {
      if (bot.transcription_state === "failed") {
        return { status: "failed", error: "transcript", recordingId: bot.id };
      }
      return {
        status: "processing",
        recordingId: bot.id,
        ...(isTranscriptReady(bot) ? { transcriptId: bot.id } : {}),
      };
    }
    const denied = events.find((e) => e.type === "recording_permission_denied");
    if (denied) return { status: "failed", error: "capture" };
    const failedJoin = events.find((e) => e.type === "could_not_join_meeting");
    if (failedJoin) {
      if (failedJoin.sub_type === "leave_requested_before_bot_joined") return { status: "ended" };
      return {
        status: "failed",
        error: isAdmissionSubType(failedJoin.sub_type) ? "admission" : "join",
      };
    }
    return { status: "ended" };
  }
  if (bot.state === "fatal_error") {
    const failedJoin = events.find((e) => e.type === "could_not_join_meeting");
    const subType = failedJoin?.sub_type ?? lastEvent?.sub_type;
    if (subType === "leave_requested_before_bot_joined") return { status: "ended" };
    return { status: "failed", error: isAdmissionSubType(subType) ? "admission" : "join" };
  }
  return webhookStatusFor(bot.id, bot.state, lastEvent?.type ?? "", lastEvent?.sub_type);
}

/** Canonical sorted-key JSON matching Python json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")). */
export function canonicalAttendeeJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalAttendeeJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const entryValue = record[key];
    if (entryValue === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalAttendeeJson(entryValue)}`);
  }
  return `{${entries.join(",")}}`;
}

export function signAttendeePayload(payload: unknown, secret: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const canonical = canonicalAttendeeJson(payload);
  return createHmac("sha256", key).update(canonical, "utf8").digest("base64");
}

export function verifyAttendeeSignature(
  secret: string,
  payload: unknown,
  headers: Headers,
): boolean {
  const header = headers.get("x-webhook-signature")?.trim();
  if (!header) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  if (key.length < 16) return false;
  const expected = createHmac("sha256", key)
    .update(canonicalAttendeeJson(payload), "utf8")
    .digest();
  const candidate = Buffer.from(header, "base64");
  return candidate.length === expected.length && timingSafeEqual(expected, candidate);
}

export function attendeeAttendance(
  people: z.infer<typeof participantSchema>[],
  events: z.infer<typeof participantEventSchema>[],
  recordingStartMs: number | null,
  selfName?: string,
  allPagesRead = true,
): MeetingAttendance {
  let complete = allPagesRead;
  const roster = new Set(people.map(({ uuid }) => uuid));
  const ordered = [...events].sort((a, b) => a.timestamp_ms - b.timestamp_ms);
  const originMs =
    recordingStartMs ?? ordered.reduce((min, event) => Math.min(min, event.timestamp_ms), Infinity);
  const baseMs = Number.isFinite(originMs) ? originMs : 0;

  const intervals = new Map<string, MeetingAttendee["intervals"]>();
  for (const event of ordered) {
    if (event.event_type !== "join" && event.event_type !== "leave") continue;
    if (!roster.has(event.participant_uuid)) {
      complete = false;
      continue;
    }
    const at = Math.max(0, event.timestamp_ms - baseMs);
    const list = intervals.get(event.participant_uuid) ?? [];
    intervals.set(event.participant_uuid, list);
    const open = list.at(-1);
    if (event.event_type === "join") {
      if (!open || open.leftMs !== undefined) list.push({ joinedMs: at });
    } else if (open && open.leftMs === undefined) {
      open.leftMs = at;
    } else if (!open) {
      list.push({ joinedMs: 0, leftMs: at });
    }
  }

  const self = selfName ? attendeeBotSeat(people, intervals, selfName) : undefined;
  const attendees: MeetingAttendee[] = [];
  for (const person of people) {
    if (person.uuid === self) continue;
    const name = person.name?.trim();
    if (!name) {
      complete = false;
      continue;
    }
    const stays = intervals.get(person.uuid) ?? [];
    if (!stays.length || stays.length > MAX_INTERVALS) complete = false;
    attendees.push({
      name: name.slice(0, 256),
      ...(person.is_host ? { host: true } : {}),
      intervals: stays.slice(0, MAX_INTERVALS),
    });
  }
  attendees.sort(
    (a, b) => (a.intervals[0]?.joinedMs ?? Infinity) - (b.intervals[0]?.joinedMs ?? Infinity),
  );
  if (attendees.length > MAX_ATTENDEES) complete = false;
  return { attendees: attendees.slice(0, MAX_ATTENDEES), complete };
}

function attendeeBotSeat(
  people: z.infer<typeof participantSchema>[],
  intervals: Map<string, MeetingAttendee["intervals"]>,
  selfName: string,
) {
  const joined = (uuid: string) => intervals.get(uuid)?.[0]?.joinedMs ?? Infinity;
  return people
    .filter(({ name }) => name?.trim() === selfName)
    .reduce<string | undefined>(
      (earliest, { uuid }) =>
        earliest === undefined || joined(uuid) < joined(earliest) ? uuid : earliest,
      undefined,
    );
}
