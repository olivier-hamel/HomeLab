import { type CalendarEvent } from "./events.ts";
import { isOccurrenceDate } from "./occurrences.ts";

const DAY = 86_400_000, MINUTE = 60_000;
const civil = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function localMoment(value: Date) {
  const parts = civil.formatToParts(value);
  const get = (key: string) => parts.find(part => part.type === key)!.value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, time: `${get("hour")}:${get("minute")}` };
}
function shift(date: string, days: number) { return new Date(Date.parse(`${date}T12:00:00Z`) + days * DAY).toISOString().slice(0, 10); }

// Try both offsets around a civil day. Fall's repeated hour uses the first
// occurrence; a nonexistent spring time moves forward by the DST gap.
export function torontoInstant(date: string, time: string) {
  const wall = Date.parse(`${date}T${time}:00Z`);
  const offsets = new Set([-DAY, DAY].map(delta => {
    const instant = wall + delta, local = localMoment(new Date(instant));
    return Date.parse(`${local.date}T${local.time}:00Z`) - instant;
  }));
  const candidates = [...offsets].map(offset => wall - offset).sort((a, b) => a - b);
  return candidates.find(value => {
    const local = localMoment(new Date(value)); return local.date === date && local.time === time;
  }) ?? candidates.find(value => {
    const local = localMoment(new Date(value)); return `${local.date}T${local.time}` > `${date}T${time}`;
  })!;
}

type Occurrence = CalendarEvent & { occurrenceDate: string };
export function notificationOccurrences(events: CalendarEvent[], start: string, end: string): Occurrence[] {
  const result: Occurrence[] = [];
  for (const event of events) {
    if (event.kind === "task" && !event.deadline) continue;
    const duration = Math.round((Date.parse(`${event.endDate}T12:00:00Z`) - Date.parse(`${event.date}T12:00:00Z`)) / DAY);
    const first = event.recurrence ? [event.date, shift(start, -duration)].sort().at(-1)! : event.date;
    const last = event.recurrence ? end : event.date;
    if (first > end || shift(last, duration) < start) continue;
    for (let date = first; date <= last; date = shift(date, 1)) {
      if (!isOccurrenceDate(event, date)) continue;
      const endDate = shift(date, duration);
      if (endDate < start || !event.allDay && event.kind !== "task" && endDate === start && event.endTime === "00:00") continue;
      const completed = event.recurrence ? !!event.completedOccurrences?.[date] : event.completed;
      if (event.kind === "task" && completed) continue;
      result.push({ ...event, date, endDate, occurrenceDate: date });
    }
  }
  return result.sort((a, b) => (a.startTime || "").localeCompare(b.startTime || "") || a.title.localeCompare(b.title, "fr"));
}

export type NtfyNotification = { title: string; message: string; tags: string[]; itemKey?: string };
export type PlannedNotification = { key: string; messages: NtfyNotification[] };
function line(row: Occurrence, today: string) {
  const time = row.allDay ? row.kind === "task" ? "Sans heure" : "Toute la journée" : row.date < today ? "En cours" : row.startTime!;
  return `• ${time} — ${row.kind === "task" ? "Tâche : " : ""}${row.title}${row.context ? ` (${row.context.name})` : ""}`;
}
export function planNotifications(events: CalendarEvent[], now: Date, reminderMinutes = 60): PlannedNotification[] {
  const local = localMoment(now), messages: PlannedNotification[] = [];
  if (local.time >= "07:00") {
    const rows = notificationOccurrences(events, local.date, local.date);
    const label = new Intl.DateTimeFormat("fr-CA", { timeZone: "America/Toronto", weekday: "long", day: "numeric", month: "long" }).format(now);
    messages.push({ key: `summary:${local.date}`, messages: rows.length ? rows.map(row => ({
      itemKey: `${row.id}:${row.occurrenceDate}`, title: `Tempo — Aujourd’hui : ${row.title}`, tags: [row.kind === "task" ? "memo" : "calendar"],
      message: `${label}\n${line(row, local.date)}`,
    })) : [{ title: "Tempo — Ta journée", tags: ["calendar"], message: `Aucun événement ni tâche à échéance aujourd’hui (${label}).` }] });
  }
  const ahead = localMoment(new Date(now.getTime() + reminderMinutes * MINUTE));
  for (const row of notificationOccurrences(events, local.date, ahead.date)) {
    if (row.allDay || !row.startTime) continue;
    const start = torontoInstant(row.date, row.startTime), due = start - reminderMinutes * MINUTE;
    // Retry a short outage, but never flood the phone with obsolete reminders.
    if (due > now.getTime() || due < now.getTime() - 10 * MINUTE || start <= now.getTime()) continue;
    const remaining = Math.ceil((start - now.getTime()) / MINUTE);
    messages.push({ key: `reminder:${row.id}:${row.occurrenceDate}:${row.startTime}`, messages: [{ tags: ["alarm_clock"],
      title: row.kind === "task" ? "Tempo — Tâche à terminer" : "Tempo — Rappel",
      message: `${row.title}\n${row.kind === "task" ? "Échéance" : "Début"} à ${row.startTime} (${row.date}), dans ${remaining === 60 ? "1 h" : `${remaining} min`}.${row.context ? `\n${row.context.name}` : ""}` }] });
  }
  return messages;
}
