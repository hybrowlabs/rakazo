import type { MeetingCalendarProvider, MeetingProvider } from "@rakazo/adapter-kit";

/** Select transports here; meeting and calendar services receive only their interfaces. */
export async function configuredMeetingProviders(source = process.env): Promise<{
  meeting?: MeetingProvider;
  calendar?: MeetingCalendarProvider;
}> {
  const provider = source.MEETING_PROVIDER?.trim();
  if (!provider) return {};
  if (provider === "emulator") {
    if (source.NODE_ENV === "production") throw new Error("The meeting emulator is for local use");
    const [{ MeetingEmulator }, { RecallCalendarEmulator }] = await Promise.all([
      import("../providers/meeting/emulator/meeting-emulator.js"),
      import("../providers/meeting/recall/calendar-emulator.js"),
    ]);
    return { meeting: new MeetingEmulator(), calendar: new RecallCalendarEmulator().provider };
  }
  if (provider === "attendee") {
    const { configuredAttendeeMeeting } = await import(
      "../providers/meeting/attendee/configuration.js"
    );
    return configuredAttendeeMeeting(source);
  }
  if (provider !== "recall") throw new Error("Unknown meeting provider");
  const { configuredRecallMeeting } = await import("../providers/meeting/recall/configuration.js");
  return configuredRecallMeeting(source);
}

export function configuredMeetingSpaces(provider: MeetingProvider, source = process.env) {
  if (provider.describe().capabilities.offline || source.MEETING_SPACE_IDS?.trim() === "*") {
    return undefined;
  }
  return new Set(
    source.MEETING_SPACE_IDS?.split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
}

/** Optional display name override used when the bot joins a call (e.g. "Hybrowlabs meetings"). */
export function configuredMeetingBotName(source = process.env): string | undefined {
  const trimmed = source.MEETING_BOT_NAME?.trim();
  return trimmed ? trimmed.slice(0, 100) : undefined;
}
