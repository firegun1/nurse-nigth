import { getCurrentYearMonth } from "@/lib/date";
import { NightSettings, Nurse, RequestsMap, SavedScheduleSnapshot, YearMonth } from "@/lib/types";

const SETTINGS_KEY = "night_mvp_settings";
const NURSES_KEY = "night_mvp_nurses";
const REQUESTS_KEY = "night_mvp_requests";
const YEAR_MONTH_KEY = "night_mvp_year_month";
const SAVED_SCHEDULE_KEY = "night_mvp_saved_schedule";
const SAVED_SCHEDULE_ORIGINAL_KEY = "night_mvp_saved_schedule_original";
const LAST_GENERATED_SCHEDULE_KEY = "night_mvp_last_generated_schedule";

function readJson<T>(key: string): T | null {
  if (typeof window === "undefined") {
    return null;
  }
  const raw = window.localStorage.getItem(key);
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (_err) {
    return null;
  }
}

function writeJson<T>(key: string, value: T): void {
  if (typeof window === "undefined") {
    return;
  }
  window.localStorage.setItem(key, JSON.stringify(value));
}

function isNurseGroup(value: unknown): value is Nurse["group"] {
  return value === "CHARTING" || value === "ACTING" || value === "DAY_KEEP" || value === "NIGHT_KEEP";
}

function isNurseTeam(value: unknown): value is Nurse["team"] {
  return (
    value === "TEAM_1" ||
    value === "TEAM_2" ||
    value === "TEAM_3" ||
    value === "TEAM_4" ||
    value === "TEAM_5" ||
    value === "TEAM_6" ||
    value === "TEAM_7" ||
    value === "TEAM_8" ||
    value === "PRECEPTEE" ||
    value === "ETC" ||
    value === "MANAGEMENT"
  );
}

function parseOptionalNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

function parseOptionalDate(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? trimmed : undefined;
}

export function loadSettings(): NightSettings | null {
  return readJson<NightSettings>(SETTINGS_KEY);
}

export function saveSettings(settings: NightSettings): void {
  writeJson(SETTINGS_KEY, settings);
}

export function loadNurses(): Nurse[] | null {
  const raw = readJson<unknown>(NURSES_KEY);
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }
  const normalized: Nurse[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") {
      continue;
    }
    const record = item as Record<string, unknown>;
    if (!isNurseGroup(record.group)) {
      continue;
    }
    const fallbackSuffix = String(i + 1).padStart(2, "0");
    const id = typeof record.id === "string" && record.id.trim() ? record.id : `N${fallbackSuffix}`;
    const name =
      typeof record.name === "string" && record.name.trim() ? record.name : `간호사${fallbackSuffix}`;
    const canNight = typeof record.can_night === "boolean" ? record.can_night : true;
    const team = isNurseTeam(record.team) ? record.team : "ETC";
    const minNights = parseOptionalNumber(record.min_nights);
    const maxNights = parseOptionalNumber(record.max_nights);
    const hireDate = parseOptionalDate(record.hire_date);
    const precepteeId =
      typeof record.preceptee_id === "string" && record.preceptee_id.trim()
        ? record.preceptee_id.trim()
        : undefined;
    normalized.push({
      id,
      name,
      group: record.group,
      team,
      can_night: canNight,
      min_nights: minNights,
      max_nights: maxNights,
      hire_date: hireDate,
      preceptee_id: precepteeId
    });
  }
  if (normalized.length === 0) {
    return null;
  }
  return normalized;
}

export function saveNurses(nurses: Nurse[]): void {
  writeJson(NURSES_KEY, nurses);
}

export function loadRequests(): RequestsMap | null {
  return readJson<RequestsMap>(REQUESTS_KEY);
}

export function saveRequests(requests: RequestsMap): void {
  writeJson(REQUESTS_KEY, requests);
}

export function loadYearMonth(): YearMonth {
  return readJson<YearMonth>(YEAR_MONTH_KEY) ?? getCurrentYearMonth();
}

export function saveYearMonth(yearMonth: YearMonth): void {
  writeJson(YEAR_MONTH_KEY, yearMonth);
}

export function loadSavedScheduleSnapshot(): SavedScheduleSnapshot | null {
  const raw = readJson<unknown>(SAVED_SCHEDULE_KEY);
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.year !== "number" ||
    typeof record.month !== "number" ||
    typeof record.savedAt !== "string" ||
    !record.result ||
    typeof record.result !== "object" ||
    !record.lockedAssignments ||
    typeof record.lockedAssignments !== "object"
  ) {
    return null;
  }
  return record as SavedScheduleSnapshot;
}

export function saveSavedScheduleSnapshot(snapshot: SavedScheduleSnapshot): void {
  writeJson(SAVED_SCHEDULE_KEY, snapshot);
}

export function loadOriginalSavedScheduleSnapshot(): SavedScheduleSnapshot | null {
  const raw = readJson<unknown>(SAVED_SCHEDULE_ORIGINAL_KEY);
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.year !== "number" ||
    typeof record.month !== "number" ||
    typeof record.savedAt !== "string" ||
    !record.result ||
    typeof record.result !== "object" ||
    !record.lockedAssignments ||
    typeof record.lockedAssignments !== "object"
  ) {
    return null;
  }
  return record as SavedScheduleSnapshot;
}

export function saveOriginalSavedScheduleSnapshot(snapshot: SavedScheduleSnapshot): void {
  writeJson(SAVED_SCHEDULE_ORIGINAL_KEY, snapshot);
}

export function loadLastGeneratedScheduleSnapshot(): SavedScheduleSnapshot | null {
  const raw = readJson<unknown>(LAST_GENERATED_SCHEDULE_KEY);
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (
    typeof record.year !== "number" ||
    typeof record.month !== "number" ||
    typeof record.savedAt !== "string" ||
    !record.result ||
    typeof record.result !== "object" ||
    !record.lockedAssignments ||
    typeof record.lockedAssignments !== "object"
  ) {
    return null;
  }
  return record as SavedScheduleSnapshot;
}

export function saveLastGeneratedScheduleSnapshot(snapshot: SavedScheduleSnapshot): void {
  writeJson(LAST_GENERATED_SCHEDULE_KEY, snapshot);
}
