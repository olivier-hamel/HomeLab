import { MediaError } from "../media/core.ts";
import type { MoodleCourse } from "./client.ts";

export function currentSemester(now = new Date()) {
  const local = torontoCivil(now);
  const month = Number(local.date.slice(5, 7));
  return `${month >= 8 ? "A" : month >= 5 ? "E" : "H"}${local.date.slice(2, 4)}`;
}
export function semesterWindow(semester: string) {
  const match = /^([HEA])(\d{2})$/.exec(semester);
  if (!match) throw new MediaError("semester", "Configure la session au format H26, E26 ou A26.", 503);
  const year = 2000 + Number(match[2]), season = match[1];
  const start = `${year}-${season === "H" ? "01" : season === "E" ? "05" : "08"}-01`;
  const end = season === "A" ? `${year + 1}-01-01` : `${year}-${season === "H" ? "05" : "08"}-01`;
  // Generous UTC boundaries; exact Toronto dates are filtered below.
  return { start, end, timeStart: Date.parse(`${start}T00:00:00Z`) / 1000, timeEnd: Date.parse(`${end}T12:00:00Z`) / 1000 };
}
export function currentCourses(courses: MoodleCourse[], semester: string) {
  semesterWindow(semester);
  const season = semester[0], year = `20${semester.slice(1)}`, number = { H: 1, E: 2, A: 3 }[season as "H" | "E" | "A"];
  const name = { H: "Hiver", E: "(?:Été|Eté|Ete)", A: "Automne" }[season as "H" | "E" | "A"];
  const pattern = new RegExp(`(?:\\b${year}${number}\\b|\\b${season}${year}\\b|\\b${semester}\\b|${name}\\s+${year}\\b)`, "i");
  return courses.filter(course => pattern.test(`${course.shortname} ${course.fullname}`));
}
export function torontoCivil(value: string | Date) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(value));
  const part = (key: string) => parts.find(item => item.type === key)!.value;
  return { date: `${part("year")}-${part("month")}-${part("day")}`, time: `${part("hour")}:${part("minute")}` };
}
