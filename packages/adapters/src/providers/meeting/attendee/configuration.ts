import type { AttendeeTranscriptionProvider } from "./attendee-meeting.js";
import { AttendeeMeetingProvider } from "./attendee-meeting.js";

const TRANSCRIPTION_PROVIDERS: readonly AttendeeTranscriptionProvider[] = [
  "custom_async_v2",
  "meeting_closed_captions",
];

function parseAttendeeBaseUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new Error(
      "The Attendee meeting provider needs MEETING_ATTENDEE_URL, MEETING_API_KEY, and MEETING_WEBHOOK_SECRET",
    );
  }
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("MEETING_ATTENDEE_URL must be an http(s) URL without credentials or query");
  }
  if (parsed.protocol === "http:" && !isPrivateOrClusterHost(parsed.hostname)) {
    throw new Error("MEETING_ATTENDEE_URL must use https:// for non-private hosts");
  }
  return parsed.href.replace(/\/+$/, "");
}

function parseOptionalWebhookUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  const parsed = URL.parse(trimmed);
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new Error("MEETING_ATTENDEE_WEBHOOK_URL must be an http(s) URL without credentials");
  }
  if (parsed.protocol === "http:" && !isPrivateOrClusterHost(parsed.hostname)) {
    throw new Error("MEETING_ATTENDEE_WEBHOOK_URL must use https:// for non-private hosts");
  }
  return parsed.href;
}

function isPrivateOrClusterHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host.endsWith(".svc") ||
    host.endsWith(".svc.cluster.local") ||
    host.endsWith(".internal") ||
    host.endsWith(".local") ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function parseTranscriptionProvider(raw: string | undefined): AttendeeTranscriptionProvider {
  const trimmed = raw?.trim();
  if (!trimmed) return "custom_async_v2";
  if ((TRANSCRIPTION_PROVIDERS as readonly string[]).includes(trimmed)) {
    return trimmed as AttendeeTranscriptionProvider;
  }
  throw new Error(
    `MEETING_ATTENDEE_TRANSCRIPTION_PROVIDER must be one of: ${TRANSCRIPTION_PROVIDERS.join(", ")}`,
  );
}

function parseOptionalBoolean(raw: string | undefined, name: string): boolean {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed || trimmed === "false") return false;
  if (trimmed === "true") return true;
  throw new Error(`${name} must be "true" or "false"`);
}

export async function configuredAttendeeMeeting(source: NodeJS.ProcessEnv) {
  const baseUrl = parseAttendeeBaseUrl(source.MEETING_ATTENDEE_URL);
  const apiKey = source.MEETING_API_KEY?.trim();
  const webhookSecret = source.MEETING_WEBHOOK_SECRET?.trim();
  const decodedSecret = webhookSecret
    ? Buffer.from(webhookSecret.replace(/^whsec_/, ""), "base64")
    : undefined;
  if (!apiKey || !webhookSecret || !decodedSecret || decodedSecret.length < 16) {
    throw new Error(
      "The Attendee meeting provider needs MEETING_ATTENDEE_URL, MEETING_API_KEY, and a base64 MEETING_WEBHOOK_SECRET of at least 16 bytes",
    );
  }
  const transcriptionProvider = parseTranscriptionProvider(
    source.MEETING_ATTENDEE_TRANSCRIPTION_PROVIDER,
  );
  const transcriptionAuthToken =
    source.MEETING_ATTENDEE_TRANSCRIPTION_AUTH_TOKEN?.trim() || undefined;
  const googleMeetUseLogin = parseOptionalBoolean(
    source.MEETING_ATTENDEE_GOOGLE_MEET_USE_LOGIN,
    "MEETING_ATTENDEE_GOOGLE_MEET_USE_LOGIN",
  );
  const enableVoiceAgent = parseOptionalBoolean(
    source.MEETING_ATTENDEE_ENABLE_VOICE_AGENT,
    "MEETING_ATTENDEE_ENABLE_VOICE_AGENT",
  );
  const webhookUrl = parseOptionalWebhookUrl(source.MEETING_ATTENDEE_WEBHOOK_URL);
  const botDisplayName = source.MEETING_BOT_NAME?.trim().slice(0, 100) || undefined;

  const meeting = new AttendeeMeetingProvider({
    baseUrl,
    apiKey,
    webhookSecret,
    transcriptionProvider,
    transcriptionAuthToken,
    googleMeetUseLogin,
    enableVoiceAgent,
    webhookUrl,
    botDisplayName,
  });

  return { meeting };
}
