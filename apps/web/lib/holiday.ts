type HolidayEntry = {
  name: string;
  substitute: boolean;
};

export type HolidayMeta = {
  isWeekend: boolean;
  isPublicHoliday: boolean;
  isSubstituteHoliday: boolean;
  isHoliday: boolean;
  label: string;
};

const KR_TIME_NOON_HOUR = 12;

const holidayCache = new Map<number, Map<string, HolidayEntry>>();

function dateToKey(date: Date): string {
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function parseDateKey(dateKey: string): { year: number; month: number; day: number } {
  const [y, m, d] = dateKey.split("-").map((v) => Number(v));
  return { year: y, month: m, day: d };
}

function makeDate(year: number, month: number, day: number): Date {
  return new Date(year, month - 1, day, KR_TIME_NOON_HOUR, 0, 0, 0);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

function isWeekendDate(date: Date): boolean {
  const day = date.getDay();
  return day === 0 || day === 6;
}

function isWeekendByDateKey(dateKey: string): boolean {
  const { year, month, day } = parseDateKey(dateKey);
  return isWeekendDate(makeDate(year, month, day));
}

const chineseDateFormatter = new Intl.DateTimeFormat("en-u-ca-chinese", {
  month: "numeric",
  day: "numeric"
});

function getChineseMonthDay(date: Date): { month: string; day: number } {
  const parts = chineseDateFormatter.formatToParts(date);
  const month = parts.find((p) => p.type === "month")?.value ?? "";
  const day = Number(parts.find((p) => p.type === "day")?.value ?? "0");
  return { month, day };
}

function findSolarDateByLunar(year: number, lunarMonth: number, lunarDay: number): Date | null {
  const targetMonth = String(lunarMonth);
  for (let month = 1; month <= 12; month += 1) {
    const monthDays = new Date(year, month, 0).getDate();
    for (let day = 1; day <= monthDays; day += 1) {
      const solarDate = makeDate(year, month, day);
      const lunar = getChineseMonthDay(solarDate);
      if (lunar.month === targetMonth && lunar.day === lunarDay) {
        return solarDate;
      }
    }
  }
  return null;
}

function buildHolidayMap(year: number): Map<string, HolidayEntry> {
  const map = new Map<string, HolidayEntry>();
  const eventCountByDate = new Map<string, number>();

  const addHoliday = (date: Date, name: string, substitute: boolean = false) => {
    const key = dateToKey(date);
    if (!map.has(key)) {
      map.set(key, { name, substitute });
    } else if (!substitute && map.get(key)?.substitute) {
      map.set(key, { name, substitute: false });
    }
    eventCountByDate.set(key, (eventCountByDate.get(key) ?? 0) + 1);
  };

  const fixedHolidays = [
    { month: 1, day: 1, name: "신정", substitutable: false },
    { month: 3, day: 1, name: "삼일절", substitutable: true },
    { month: 5, day: 5, name: "어린이날", substitutable: true },
    { month: 6, day: 6, name: "현충일", substitutable: false },
    { month: 8, day: 15, name: "광복절", substitutable: true },
    { month: 10, day: 3, name: "개천절", substitutable: true },
    { month: 10, day: 9, name: "한글날", substitutable: true },
    { month: 12, day: 25, name: "성탄절", substitutable: true }
  ] as const;

  for (const holiday of fixedHolidays) {
    addHoliday(makeDate(year, holiday.month, holiday.day), holiday.name, false);
  }

  const seollal = findSolarDateByLunar(year, 1, 1);
  const buddha = findSolarDateByLunar(year, 4, 8);
  const chuseok = findSolarDateByLunar(year, 8, 15);

  const seollalRange: Date[] = [];
  if (seollal) {
    const before = addDays(seollal, -1);
    const dayOf = seollal;
    const after = addDays(seollal, 1);
    seollalRange.push(before, dayOf, after);
    addHoliday(before, "설날 연휴");
    addHoliday(dayOf, "설날");
    addHoliday(after, "설날 연휴");
  }

  if (buddha) {
    addHoliday(buddha, "부처님오신날");
  }

  const chuseokRange: Date[] = [];
  if (chuseok) {
    const before = addDays(chuseok, -1);
    const dayOf = chuseok;
    const after = addDays(chuseok, 1);
    chuseokRange.push(before, dayOf, after);
    addHoliday(before, "추석 연휴");
    addHoliday(dayOf, "추석");
    addHoliday(after, "추석 연휴");
  }

  const findNextSubstituteDate = (startDate: Date): Date => {
    let cursor = addDays(startDate, 1);
    while (true) {
      const key = dateToKey(cursor);
      if (!map.has(key) && !isWeekendDate(cursor)) {
        return cursor;
      }
      cursor = addDays(cursor, 1);
    }
  };

  const addSubstituteIfNeeded = (date: Date, reasonName: string) => {
    const key = dateToKey(date);
    const overlapsOtherHoliday = (eventCountByDate.get(key) ?? 0) > 1;
    if (isWeekendDate(date) || overlapsOtherHoliday) {
      const substituteDate = findNextSubstituteDate(date);
      const substituteKey = dateToKey(substituteDate);
      if (!map.has(substituteKey)) {
        map.set(substituteKey, { name: `${reasonName} 대체공휴일`, substitute: true });
      }
    }
  };

  // Single-day substitutable holidays.
  for (const holiday of fixedHolidays) {
    if (!holiday.substitutable) {
      continue;
    }
    addSubstituteIfNeeded(makeDate(year, holiday.month, holiday.day), holiday.name);
  }

  if (buddha) {
    addSubstituteIfNeeded(buddha, "부처님오신날");
  }

  // Seollal/Chuseok: if any day in range is weekend or overlaps, add a substitute day.
  const needsSeollalSubstitute =
    seollalRange.length > 0 &&
    seollalRange.some((day) => {
      const key = dateToKey(day);
      return isWeekendDate(day) || (eventCountByDate.get(key) ?? 0) > 1;
    });
  if (needsSeollalSubstitute) {
    const last = seollalRange[seollalRange.length - 1];
    const substituteDate = findNextSubstituteDate(last);
    const substituteKey = dateToKey(substituteDate);
    if (!map.has(substituteKey)) {
      map.set(substituteKey, { name: "설날 대체공휴일", substitute: true });
    }
  }

  const needsChuseokSubstitute =
    chuseokRange.length > 0 &&
    chuseokRange.some((day) => {
      const key = dateToKey(day);
      return isWeekendDate(day) || (eventCountByDate.get(key) ?? 0) > 1;
    });
  if (needsChuseokSubstitute) {
    const last = chuseokRange[chuseokRange.length - 1];
    const substituteDate = findNextSubstituteDate(last);
    const substituteKey = dateToKey(substituteDate);
    if (!map.has(substituteKey)) {
      map.set(substituteKey, { name: "추석 대체공휴일", substitute: true });
    }
  }

  return map;
}

function getHolidayMap(year: number): Map<string, HolidayEntry> {
  const cached = holidayCache.get(year);
  if (cached) {
    return cached;
  }
  const map = buildHolidayMap(year);
  holidayCache.set(year, map);
  return map;
}

export function getHolidayMetaByDateKey(dateKey: string): HolidayMeta {
  const { year } = parseDateKey(dateKey);
  const holidayMap = getHolidayMap(year);
  const holidayEntry = holidayMap.get(dateKey);
  const isWeekend = isWeekendByDateKey(dateKey);
  const isPublicHoliday = Boolean(holidayEntry);
  const isSubstituteHoliday = Boolean(holidayEntry?.substitute);
  const labelParts: string[] = [];
  if (isWeekend) {
    labelParts.push("주말");
  }
  if (holidayEntry) {
    labelParts.push(holidayEntry.name);
  }
  return {
    isWeekend,
    isPublicHoliday,
    isSubstituteHoliday,
    isHoliday: isWeekend || isPublicHoliday,
    label: labelParts.join(" / ")
  };
}
