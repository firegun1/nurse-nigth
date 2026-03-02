import { YearMonth } from "@/lib/types";

const WEEKDAY_KO_SHORT = ["일", "월", "화", "수", "목", "금", "토"] as const;

export function getDaysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate();
}

export function dayToDateKey(year: number, month: number, day: number): string {
  const mm = String(month).padStart(2, "0");
  const dd = String(day).padStart(2, "0");
  return `${year}-${mm}-${dd}`;
}

export function getDateKeys(year: number, month: number): string[] {
  const days = getDaysInMonth(year, month);
  return Array.from({ length: days }, (_, i) => dayToDateKey(year, month, i + 1));
}

export function getWeekdayKoByDateKey(dateKey: string): string {
  const [year, month, day] = dateKey.split("-").map((value) => Number(value));
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  return WEEKDAY_KO_SHORT[date.getDay()];
}

export function getCurrentYearMonth(): YearMonth {
  const now = new Date();
  return {
    year: now.getFullYear(),
    month: now.getMonth() + 1
  };
}
