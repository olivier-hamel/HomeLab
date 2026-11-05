export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startCalendarMoodleScheduler } = await import("./lib/calendar/moodle-sync.ts");
    startCalendarMoodleScheduler();
    const { startTempoNotificationScheduler } = await import("./lib/calendar/ntfy.ts");
    startTempoNotificationScheduler();
    const { startLibraryScheduler } = await import("./lib/library/sync.ts");
    startLibraryScheduler();
    const { startTempoScanScheduler } = await import("./lib/library/scans.ts");
    startTempoScanScheduler();
    const { mediaDownloads } = await import("./lib/media/downloads.ts");
    mediaDownloads.start();
  }
}
