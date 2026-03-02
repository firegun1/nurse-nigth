"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { getDateKeys, getCurrentYearMonth } from "@/lib/date";
import { getHolidayMetaByDateKey } from "@/lib/holiday";
import {
  applyAutoDayOnlyRequests,
  applySettingsDefaults,
  createAutoNurses,
  defaultSettings,
  isDayOnlyNurse,
  nurseTeamLabel,
  normalizeSpecialNurses
} from "@/lib/sample";
import {
  loadNurses,
  loadRequests,
  loadSettings,
  loadYearMonth,
  saveNurses,
  saveRequests,
  saveSettings,
  saveYearMonth
} from "@/lib/storage";
import { NightSettings, Nurse, RequestsMap, YearMonth } from "@/lib/types";

const PRECEPT_RELATION_SET = new Set<string>(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"]);

type RemainingRow = {
  nurseId: string;
  nurseName: string;
  team: Nurse["team"];
  leaveHDays: number;
  leaveOtherDays: number;
  leaveDays: number;
  requestedOffDays: number;
  naDays: number;
  eduTrainDutyDays: number;
  annualLeaveVDays: number;
  publicDutyDays: number;
  educationDays: number;
  halfDays: number;
  remainingWorkDays: number;
};

type ManpowerReport = {
  status: "OK" | "WARNING";
  summary: string;
  meetsRequiredNight: boolean;
  nightCoveragePct: number;
  nightCapacityGap: number;
  requiredNightMin: number;
  requiredNightMax: number;
  remainingWorkAll: number;
  remainingWorkNightEligible: number;
  possibleNightByMax: number;
  forcedNightByMin: number;
  requiredChartingMin: number;
  requiredActingMin: number;
  chartingPossibleByMax: number;
  actingPossibleByMax: number;
  nightKeepPossibleByRule: number;
  nightKeepCount: number;
  utilizationMinByEligiblePct: number;
  quickActions: string[];
  issues: string[];
  suggestions: string[];
};

type ShiftCode = "D" | "E" | "N";
type DailyShiftTarget = { D: number; E: number; N: number };
type DayType = "weekday" | "weekend";
type DayTypeShiftTargets = Record<DayType, DailyShiftTarget>;

const SHIFT_CODES: ShiftCode[] = ["D", "E", "N"];
const WEEKDAY_KO = ["일", "월", "화", "수", "목", "금", "토"] as const;
const DEFAULT_DAY_TYPE_SHIFT_TARGETS: DayTypeShiftTargets = {
  weekday: { D: 8, E: 7, N: 6 },
  weekend: { D: 7, E: 7, N: 7 }
};

function normalizeRange(range: [number, number]): [number, number] {
  const left = Number.isFinite(range[0]) ? Math.max(0, Math.floor(range[0])) : 0;
  const right = Number.isFinite(range[1]) ? Math.max(0, Math.floor(range[1])) : 0;
  return left <= right ? [left, right] : [right, left];
}

function parseNightTargetInput(value: string | undefined): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  return Math.max(0, Math.floor(parsed));
}

function isSundayByDateKey(dateKey: string): boolean {
  return new Date(`${dateKey}T12:00:00`).getDay() === 0;
}

function isSundayOrPublicHolidayByDateKey(dateKey: string): boolean {
  const holidayMeta = getHolidayMetaByDateKey(dateKey);
  return isSundayByDateKey(dateKey) || holidayMeta.isPublicHoliday;
}

function isWeekendOrHolidayByDateKey(dateKey: string): boolean {
  return getHolidayMetaByDateKey(dateKey).isHoliday;
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return Math.max(0, Math.floor(fallback));
  return Math.max(0, Math.floor(parsed));
}

function weekdayIndexFromDateKey(dateKey: string): number {
  return new Date(`${dateKey}T12:00:00`).getDay();
}

function weekdayLabelFromDateKey(dateKey: string): string {
  return WEEKDAY_KO[weekdayIndexFromDateKey(dateKey)] ?? "";
}

function resolveDayTypeShiftTargets(settings: NightSettings): DayTypeShiftTargets {
  const raw = settings.day_type_shift_targets;
  return {
    weekday: {
      D: toNonNegativeInt(raw?.weekday?.D, DEFAULT_DAY_TYPE_SHIFT_TARGETS.weekday.D),
      E: toNonNegativeInt(raw?.weekday?.E, DEFAULT_DAY_TYPE_SHIFT_TARGETS.weekday.E),
      N: toNonNegativeInt(raw?.weekday?.N, DEFAULT_DAY_TYPE_SHIFT_TARGETS.weekday.N)
    },
    weekend: {
      D: toNonNegativeInt(raw?.weekend?.D, DEFAULT_DAY_TYPE_SHIFT_TARGETS.weekend.D),
      E: toNonNegativeInt(raw?.weekend?.E, DEFAULT_DAY_TYPE_SHIFT_TARGETS.weekend.E),
      N: toNonNegativeInt(raw?.weekend?.N, DEFAULT_DAY_TYPE_SHIFT_TARGETS.weekend.N)
    }
  };
}

function buildDailyShiftTargetsFromDayType(dateKeys: string[], settings: NightSettings): Record<string, DailyShiftTarget> {
  const dayTypeTargets = resolveDayTypeShiftTargets(settings);
  const byDate: Record<string, DailyShiftTarget> = {};
  for (const dateKey of dateKeys) {
    const dayType: DayType = isWeekendOrHolidayByDateKey(dateKey) ? "weekend" : "weekday";
    const target = dayTypeTargets[dayType];
    byDate[dateKey] = { D: target.D, E: target.E, N: target.N };
  }
  return byDate;
}

function buildNightRangeMetaFromDailyTargets(
  dateKeys: string[],
  dailyTargetsByDate: Record<string, DailyShiftTarget>
): { minN: number; maxN: number; sundayHolidayMax: number } {
  const nValues = dateKeys.map((dateKey) => toNonNegativeInt(dailyTargetsByDate[dateKey]?.N, 0));
  const minN = nValues.length ? Math.min(...nValues) : 0;
  const maxN = nValues.length ? Math.max(...nValues) : 0;
  const sundayHolidayMax = dateKeys.reduce((acc, dateKey, index) => {
    if (!isSundayOrPublicHolidayByDateKey(dateKey)) {
      return acc;
    }
    return Math.max(acc, nValues[index] ?? 0);
  }, 0);
  return { minN, maxN, sundayHolidayMax };
}

function buildDefaultDailyShiftTargetForDateKey(dateKey: string, settings: NightSettings): DailyShiftTarget {
  const dayTypeTargets = resolveDayTypeShiftTargets(settings);
  const dayType: DayType = isWeekendOrHolidayByDateKey(dateKey) ? "weekend" : "weekday";
  const target = dayTypeTargets[dayType];
  return {
    D: target.D,
    E: target.E,
    N: target.N
  };
}

function formatNurseNo(index: number): string {
  return String(index + 1).padStart(2, "0");
}

function preceptRelationLabel(value?: string): string {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (!normalized) {
    return "-";
  }
  return PRECEPT_RELATION_SET.has(normalized) ? normalized : "-";
}

function normalizePreceptRelation(value?: string): string | undefined {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (!normalized) {
    return undefined;
  }
  return PRECEPT_RELATION_SET.has(normalized) ? normalized : undefined;
}

function isSyncedPrecepteeGhost(nurse: Nurse, settings: NightSettings): boolean {
  return (
    settings.enable_precept_relation_sync === true &&
    nurse.team === "PRECEPTEE" &&
    normalizePreceptRelation(nurse.preceptee_id) !== undefined
  );
}

function buildInitialNightTargetInputs(
  nurses: Nurse[],
  settings: NightSettings
): Record<string, string> {
  const initial: Record<string, string> = {};
  const nightKeepWork = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
  for (const nurse of nurses) {
    if (!nurse.can_night || isDayOnlyNurse(nurse)) {
      initial[nurse.id] = "0";
      continue;
    }
    if (isSyncedPrecepteeGhost(nurse, settings)) {
      initial[nurse.id] = "0";
      continue;
    }
    if (nurse.group === "NIGHT_KEEP") {
      initial[nurse.id] = String(nightKeepWork);
      continue;
    }
    if (
      nurse.min_nights !== undefined &&
      nurse.max_nights !== undefined &&
      nurse.min_nights === nurse.max_nights
    ) {
      initial[nurse.id] = String(Math.max(0, Math.floor(nurse.min_nights)));
      continue;
    }
    initial[nurse.id] = "";
  }
  return initial;
}

function applyNightTargetsToNurses(
  nurses: Nurse[],
  settings: NightSettings,
  nightTargetInputs: Record<string, string>
): Nurse[] {
  const nightKeepWork = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
  return nurses.map((nurse) => {
    if (!nurse.can_night || isDayOnlyNurse(nurse)) {
      return { ...nurse, min_nights: 0, max_nights: 0 };
    }
    if (isSyncedPrecepteeGhost(nurse, settings)) {
      // Ghost preceptee follows mentor by solver sync; do not hard-fix its own min/max target.
      return { ...nurse, min_nights: undefined, max_nights: undefined };
    }
    if (nurse.group === "NIGHT_KEEP") {
      return { ...nurse, min_nights: nightKeepWork, max_nights: nightKeepWork };
    }
    const parsedTarget = parseNightTargetInput(nightTargetInputs[nurse.id]);
    if (parsedTarget === undefined) {
      return nurse;
    }
    return { ...nurse, min_nights: parsedTarget, max_nights: parsedTarget };
  });
}

function buildResolvedNightTargetInputs(
  nurses: Nurse[],
  settings: NightSettings,
  nightTargetInputs: Record<string, string>
): Record<string, string> {
  const resolved: Record<string, string> = {};
  const nightKeepWork = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
  for (const nurse of nurses) {
    if (!nurse.can_night || isDayOnlyNurse(nurse)) {
      resolved[nurse.id] = "0";
      continue;
    }
    if (isSyncedPrecepteeGhost(nurse, settings)) {
      resolved[nurse.id] = "0";
      continue;
    }
    if (nurse.group === "NIGHT_KEEP") {
      resolved[nurse.id] = String(nightKeepWork);
      continue;
    }
    const parsedTarget = parseNightTargetInput(nightTargetInputs[nurse.id]);
    if (parsedTarget !== undefined) {
      resolved[nurse.id] = String(parsedTarget);
      continue;
    }
    if (
      nurse.min_nights !== undefined &&
      nurse.max_nights !== undefined &&
      nurse.min_nights === nurse.max_nights
    ) {
      resolved[nurse.id] = String(Math.max(0, Math.floor(nurse.min_nights)));
      continue;
    }
    resolved[nurse.id] = "0";
  }
  return resolved;
}

function buildAutoNightTargetInputs(
  nurses: Nurse[],
  settings: NightSettings,
  remainingRows: RemainingRow[],
  requiredNightManpower: number
): { inputs: Record<string, string>; assignedTotal: number; shortage: number; overflow: number } {
  const inputs: Record<string, string> = {};
  const team1Min = Math.max(0, Math.floor(settings.team1_night_work_days_min));
  const team1Max = Math.max(0, Math.floor(settings.team1_night_work_days_max));
  const generalMin = Math.max(0, Math.floor(settings.min_nights));
  const generalMax = Math.max(0, Math.floor(settings.max_nights));
  const nightKeepWork = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
  const syncByPreceptRelation = settings.enable_precept_relation_sync === true;
  const adjustableUnits: Array<{ memberIds: string[]; current: number; high: number; orderIndex: number }> = [];
  const singleCandidates = new Map<string, { nurseId: string; low: number; high: number; orderIndex: number }>();
  const mentorCandidatesByRelation = new Map<string, string[]>();
  const ghostCandidatesByRelation = new Map<string, string[]>();
  let assignedTotal = 0;

  const assignSingle = (candidate: { nurseId: string; low: number; high: number; orderIndex: number }) => {
    inputs[candidate.nurseId] = String(candidate.low);
    assignedTotal += candidate.low;
    if (candidate.high > candidate.low) {
      adjustableUnits.push({
        memberIds: [candidate.nurseId],
        current: candidate.low,
        high: candidate.high,
        orderIndex: candidate.orderIndex
      });
    }
  };

  for (let index = 0; index < nurses.length; index += 1) {
    const nurse = nurses[index];
    const remainingWorkDays = Math.max(0, Math.floor(remainingRows[index]?.remainingWorkDays ?? 0));

    if (!nurse.can_night || isDayOnlyNurse(nurse)) {
      inputs[nurse.id] = "0";
      continue;
    }
    if (isSyncedPrecepteeGhost(nurse, settings)) {
      inputs[nurse.id] = "0";
      continue;
    }

    if (nurse.group === "NIGHT_KEEP") {
      const fixed = Math.min(nightKeepWork, remainingWorkDays);
      inputs[nurse.id] = String(fixed);
      assignedTotal += fixed;
      continue;
    }

    let low = generalMin;
    let high = generalMax;
    if (settings.enable_team1_night_work_days && nurse.team === "TEAM_1") {
      low = Math.min(team1Min, team1Max);
      high = Math.max(team1Min, team1Max);
    }

    low = Math.min(low, remainingWorkDays);
    high = Math.min(Math.max(low, high), remainingWorkDays);
    singleCandidates.set(nurse.id, { nurseId: nurse.id, low, high, orderIndex: index });
    if (syncByPreceptRelation) {
      const relation = normalizePreceptRelation(nurse.preceptee_id);
      if (relation) {
        if (nurse.team === "PRECEPTEE") {
          const ghosts = ghostCandidatesByRelation.get(relation) ?? [];
          ghosts.push(nurse.id);
          ghostCandidatesByRelation.set(relation, ghosts);
        } else {
          const mentors = mentorCandidatesByRelation.get(relation) ?? [];
          mentors.push(nurse.id);
          mentorCandidatesByRelation.set(relation, mentors);
        }
      }
    }
  }

  const consumedIds = new Set<string>();
  if (syncByPreceptRelation) {
    for (const [relation, ghostIds] of ghostCandidatesByRelation.entries()) {
      if (ghostIds.length === 0) {
        continue;
      }
      const mentorIds = mentorCandidatesByRelation.get(relation) ?? [];
      if (mentorIds.length === 0) {
        continue;
      }
      const mentorId =
        [...mentorIds].sort(
          (left, right) =>
            (singleCandidates.get(left)?.orderIndex ?? Number.MAX_SAFE_INTEGER) -
            (singleCandidates.get(right)?.orderIndex ?? Number.MAX_SAFE_INTEGER)
        )[0] ?? "";
      const mentorCandidate = singleCandidates.get(mentorId);
      if (!mentorCandidate) {
        continue;
      }
      const members = [mentorCandidate];
      for (const ghostId of ghostIds) {
        const ghostCandidate = singleCandidates.get(ghostId);
        if (ghostCandidate) {
          members.push(ghostCandidate);
        }
      }
      if (members.length < 2) {
        continue;
      }

      const sharedLow = Math.max(...members.map((member) => member.low));
      const sharedHigh = Math.min(...members.map((member) => member.high));
      if (sharedLow > sharedHigh) {
        // Fallback: assign individually if shared ghost range is impossible.
        for (const member of members) {
          if (consumedIds.has(member.nurseId)) continue;
          assignSingle(member);
          consumedIds.add(member.nurseId);
        }
        continue;
      }

      for (const member of members) {
        inputs[member.nurseId] = String(sharedLow);
        consumedIds.add(member.nurseId);
      }
      assignedTotal += sharedLow * members.length;
      if (sharedHigh > sharedLow) {
        adjustableUnits.push({
          memberIds: members.map((member) => member.nurseId),
          current: sharedLow,
          high: sharedHigh,
          orderIndex: Math.min(...members.map((member) => member.orderIndex))
        });
      }
    }
  }

  for (const candidate of singleCandidates.values()) {
    if (consumedIds.has(candidate.nurseId)) {
      continue;
    }
    assignSingle(candidate);
    consumedIds.add(candidate.nurseId);
  }

  let need = requiredNightManpower - assignedTotal;
  if (need > 0 && adjustableUnits.length > 0) {
    const units = [...adjustableUnits].sort((left, right) => {
      if (left.orderIndex !== right.orderIndex) {
        return left.orderIndex - right.orderIndex;
      }
      return left.memberIds[0].localeCompare(right.memberIds[0]);
    });
    while (need > 0) {
      let progressed = false;
      for (const unit of units) {
        if (unit.current >= unit.high) {
          continue;
        }
        const step = unit.memberIds.length;
        if (step > need) {
          continue;
        }
        unit.current += 1;
        for (const memberId of unit.memberIds) {
          inputs[memberId] = String(unit.current);
        }
        assignedTotal += step;
        need -= step;
        progressed = true;
        if (need <= 0) {
          break;
        }
      }
      if (need <= 0) {
        break;
      }
      if (progressed) {
        continue;
      }
      const fallback = units.find((unit) => unit.current < unit.high);
      if (!fallback) {
        break;
      }
      fallback.current += 1;
      for (const memberId of fallback.memberIds) {
        inputs[memberId] = String(fallback.current);
      }
      const step = fallback.memberIds.length;
      assignedTotal += step;
      need -= step;
    }
  }

  const shortage = Math.max(0, requiredNightManpower - assignedTotal);
  const overflow = Math.max(0, assignedTotal - requiredNightManpower);
  return { inputs, assignedTotal, shortage, overflow };
}

function buildAutoWorkTargetInputsForShift(
  shiftCode: "D" | "E",
  nurses: Nurse[],
  settings: NightSettings,
  remainingRows: RemainingRow[],
  requiredManpower: number,
  nightTargetInputs: Record<string, string>,
  priorAssignedInputs?: Record<string, string>
): { inputs: Record<string, string>; assignedTotal: number; shortage: number; overflow: number } {
  const inputs: Record<string, string> = {};
  const minShift = Math.max(
    0,
    Math.floor(shiftCode === "D" ? settings.min_day_shifts : settings.min_evening_shifts)
  );
  const maxShift = Math.max(
    0,
    Math.floor(shiftCode === "D" ? settings.max_day_shifts : settings.max_evening_shifts)
  );
  const adjustableUnits: Array<{ nurseId: string; current: number; high: number; orderIndex: number }> = [];
  let assignedTotal = 0;

  for (let index = 0; index < nurses.length; index += 1) {
    const nurse = nurses[index];
    const remainingWorkDays = Math.max(0, Math.floor(remainingRows[index]?.remainingWorkDays ?? 0));
    const assignedN = toNonNegativeInt(parseNightTargetInput(nightTargetInputs[nurse.id]), 0);
    const priorAssigned = toNonNegativeInt(parseNightTargetInput(priorAssignedInputs?.[nurse.id]), 0);
    const capacity = Math.max(0, remainingWorkDays - assignedN - priorAssigned);
    if (nurse.group === "NIGHT_KEEP") {
      inputs[nurse.id] = "0";
      continue;
    }
    const low = Math.min(minShift, capacity);
    const high = Math.min(Math.max(low, maxShift), capacity);
    inputs[nurse.id] = String(low);
    assignedTotal += low;
    if (high > low) {
      adjustableUnits.push({
        nurseId: nurse.id,
        current: low,
        high,
        orderIndex: index
      });
    }
  }

  let need = requiredManpower - assignedTotal;
  if (need > 0 && adjustableUnits.length > 0) {
    const units = [...adjustableUnits].sort((left, right) => left.orderIndex - right.orderIndex);
    while (need > 0) {
      let progressed = false;
      for (const unit of units) {
        if (unit.current >= unit.high) {
          continue;
        }
        unit.current += 1;
        inputs[unit.nurseId] = String(unit.current);
        assignedTotal += 1;
        need -= 1;
        progressed = true;
        if (need <= 0) {
          break;
        }
      }
      if (!progressed) {
        break;
      }
    }
  }

  const shortage = Math.max(0, requiredManpower - assignedTotal);
  const overflow = Math.max(0, assignedTotal - requiredManpower);
  return { inputs, assignedTotal, shortage, overflow };
}

function nightRangeForNurse(nurse: Nurse, settings: NightSettings): { min: number; max: number } {
  if (!nurse.can_night || isDayOnlyNurse(nurse)) {
    return { min: 0, max: 0 };
  }
  if (nurse.group === "NIGHT_KEEP") {
    const work = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
    return { min: work, max: work };
  }
  const hasPersonalRange = nurse.min_nights !== undefined || nurse.max_nights !== undefined;
  if (hasPersonalRange) {
    const rawMin = Math.max(0, Math.floor(nurse.min_nights ?? settings.min_nights));
    const rawMax = Math.max(0, Math.floor(nurse.max_nights ?? settings.max_nights));
    return { min: Math.min(rawMin, rawMax), max: Math.max(rawMin, rawMax) };
  }
  if (settings.enable_team1_night_work_days && nurse.team === "TEAM_1") {
    const minWork = Math.max(0, Math.floor(settings.team1_night_work_days_min));
    const maxWork = Math.max(0, Math.floor(settings.team1_night_work_days_max));
    return { min: Math.min(minWork, maxWork), max: Math.max(minWork, maxWork) };
  }
  const rawMin = Math.max(0, Math.floor(nurse.min_nights ?? settings.min_nights));
  const rawMax = Math.max(0, Math.floor(nurse.max_nights ?? settings.max_nights));
  return { min: Math.min(rawMin, rawMax), max: Math.max(rawMin, rawMax) };
}

function computeNightKeepOffQuota(dayCount: number, nightKeepWorkDays: number): number {
  const safeDays = Math.max(0, Math.floor(dayCount));
  const safeWork = Math.max(0, Math.floor(nightKeepWorkDays));
  return Math.max(0, safeDays - safeWork);
}

function offQuotaForNurse(nurse: Nurse, settings: NightSettings, dayCount: number): number {
  if (nurse.group === "NIGHT_KEEP") {
    return computeNightKeepOffQuota(dayCount, settings.night_keep_work_days_per_nurse);
  }
  return Math.max(0, Math.floor(settings.off_quota_per_nurse));
}

const prevLastNightOptions: Array<{ value: string; label: string }> = [
  { value: "", label: "빈칸" },
  { value: "-1", label: "-1" },
  { value: "-2", label: "-2" },
  { value: "-3", label: "-3" },
  { value: "-4", label: "-4" },
  { value: "-5", label: "-5" }
];

const samplePrevLastNightDayByOrder: string[] = [
  "-4",
  "",
  "",
  "-1",
  "-3",
  "-3",
  "",
  "-1",
  "",
  "-3",
  "",
  "",
  "",
  "",
  "",
  "-1",
  "-5",
  "-1",
  "-4",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "",
  "-4",
  "",
  "-3",
  "",
  "",
  "-1",
  "",
  "-1",
  "",
  "",
  "-3",
  "",
  "-1"
];

function buildSamplePrevLastNightDayByNurse(nurses: Nurse[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (let index = 0; index < nurses.length; index += 1) {
    const nurse = nurses[index];
    if (!nurse.can_night || isDayOnlyNurse(nurse)) {
      map[nurse.id] = "";
      continue;
    }
    const value = samplePrevLastNightDayByOrder[index] ?? "";
    if (value === "-1" || value === "-2" || value === "-3" || value === "-4" || value === "-5") {
      map[nurse.id] = value;
    } else {
      map[nurse.id] = "";
    }
  }
  return map;
}

function groupLabel(group: Nurse["group"]): string {
  if (group === "CHARTING") {
    return "차팅";
  }
  if (group === "ACTING") {
    return "액팅";
  }
  if (group === "DAY_KEEP") {
    return "주간킵";
  }
  return "나이트킵";
}

export default function SettingsPage() {
  const router = useRouter();
  const [settings, setSettings] = useState<NightSettings>(defaultSettings);
  const [yearMonth, setYearMonth] = useState<YearMonth>(getCurrentYearMonth());
  const [requests, setRequests] = useState<RequestsMap>({});
  const [nurses, setNurses] = useState<Nurse[]>([]);
  const [nightTargetInputs, setNightTargetInputs] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string>("");
  const [report, setReport] = useState<ManpowerReport | null>(null);

  const staffCounts = useMemo(
    () => ({
      total: nurses.length,
      charting: nurses.filter((nurse) => nurse.group === "CHARTING").length,
      acting: nurses.filter((nurse) => nurse.group === "ACTING").length
    }),
    [nurses]
  );

  useEffect(() => {
    const storedSettings = loadSettings();
    const loadedSettings = applySettingsDefaults(storedSettings);
    const loadedYearMonth = loadYearMonth();
    const parsedTotal = Number(loadedSettings.total_nurses);
    const parsedCharting = Number(loadedSettings.charting_count);
    const parsedActing = Number(loadedSettings.acting_count);
    const safeTotal = Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.floor(parsedTotal) : 40;
    const safeCharting =
      Number.isFinite(parsedCharting) && parsedCharting >= 0 ? Math.floor(parsedCharting) : 14;
    const safeActing = Number.isFinite(parsedActing) && parsedActing >= 0 ? Math.floor(parsedActing) : 24;
    const storedNurses = loadNurses();
    const baseNurses = storedNurses ?? createAutoNurses(safeTotal, safeCharting, safeActing);
    const loadedNurses = normalizeSpecialNurses(baseNurses);
    const baseRequests = loadRequests() ?? {};
    const loadedRequests = applyAutoDayOnlyRequests(
      baseRequests,
      loadedNurses,
      loadedYearMonth.year,
      loadedYearMonth.month
    );

    if (!storedNurses || loadedNurses !== baseNurses) {
      saveNurses(loadedNurses);
    }
    const loadedSettingsWithStaff: NightSettings = {
      ...loadedSettings,
      enable_team1_night_work_days: false,
      forbid_night_on_requested_off_day: true,
      total_nurses: loadedNurses.length,
      charting_count: loadedNurses.filter((nurse) => nurse.group === "CHARTING").length,
      acting_count: loadedNurses.filter((nurse) => nurse.group === "ACTING").length,
      night_keep_off_quota_per_nurse: computeNightKeepOffQuota(
        getDateKeys(loadedYearMonth.year, loadedYearMonth.month).length,
        loadedSettings.night_keep_work_days_per_nurse
      )
    };

    if (
      !storedSettings ||
      loadedSettings.total_nurses !== loadedSettingsWithStaff.total_nurses ||
      loadedSettings.charting_count !== loadedSettingsWithStaff.charting_count ||
      loadedSettings.acting_count !== loadedSettingsWithStaff.acting_count
    ) {
      saveSettings(loadedSettingsWithStaff);
    }
    if (loadedRequests !== baseRequests) {
      saveRequests(loadedRequests);
    }

    setSettings(loadedSettingsWithStaff);
    setYearMonth(loadedYearMonth);
    setNurses(loadedNurses);
    setRequests(loadedRequests);
    setNightTargetInputs(buildInitialNightTargetInputs(loadedNurses, loadedSettingsWithStaff));
  }, []);

  const dateKeys = useMemo(
    () => getDateKeys(yearMonth.year, yearMonth.month),
    [yearMonth.year, yearMonth.month]
  );
  const yearOptions = useMemo(
    () => Array.from({ length: 11 }, (_, index) => yearMonth.year - 5 + index),
    [yearMonth.year]
  );
  const monthOptions = useMemo(() => Array.from({ length: 12 }, (_, index) => index + 1), []);
  const dayTypeShiftTargets = useMemo<DayTypeShiftTargets>(
    () => resolveDayTypeShiftTargets(settings),
    [settings.day_type_shift_targets]
  );
  const dailyShiftTargetsByDate = useMemo<Record<string, DailyShiftTarget>>(() => {
    const raw = settings.daily_shift_targets_by_date ?? {};
    const normalized: Record<string, DailyShiftTarget> = {};
    for (const dateKey of dateKeys) {
      const base = buildDefaultDailyShiftTargetForDateKey(dateKey, settings);
      const current = raw[dateKey];
      normalized[dateKey] = {
        D: toNonNegativeInt(current?.D, base.D),
        E: toNonNegativeInt(current?.E, base.E),
        N: toNonNegativeInt(current?.N, base.N)
      };
    }
    return normalized;
  }, [
    dateKeys,
    settings.daily_shift_targets_by_date,
    settings.total_night_range,
    settings.enable_sunday_holiday_night_max,
    settings.sunday_holiday_night_max
  ]);

  const remainingRows = useMemo<RemainingRow[]>(() => {
    return nurses.map((nurse) => {
      const nurseRequests = requests[nurse.id] ?? {};
      let leaveHDays = 0;
      let leaveOtherDays = 0;
      let leaveDays = 0;
      let annualLeaveVDays = 0;
      let requestedOffDays = 0;
      let naDays = 0;
      let publicDutyDays = 0;
      let educationDays = 0;
      let halfDays = 0;

      for (const key of dateKeys) {
        const entry = nurseRequests[key];
        const fixed = entry?.fixed_event ?? "NONE";
        const requestCode = String(entry?.request_code ?? "").trim().toUpperCase();
        if (entry?.requested_off) {
          requestedOffDays += 1;
        }
        if (requestCode === "NA") {
          naDays += 1;
        }
        const isFixedLeaveV = fixed === "LEAVE_V";
        const hasVRequest = requestCode === "V";
        if (isFixedLeaveV || hasVRequest) {
          annualLeaveVDays += 1;
        }
        if (fixed === "LEAVE_H") {
          leaveHDays += 1;
          leaveDays += 1;
        } else if (fixed === "LEAVE_V" || fixed === "LEAVE_MU") {
          leaveOtherDays += 1;
          leaveDays += 1;
        } else if (fixed === "PUBLIC_DUTY") {
          publicDutyDays += 1;
        } else if (fixed === "EDUCATION") {
          educationDays += 1;
        } else if (fixed === "HALF_DAY") {
          halfDays += 1;
        }
      }

      const remainingWorkDays =
        dateKeys.length -
        offQuotaForNurse(nurse, settings, dateKeys.length) -
        leaveOtherDays -
        naDays -
        publicDutyDays -
        educationDays -
        halfDays;
      const eduTrainDutyDays = publicDutyDays + educationDays;

      return {
        nurseId: nurse.id,
        nurseName: nurse.name,
        team: nurse.team,
        leaveHDays,
        leaveOtherDays,
        leaveDays,
        requestedOffDays,
        naDays,
        eduTrainDutyDays,
        annualLeaveVDays,
        publicDutyDays,
        educationDays,
        halfDays,
        remainingWorkDays
      };
    });
  }, [
    dateKeys,
    nurses,
    requests,
    settings.off_quota_per_nurse,
    settings.night_keep_work_days_per_nurse
  ]);

  const requiredNightManpower = useMemo(() => {
    return dateKeys.reduce((sum, dayKey) => {
      return sum + toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.N, 0);
    }, 0);
  }, [dateKeys, dailyShiftTargetsByDate]);

  const nightTargetRows = useMemo(() => {
    const nightKeepWork = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
    return nurses.map((nurse, index) => {
      const remaining = Math.max(0, remainingRows[index]?.remainingWorkDays ?? 0);
      if (!nurse.can_night || isDayOnlyNurse(nurse)) {
        return {
          nurseId: nurse.id,
          nurseName: nurse.name,
          group: nurse.group,
          target: 0,
          isUnset: false,
          isFixed: true,
          remainingWorkDays: remaining
        };
      }
      if (nurse.group === "NIGHT_KEEP") {
        return {
          nurseId: nurse.id,
          nurseName: nurse.name,
          group: nurse.group,
          target: nightKeepWork,
          isUnset: false,
          isFixed: true,
          remainingWorkDays: remaining
        };
      }
      const inputValue = parseNightTargetInput(nightTargetInputs[nurse.id]);
      if (inputValue !== undefined) {
        return {
          nurseId: nurse.id,
          nurseName: nurse.name,
          group: nurse.group,
          target: inputValue,
          isUnset: false,
          isFixed: false,
          remainingWorkDays: remaining
        };
      }
      if (
        nurse.min_nights !== undefined &&
        nurse.max_nights !== undefined &&
        nurse.min_nights === nurse.max_nights
      ) {
        return {
          nurseId: nurse.id,
          nurseName: nurse.name,
          group: nurse.group,
          target: Math.max(0, Math.floor(nurse.min_nights)),
          isUnset: false,
          isFixed: false,
          remainingWorkDays: remaining
        };
      }
      return {
        nurseId: nurse.id,
        nurseName: nurse.name,
        group: nurse.group,
        target: 0,
        isUnset: true,
        isFixed: false,
        remainingWorkDays: remaining
      };
    });
  }, [nurses, nightTargetInputs, remainingRows, settings.night_keep_work_days_per_nurse]);

  const nightTargetSummary = useMemo(() => {
    let targetTotal = 0;
    let unsetCount = 0;
    let overRemainingCount = 0;
    for (const row of nightTargetRows) {
      if (row.isUnset) {
        unsetCount += 1;
        continue;
      }
      targetTotal += row.target;
      if (row.target > row.remainingWorkDays) {
        overRemainingCount += 1;
      }
    }
    const diff = targetTotal - requiredNightManpower;
    return {
      targetTotal,
      unsetCount,
      overRemainingCount,
      diff,
      isMatched: unsetCount === 0 && diff === 0
    };
  }, [nightTargetRows, requiredNightManpower]);

  const setRange = (
    key: "charting_night_range" | "acting_night_range" | "total_night_range",
    index: 0 | 1,
    value: number
  ) => {
    setSettings((prev) => {
      const nextRange = [...prev[key]] as [number, number];
      nextRange[index] = value;
      return { ...prev, [key]: nextRange };
    });
  };

  const setDayTypeShiftTarget = (dayType: DayType, shift: ShiftCode, value: number) => {
    setSettings((prev) => {
      const current = resolveDayTypeShiftTargets(prev);
      return {
        ...prev,
        day_type_shift_targets: {
          ...current,
          [dayType]: {
            ...current[dayType],
            [shift]: toNonNegativeInt(value, 0)
          }
        }
      };
    });
  };

  const setDailyShiftTarget = (dateKey: string, shift: ShiftCode, value: number) => {
    setSettings((prev) => {
      const base = buildDefaultDailyShiftTargetForDateKey(dateKey, prev);
      const prevMap = prev.daily_shift_targets_by_date ?? {};
      const prevRow = prevMap[dateKey];
      const nextRow: DailyShiftTarget = {
        D: toNonNegativeInt(prevRow?.D, base.D),
        E: toNonNegativeInt(prevRow?.E, base.E),
        N: toNonNegativeInt(prevRow?.N, base.N),
        [shift]: toNonNegativeInt(value)
      };
      const nextMap: Record<string, DailyShiftTarget> = { ...prevMap, [dateKey]: nextRow };

      const nValues = dateKeys.map((key) => {
        const keyBase = buildDefaultDailyShiftTargetForDateKey(key, prev);
        const keyRow = nextMap[key];
        return toNonNegativeInt(keyRow?.N, keyBase.N);
      });
      const nextMinN = nValues.length ? Math.min(...nValues) : 0;
      const nextMaxN = nValues.length ? Math.max(...nValues) : 0;
      const nextSundayHolidayMax = dateKeys.reduce((acc, key, index) => {
        if (!isSundayOrPublicHolidayByDateKey(key)) return acc;
        return Math.max(acc, nValues[index] ?? 0);
      }, 0);

      return {
        ...prev,
        daily_shift_targets_by_date: nextMap,
        total_night_range: [nextMinN, nextMaxN],
        sunday_holiday_night_max: Math.max(nextSundayHolidayMax, nextMinN)
      };
    });
  };

  const setPerNurseWorkTarget = (nurseId: string, shift: "D" | "E", value: number) => {
    setSettings((prev) => {
      const prevMap = prev.per_nurse_shift_work_targets ?? {};
      const prevRow = prevMap[nurseId] ?? {};
      const nextRow = {
        D: toNonNegativeInt(prevRow.D, 0),
        E: toNonNegativeInt(prevRow.E, 0),
        N: toNonNegativeInt(prevRow.N, 0),
        [shift]: toNonNegativeInt(value, 0)
      };
      return {
        ...prev,
        per_nurse_shift_work_targets: {
          ...prevMap,
          [nurseId]: nextRow
        }
      };
    });
  };

  const buildManpowerReport = (sourceNurses: Nurse[] = nurses): ManpowerReport => {
    const days = dateKeys.length;
    const targetNurses = sourceNurses;
    const nightKeepWork = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
    const [chartingMin] = normalizeRange(settings.charting_night_range);
    const [actingMin] = normalizeRange(settings.acting_night_range);
    const enableChartingNightRange = settings.enable_charting_night_range;
    const enableActingNightRange = settings.enable_acting_night_range;
    const coreTeams: Nurse["team"][] = ["TEAM_1", "TEAM_2", "TEAM_3", "TEAM_4"];

    const dayTotalRequiredBounds = dateKeys.map((dayKey) => toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.N, 0));
    const dayTotalUpperBounds = [...dayTotalRequiredBounds];

    const requiredNightMin = dayTotalRequiredBounds.reduce((sum, value) => sum + value, 0);
    const requiredNightMax = dayTotalUpperBounds.reduce((sum, value) => sum + value, 0);
    const requiredChartingMin = enableChartingNightRange ? days * chartingMin : 0;
    const requiredActingMin = enableActingNightRange ? days * actingMin : 0;

    let remainingWorkAll = 0;
    let remainingWorkNightEligible = 0;
    let possibleNightByMax = 0;
    let forcedNightByMin = 0;
    let chartingPossibleByMax = 0;
    let actingPossibleByMax = 0;
    let nightKeepPossibleByRule = 0;
    let nightKeepCount = 0;

    const issues: string[] = [];
    const suggestions: string[] = [];
    const quickActions: string[] = [];

    const canWorkNight = (nurse: Nurse, dayIndex: number): boolean => {
      if (!nurse.can_night || isDayOnlyNurse(nurse)) {
        return false;
      }
      const dayKey = dateKeys[dayIndex];
      const current = requests[nurse.id]?.[dayKey];
      const currentRequestedOff = Boolean(current?.requested_off);
      const currentFixed = current?.fixed_event ?? "NONE";
      const currentRequestCode = String(current?.request_code ?? "").trim();

      // Same-day OFF/requested shift/fixed event is always blocked.
      if (currentRequestedOff || currentFixed !== "NONE" || currentRequestCode !== "") {
        return false;
      }

      if (dayIndex + 1 < days) {
        const nextDayKey = dateKeys[dayIndex + 1];
        const next = requests[nurse.id]?.[nextDayKey];
        const nextRequestedOff = Boolean(next?.requested_off);
        const nextFixed = next?.fixed_event ?? "NONE";

        if (settings.forbid_night_before_requested_off && nextRequestedOff) {
          return false;
        }
        if (settings.forbid_night_before_fixed_event && nextFixed !== "NONE") {
          return false;
        }
      }
      return true;
    };

    let possibleNightByAvailability = 0;

    for (let idx = 0; idx < targetNurses.length; idx += 1) {
      const nurse = targetNurses[idx];
      const row = remainingRows[idx];
      const remaining = Math.max(0, row?.remainingWorkDays ?? 0);
      remainingWorkAll += remaining;

      const range = nightRangeForNurse(nurse, settings);
      if (range.max <= 0) {
        continue;
      }

      let possibleDays = 0;
      for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
        if (canWorkNight(nurse, dayIndex)) {
          possibleDays += 1;
        }
      }

      remainingWorkNightEligible += remaining;
      forcedNightByMin += range.min;
      const cappedMax = Math.min(range.max, possibleDays);
      possibleNightByMax += cappedMax;
      possibleNightByAvailability += cappedMax;

      if (range.min > possibleDays) {
        issues.push(`${nurse.name}: min_nights ${range.min} > 가능한 근무일 ${possibleDays}`);
      }

      if (nurse.group === "CHARTING") {
        chartingPossibleByMax += cappedMax;
      } else if (nurse.group === "ACTING") {
        actingPossibleByMax += cappedMax;
      } else if (nurse.group === "NIGHT_KEEP") {
        nightKeepCount += 1;
        nightKeepPossibleByRule += cappedMax;
      }
    }

    for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
      const dayKey = dateKeys[dayIndex];
      const dayMax = dayTotalUpperBounds[dayIndex];
      const dayRequired = dayTotalRequiredBounds[dayIndex];

      const chartingAvail = targetNurses.filter(
        (nurse) => nurse.group === "CHARTING" && canWorkNight(nurse, dayIndex)
      ).length;
      const actingAvail = targetNurses.filter((nurse) => nurse.group === "ACTING" && canWorkNight(nurse, dayIndex)).length;
      const nightKeepAvail = targetNurses.filter(
        (nurse) => nurse.group === "NIGHT_KEEP" && canWorkNight(nurse, dayIndex)
      ).length;
      const totalAvail = chartingAvail + actingAvail + nightKeepAvail;

      if (enableChartingNightRange && chartingAvail < chartingMin) {
        issues.push(`${dayKey}: 차팅 가능 ${chartingAvail} < 최소 ${chartingMin}`);
      }
      if (enableActingNightRange && actingAvail < actingMin) {
        issues.push(`${dayKey}: 액팅 가능 ${actingAvail} < 최소 ${actingMin}`);
      }
      if (totalAvail < dayRequired) {
        issues.push(`${dayKey}: 전체 가능 ${totalAvail} < 최소 ${dayRequired}`);
      }
      if (dayMax < dayRequired) {
        issues.push(`${dayKey}: 일자 최대(${dayMax})가 최소 필요(${dayRequired})보다 작음`);
      }

      if (settings.enable_team_nursing) {
        if (dayMax < coreTeams.length) {
          issues.push(`${dayKey}: 팀간호 최소 4명 필요인데 일자 최대가 ${dayMax}명`);
        }
        for (const team of coreTeams) {
          const teamAvail = targetNurses.filter((nurse) => nurse.team === team && canWorkNight(nurse, dayIndex)).length;
          if (teamAvail < 1) {
            issues.push(`${dayKey}: ${team.replace("TEAM_", "")}팀 배치 가능 인원 없음`);
          }
        }
      }
    }

    if (requiredNightMin > possibleNightByAvailability) {
      issues.push(`총 최소 필요 ${requiredNightMin} > 실제 배치 가능한 상한 ${possibleNightByAvailability}`);
      suggestions.push("요청 OFF를 줄이거나 일자별 최소 인원을 낮춰 주세요.");
      quickActions.push(`일자별 N 목표를 낮추세요. (필요 ${requiredNightMin} vs 현재 최대 ${possibleNightByAvailability})`);
    }
    if (forcedNightByMin > requiredNightMax) {
      issues.push(`min_nights 합 ${forcedNightByMin} > 월 최대 수용 ${requiredNightMax}`);
      suggestions.push("개인 min_nights를 낮추거나 일자별 최대 인원을 늘려 주세요.");
      quickActions.push("개인별 근무수(일) 최소값(min_nights)을 낮추거나 일자별 N 목표를 조정하세요.");
    }
    if (enableChartingNightRange && requiredChartingMin > chartingPossibleByMax) {
      issues.push(`차팅 최소 필요 ${requiredChartingMin} > 차팅 가능 상한 ${chartingPossibleByMax}`);
      suggestions.push("차팅 최소 인원을 낮추거나 차팅 인력을 늘려 주세요.");
      quickActions.push("차팅 나이트 범위 체크를 해제하거나 차팅 최소값을 낮추세요.");
    }
    if (enableActingNightRange && requiredActingMin > actingPossibleByMax) {
      issues.push(`액팅 최소 필요 ${requiredActingMin} > 액팅 가능 상한 ${actingPossibleByMax}`);
      suggestions.push("액팅 최소 인원을 낮추거나 액팅 인력을 늘려 주세요.");
      quickActions.push("액팅 나이트 범위 체크를 해제하거나 액팅 최소값을 낮추세요.");
    }

    if (nightKeepCount > 0) {
      const lowCapacityCount = targetNurses.filter((nurse, idx) => {
        if (nurse.group !== "NIGHT_KEEP" || !nurse.can_night) {
          return false;
        }
        return Math.max(0, remainingRows[idx]?.remainingWorkDays ?? 0) < nightKeepWork;
      }).length;
      if (lowCapacityCount > 0) {
        issues.push(`나이트킵 ${lowCapacityCount}명은 설정 근무일(${nightKeepWork}) 충족이 어려움`);
      }
    }

    if (settings.forbid_night_before_requested_off || settings.forbid_night_before_fixed_event) {
      suggestions.push("요청 차단 토글을 켜면 실제 생성 가능 인원이 크게 줄어듭니다.");
      quickActions.push("필요 시 '전날 나이트 금지' 토글을 해제해 가용 인원을 늘려보세요.");
    }

    if (
      settings.enable_team_nursing &&
      issues.some((issue) => issue.includes("팀간호") || issue.includes("팀 배치 가능 인원 없음"))
    ) {
      quickActions.push("인원관리에서 TEAM_1 나이트 가능 인원을 우선 보강하세요.");
    }

    const uniqueIssues = Array.from(new Set(issues));
    const uniqueSuggestions = Array.from(new Set(suggestions));
    const uniqueQuickActions = Array.from(new Set(quickActions)).slice(0, 5);
    const nightCapacityGap = possibleNightByAvailability - requiredNightMin;
    const meetsRequiredNight = nightCapacityGap >= 0;
    const nightCoveragePct = requiredNightMin > 0 ? (possibleNightByAvailability / requiredNightMin) * 100 : 100;
    const status: ManpowerReport["status"] =
      meetsRequiredNight && uniqueIssues.length === 0 ? "OK" : "WARNING";
    let summary = `필요 ${requiredNightMin} 대비 최대 ${possibleNightByAvailability} (${nightCoveragePct.toFixed(1)}%).`;
    if (!meetsRequiredNight) {
      summary += ` 현재 ${Math.abs(nightCapacityGap)} 부족하여 생성이 어렵습니다.`;
    } else if (uniqueIssues.length > 0) {
      summary += " 수량은 가능하지만 다른 제약 충돌이 있어 추가 점검이 필요합니다.";
    } else {
      summary += " 현재 설정으로 생성 가능합니다.";
    }
    const utilizationMinByEligiblePct =
      remainingWorkNightEligible > 0 ? (requiredNightMin / remainingWorkNightEligible) * 100 : 0;

    return {
      status,
      summary,
      meetsRequiredNight,
      nightCoveragePct,
      nightCapacityGap,
      requiredNightMin,
      requiredNightMax,
      remainingWorkAll,
      remainingWorkNightEligible,
      possibleNightByMax,
      forcedNightByMin,
      requiredChartingMin,
      requiredActingMin,
      chartingPossibleByMax,
      actingPossibleByMax,
      nightKeepPossibleByRule,
      nightKeepCount,
      utilizationMinByEligiblePct,
      quickActions: uniqueQuickActions,
      issues: uniqueIssues,
      suggestions: uniqueSuggestions
    };
  };

  const persistNightTargets = (options?: { redirectToSchedule?: boolean }) => {
    const autoNightKeepOff = computeNightKeepOffQuota(dateKeys.length, settings.night_keep_work_days_per_nurse);
    const syncedSettings: NightSettings = {
      ...settings,
      enable_team1_night_work_days: false,
      forbid_night_on_requested_off_day: true,
      total_nurses: staffCounts.total,
      charting_count: staffCounts.charting,
      acting_count: staffCounts.acting,
      night_keep_off_quota_per_nurse: autoNightKeepOff
    };
    const resolvedInputs = buildResolvedNightTargetInputs(nurses, syncedSettings, nightTargetInputs);
    const nextNurses = applyNightTargetsToNurses(nurses, syncedSettings, resolvedInputs);
    const nextReport = buildManpowerReport(nextNurses);
    const unresolvedCount = nurses.filter(
      (nurse) =>
        nurse.can_night &&
        !isDayOnlyNurse(nurse) &&
        nurse.group !== "NIGHT_KEEP" &&
        parseNightTargetInput(nightTargetInputs[nurse.id]) === undefined
    ).length;
    const targetTotal = Object.values(resolvedInputs).reduce((sum, value) => {
      const parsed = Number(value);
      return sum + (Number.isFinite(parsed) ? parsed : 0);
    }, 0);
    const diff = targetTotal - requiredNightManpower;
    setReport(nextReport);
    setSettings(syncedSettings);
    setNurses(nextNurses);
    setNightTargetInputs(resolvedInputs);
    saveSettings(syncedSettings);
    saveNurses(nextNurses);
    saveYearMonth(yearMonth);
    if (options?.redirectToSchedule) {
      router.push("/schedule");
      return;
    }
    const unresolvedNotice =
      unresolvedCount > 0 ? ` 미설정 ${unresolvedCount}명은 0으로 저장되었습니다.` : "";
    if (diff === 0) {
      setNotice(`개인 목표 나이트를 저장했습니다. (${targetTotal}/${requiredNightManpower})${unresolvedNotice}`);
    } else if (diff > 0) {
      setNotice(
        `개인 목표 나이트를 저장했습니다. (${targetTotal}/${requiredNightManpower}, +${diff} 초과)${unresolvedNotice}`
      );
    } else {
      setNotice(
        `개인 목표 나이트를 저장했습니다. (${targetTotal}/${requiredNightManpower}, ${Math.abs(diff)} 부족)${unresolvedNotice}`
      );
    }
  };

  const save = () => {
    const autoNightKeepOff = computeNightKeepOffQuota(dateKeys.length, settings.night_keep_work_days_per_nurse);
    const syncedSettings: NightSettings = {
      ...settings,
      enable_team1_night_work_days: false,
      forbid_night_on_requested_off_day: true,
      total_nurses: staffCounts.total,
      charting_count: staffCounts.charting,
      acting_count: staffCounts.acting,
      night_keep_off_quota_per_nurse: autoNightKeepOff
    };
    setSettings(syncedSettings);
    saveSettings(syncedSettings);
    saveYearMonth(yearMonth);
    setNotice("설정을 저장했습니다. (그리드/미리보기 자동 반영 없음)");
  };

  const loadSavedSettingsToGridAndPreview = () => {
    const nextDailyShiftTargetsByDate = buildDailyShiftTargetsFromDayType(dateKeys, settings);
    const nightRangeMeta = buildNightRangeMetaFromDailyTargets(dateKeys, nextDailyShiftTargetsByDate);
    const autoNightKeepOff = computeNightKeepOffQuota(dateKeys.length, settings.night_keep_work_days_per_nurse);
    const syncedSettings: NightSettings = {
      ...settings,
      enable_team1_night_work_days: false,
      forbid_night_on_requested_off_day: true,
      total_nurses: staffCounts.total,
      charting_count: staffCounts.charting,
      acting_count: staffCounts.acting,
      night_keep_off_quota_per_nurse: autoNightKeepOff,
      day_type_shift_targets: resolveDayTypeShiftTargets(settings),
      daily_shift_targets_by_date: nextDailyShiftTargetsByDate,
      total_night_range: [nightRangeMeta.minN, nightRangeMeta.maxN],
      sunday_holiday_night_max: Math.max(nightRangeMeta.sundayHolidayMax, nightRangeMeta.minN)
    };
    setSettings(syncedSettings);
    setReport(null);
    setNotice("현재 4) 일자별 근무 제약(평일/주말 D/E/N) 값을 그리드에 반영했습니다.");
  };

  const loadSavedPerNurseTargetsToPreview = () => {
    const nextRequiredDayManpower = dateKeys.reduce(
      (sum, dayKey) => sum + toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.D, 0),
      0
    );
    const nextRequiredEveningManpower = dateKeys.reduce(
      (sum, dayKey) => sum + toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.E, 0),
      0
    );
    const nextRequiredNightManpower = dateKeys.reduce(
      (sum, dayKey) => sum + toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.N, 0),
      0
    );
    const autoNightKeepOff = computeNightKeepOffQuota(dateKeys.length, settings.night_keep_work_days_per_nurse);
    const syncedSettings: NightSettings = {
      ...settings,
      enable_team1_night_work_days: false,
      forbid_night_on_requested_off_day: true,
      total_nurses: staffCounts.total,
      charting_count: staffCounts.charting,
      acting_count: staffCounts.acting,
      night_keep_off_quota_per_nurse: autoNightKeepOff
    };

    const autoTargets = buildAutoNightTargetInputs(
      nurses,
      syncedSettings,
      remainingRows,
      nextRequiredNightManpower
    );
    const autoDayTargets = buildAutoWorkTargetInputsForShift(
      "D",
      nurses,
      syncedSettings,
      remainingRows,
      nextRequiredDayManpower,
      autoTargets.inputs
    );
    const autoEveningTargets = buildAutoWorkTargetInputsForShift(
      "E",
      nurses,
      syncedSettings,
      remainingRows,
      nextRequiredEveningManpower,
      autoTargets.inputs,
      autoDayTargets.inputs
    );
    const nextPerNurseShiftWorkTargets: Record<string, { D?: number; E?: number; N?: number }> = {};
    for (const nurse of nurses) {
      nextPerNurseShiftWorkTargets[nurse.id] = {
        D: toNonNegativeInt(autoDayTargets.inputs[nurse.id], 0),
        E: toNonNegativeInt(autoEveningTargets.inputs[nurse.id], 0),
        N: toNonNegativeInt(autoTargets.inputs[nurse.id], 0)
      };
    }
    const syncedSettingsWithShiftTargets: NightSettings = {
      ...syncedSettings,
      per_nurse_shift_work_targets: nextPerNurseShiftWorkTargets
    };
    const previewNurses = applyNightTargetsToNurses(nurses, syncedSettings, autoTargets.inputs);
    const nextReport = buildManpowerReport(previewNurses);

    setReport(nextReport);
    setSettings(syncedSettingsWithShiftTargets);
    setNightTargetInputs(autoTargets.inputs);
    setNotice(
      `현재 5) 개인별 근무수(일) 기준으로 미리보기를 자동 채웠습니다. N ${autoTargets.assignedTotal}/${nextRequiredNightManpower}, D ${autoDayTargets.assignedTotal}/${nextRequiredDayManpower}, E ${autoEveningTargets.assignedTotal}/${nextRequiredEveningManpower}.`
    );
  };

  const saveDailyShiftGrid = () => {
    const autoNightKeepOff = computeNightKeepOffQuota(dateKeys.length, settings.night_keep_work_days_per_nurse);
    const nightRangeMeta = buildNightRangeMetaFromDailyTargets(dateKeys, dailyShiftTargetsByDate);
    const syncedSettings: NightSettings = {
      ...settings,
      enable_team1_night_work_days: false,
      forbid_night_on_requested_off_day: true,
      total_nurses: staffCounts.total,
      charting_count: staffCounts.charting,
      acting_count: staffCounts.acting,
      night_keep_off_quota_per_nurse: autoNightKeepOff,
      total_night_range: [nightRangeMeta.minN, nightRangeMeta.maxN],
      sunday_holiday_night_max: Math.max(nightRangeMeta.sundayHolidayMax, nightRangeMeta.minN)
    };
    setSettings(syncedSettings);
    saveSettings(syncedSettings);
    saveYearMonth(yearMonth);
    setNotice("일자별 근무수 그리드를 저장했습니다.");
  };

  const loadSample = () => {
    const autoNightKeepOff = computeNightKeepOffQuota(dateKeys.length, defaultSettings.night_keep_work_days_per_nurse);
    const samplePrevLastNightByNurse = buildSamplePrevLastNightDayByNurse(nurses);
    const sampleSettings: NightSettings = {
      ...defaultSettings,
      off_quota_per_nurse: 10,
      night_keep_work_days_per_nurse: 15,
      enable_team1_night_work_days: false,
      team1_night_work_days_min: 6,
      team1_night_work_days_max: 6,
      min_nights: 4,
      max_nights: 5,
      enable_charting_night_range: false,
      charting_night_range: [1, 3],
      enable_acting_night_range: false,
      acting_night_range: [2, 5],
      total_night_range: [6, 6],
      enable_sunday_holiday_night_max: true,
      sunday_holiday_night_max: 7,
      enable_team_nursing: true,
      run_distribution_target: {
        run1: 0,
        run2: 90,
        run3: 10,
        run4: 0
      },
      min_gap_days_between_night_runs: 5,
      min_rest_days_after_run_end: 1,
      prefer_second_rest_day: true,
      prefer_second_rest_day_weight: 5,
      forbid_night_before_requested_off: true,
      forbid_night_before_fixed_event: true,
      prev_last_night_day_by_nurse: samplePrevLastNightByNurse,
      forbid_night_on_requested_off_day: true,
      total_nurses: staffCounts.total,
      charting_count: staffCounts.charting,
      acting_count: staffCounts.acting,
      night_keep_off_quota_per_nurse: autoNightKeepOff
    };
    setSettings(sampleSettings);
    setNotice("샘플 설정(옵션/이전달 마지막 나이트-DAY)을 불러왔습니다.");
  };

  const saveAndNext = () => {
    persistNightTargets({ redirectToSchedule: true });
  };

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs font-semibold text-slate-600">연도</label>
            <select
              className="w-28 rounded border px-2 py-1"
              value={yearMonth.year}
              onChange={(e) => setYearMonth((prev) => ({ ...prev, year: Number(e.target.value) }))}
            >
              {yearOptions.map((year) => (
                <option key={year} value={year}>
                  {year}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600">월</label>
            <select
              className="w-20 rounded border px-2 py-1"
              value={yearMonth.month}
              onChange={(e) => setYearMonth((prev) => ({ ...prev, month: Number(e.target.value) }))}
            >
              {monthOptions.map((month) => (
                <option key={month} value={month}>
                  {month}
                </option>
              ))}
            </select>
          </div>
          <button className="rounded bg-slate-900 px-3 py-2 text-sm font-semibold text-white" onClick={save}>
            설정 저장
          </button>
          <button className="rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white" onClick={saveAndNext}>
            저장 후 스케줄 생성으로
          </button>
          <button className="rounded bg-sky-700 px-3 py-2 text-sm font-semibold text-white" onClick={loadSample}>
            샘플 설정 불러오기
          </button>
          {notice ? <span className="text-sm text-emerald-700">{notice}</span> : null}
        </div>

        {report ? (
          <div
            className={`mb-3 rounded-lg border p-3 text-xs ${
              report.meetsRequiredNight
                ? "border-emerald-300 bg-emerald-50 text-emerald-900"
                : "border-amber-300 bg-amber-50 text-amber-900"
            }`}
          >
            <p className="font-bold">
              {report.meetsRequiredNight ? "맨파워 점검: 필요 인원 충족" : "맨파워 점검: 필요 인원 부족"}
            </p>
            <p className="mt-1">{report.summary}</p>
            <div className="mt-2 grid gap-2 md:grid-cols-4">
              <div className="rounded border bg-white/60 px-2 py-1">
                <p className="text-[11px] font-semibold text-slate-600">필요 나이트 맨파워</p>
                <p className="text-sm font-bold">{report.requiredNightMin}</p>
              </div>
              <div className="rounded border bg-white/60 px-2 py-1">
                <p className="text-[11px] font-semibold text-slate-600">현재 가능 최대</p>
                <p className="text-sm font-bold">{report.possibleNightByMax}</p>
              </div>
              <div className="rounded border bg-white/60 px-2 py-1">
                <p className="text-[11px] font-semibold text-slate-600">충족률</p>
                <p className="text-sm font-bold">{report.nightCoveragePct.toFixed(1)}%</p>
              </div>
              <div className="rounded border bg-white/60 px-2 py-1">
                <p className="text-[11px] font-semibold text-slate-600">판정</p>
                <p className="text-sm font-bold">
                  {report.nightCapacityGap >= 0
                    ? `여유 +${report.nightCapacityGap}`
                    : `부족 ${Math.abs(report.nightCapacityGap)}`}
                </p>
              </div>
            </div>
            <div className="mt-2 h-2 w-full overflow-hidden rounded bg-white/60">
              <div
                className={`h-full ${report.meetsRequiredNight ? "bg-emerald-600" : "bg-rose-600"}`}
                style={{ width: `${Math.min(100, report.nightCoveragePct)}%` }}
              />
            </div>
            {report.quickActions.length ? (
              <div className="mt-2">
                <p className="font-semibold">지금 바로 수정 추천</p>
                <ul className="list-disc pl-4">
                  {report.quickActions.map((action, idx) => (
                    <li key={`quick-action-${idx}`}>{action}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            <details className="mt-2">
              <summary className="cursor-pointer font-semibold">상세 지표 보기</summary>
              <div className="mt-2 grid gap-1 md:grid-cols-2">
                <p>
                  총 필요 나이트 범위: {report.requiredNightMin} ~ {report.requiredNightMax}
                </p>
                <p>가용 근무 총맨파워(전체): {report.remainingWorkAll}</p>
                <p>가용 나이트 맨파워(나이트 가능자 근무일): {report.remainingWorkNightEligible}</p>
                <p>강제 나이트 맨파워(min_nights 합): {report.forcedNightByMin}</p>
                <p>최소 필요/가용 나이트 가능자 기준: {report.utilizationMinByEligiblePct.toFixed(1)}%</p>
                <p>
                  차팅/액팅 최소 필요: {report.requiredChartingMin} / {report.requiredActingMin}
                </p>
                <p>
                  차팅/액팅 범위 체크: {settings.enable_charting_night_range ? "ON" : "OFF"} /{" "}
                  {settings.enable_acting_night_range ? "ON" : "OFF"}
                </p>
                <p>
                  차팅/액팅 가용 상한(max 합): {report.chartingPossibleByMax} / {report.actingPossibleByMax}
                </p>
                <p>프셉관계 동일 근무: {settings.enable_precept_relation_sync ? "ON" : "OFF"}</p>
                <p>나이트킵 인원 수: {report.nightKeepCount}</p>
                <p>나이트킵 규칙상 가용 나이트 수: {report.nightKeepPossibleByRule}</p>
              </div>
            </details>
            {report.issues.length ? (
              <div className="mt-2">
                <p className="font-semibold">이슈</p>
                <ul className="list-disc pl-4">
                  {report.issues.map((issue, idx) => (
                    <li key={`issue-${idx}`}>{issue}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {report.suggestions.length ? (
              <div className="mt-2">
                <p className="font-semibold">조정 제안</p>
                <ul className="list-disc pl-4">
                  {report.suggestions.map((suggestion, idx) => (
                    <li key={`suggestion-${idx}`}>{suggestion}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <div className="order-1 rounded-lg border p-3">
            <h2 className="mb-2 text-sm font-bold">1) 오프 쿼터</h2>
            <label className="mb-2 block text-xs text-slate-600">1인당 오프 할당</label>
            <input
              className="w-full rounded border px-2 py-1"
              type="number"
              value={settings.off_quota_per_nurse}
              onChange={(e) => setSettings((prev) => ({ ...prev, off_quota_per_nurse: Number(e.target.value) }))}
            />
            <label className="mb-2 mt-2 block text-xs text-slate-600">나이트킵 1인당 근무일수(N)</label>
            <input
              className="w-full rounded border px-2 py-1"
              type="number"
              value={settings.night_keep_work_days_per_nurse}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, night_keep_work_days_per_nurse: Number(e.target.value) }))
              }
            />
            <label className="mb-2 mt-2 block text-xs text-slate-600">나이트킵 1인당 휴무일수(자동)</label>
            <input
              className="w-full rounded border bg-slate-100 px-2 py-1 text-slate-600"
              type="number"
              value={computeNightKeepOffQuota(dateKeys.length, settings.night_keep_work_days_per_nurse)}
              disabled
              readOnly
            />
            <p className="mt-2 text-xs text-slate-600">
              일반/주간킵 잔여 근무일 = 월일수 - 오프 쿼터 - 휴가(V/무) - 공무(공) - 교육(T) - 반차(P)
            </p>
            <p className="text-xs text-slate-600">
              나이트킵 휴무일수는 자동 계산됩니다. (월일수 - 나이트킵 근무일수)
            </p>
            <p className="text-xs text-slate-600">
              나이트킵 잔여 근무일 = 입력한 나이트킵 근무일수 - 휴가(V/무) - 공무(공) - 교육(T) - 반차(P)
            </p>
            <p className="text-xs text-slate-600">
              H는 OFF와 동일하게 처리되어 중복 차감되지 않습니다.
            </p>
          </div>

          <div className="order-5 rounded-lg border p-3">
            <h2 className="mb-2 text-sm font-bold">5) 개인별 근무수(일)</h2>
            <label className="mb-2 block text-xs text-slate-600">최소 D 근무일수</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              min={0}
              value={settings.min_day_shifts}
              onChange={(e) => setSettings((prev) => ({ ...prev, min_day_shifts: Number(e.target.value) }))}
            />
            <label className="mb-2 block text-xs text-slate-600">최대 D 근무일수</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              min={0}
              value={settings.max_day_shifts}
              onChange={(e) => setSettings((prev) => ({ ...prev, max_day_shifts: Number(e.target.value) }))}
            />
            <label className="mb-2 block text-xs text-slate-600">최소 E 근무일수</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              min={0}
              value={settings.min_evening_shifts}
              onChange={(e) => setSettings((prev) => ({ ...prev, min_evening_shifts: Number(e.target.value) }))}
            />
            <label className="mb-2 block text-xs text-slate-600">최대 E 근무일수</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              min={0}
              value={settings.max_evening_shifts}
              onChange={(e) => setSettings((prev) => ({ ...prev, max_evening_shifts: Number(e.target.value) }))}
            />
            <label className="mb-2 block text-xs text-slate-600">최소 N 근무일수</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.min_nights}
              onChange={(e) => setSettings((prev) => ({ ...prev, min_nights: Number(e.target.value) }))}
            />
            <label className="mb-2 block text-xs text-slate-600">최대 N 근무일수</label>
            <input
              className="w-full rounded border px-2 py-1"
              type="number"
              value={settings.max_nights}
              onChange={(e) => setSettings((prev) => ({ ...prev, max_nights: Number(e.target.value) }))}
            />
            <p className="mt-2 text-xs text-slate-600">개인별 N 근무 목표는 아래 잔여 근무일 미리보기에서 직접 수정할 수 있습니다.</p>
          </div>

          <div className="order-4 rounded-lg border p-3">
            <h2 className="mb-2 text-sm font-bold">4) 일자별 근무 제약</h2>
            <p className="mb-2 text-xs text-slate-600">
              설정 저장은 설정값만 저장됩니다. 아래 그리드/미리보기 자동 반영은 `설정 가져오기` 버튼으로 실행하세요.
            </p>
            <div className="mb-2 overflow-x-auto rounded border p-2">
              <table className="mx-auto table-fixed text-xs">
                <thead>
                  <tr>
                    <th className="w-16 border bg-slate-100 px-2 py-1 text-center">근무</th>
                    <th className="w-20 border bg-slate-100 px-2 py-1 text-center">평일</th>
                    <th className="w-20 border bg-slate-100 px-2 py-1 text-center">주말</th>
                  </tr>
                </thead>
                <tbody>
                  {SHIFT_CODES.map((shiftCode) => (
                    <tr key={`daytype-${shiftCode}`}>
                      <td className="border bg-slate-50 px-2 py-1 text-center font-semibold">{shiftCode}</td>
                      <td className="border px-2 py-1 text-center">
                        <input
                          className="mx-auto block w-14 rounded border px-1 py-0.5 text-center"
                          type="number"
                          min={0}
                          value={dayTypeShiftTargets.weekday[shiftCode]}
                          onChange={(e) => setDayTypeShiftTarget("weekday", shiftCode, Number(e.target.value))}
                        />
                      </td>
                      <td className="border px-2 py-1 text-center">
                        <input
                          className="mx-auto block w-14 rounded border px-1 py-0.5 text-center"
                          type="number"
                          min={0}
                          value={dayTypeShiftTargets.weekend[shiftCode]}
                          onChange={(e) => setDayTypeShiftTarget("weekend", shiftCode, Number(e.target.value))}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="mt-3 rounded border p-2">
              <h3 className="mb-2 text-xs font-semibold text-slate-700">4-1) 숙련도 균형 설정</h3>
              <label className="mb-1 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={settings.enable_charting_night_range}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      enable_charting_night_range: e.target.checked
                    }))
                  }
                />
                차팅 인원 설정
              </label>
              <label className="text-xs text-slate-600">차팅 인원 범위 [최소, 최대]</label>
              <div className="mb-2 flex gap-2">
                <input
                  className={`w-full rounded border px-2 py-1 ${
                    settings.enable_charting_night_range ? "" : "bg-slate-100 text-slate-500"
                  }`}
                  type="number"
                  disabled={!settings.enable_charting_night_range}
                  value={settings.charting_night_range[0]}
                  onChange={(e) => setRange("charting_night_range", 0, Number(e.target.value))}
                />
                <input
                  className={`w-full rounded border px-2 py-1 ${
                    settings.enable_charting_night_range ? "" : "bg-slate-100 text-slate-500"
                  }`}
                  type="number"
                  disabled={!settings.enable_charting_night_range}
                  value={settings.charting_night_range[1]}
                  onChange={(e) => setRange("charting_night_range", 1, Number(e.target.value))}
                />
              </div>
              <label className="mb-1 flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={settings.enable_acting_night_range}
                  onChange={(e) =>
                    setSettings((prev) => ({
                      ...prev,
                      enable_acting_night_range: e.target.checked
                    }))
                  }
                />
                액팅 인원 설정
              </label>
              <label className="text-xs text-slate-600">액팅 인원 범위 [최소, 최대]</label>
              <div className="flex gap-2">
                <input
                  className={`w-full rounded border px-2 py-1 ${
                    settings.enable_acting_night_range ? "" : "bg-slate-100 text-slate-500"
                  }`}
                  type="number"
                  disabled={!settings.enable_acting_night_range}
                  value={settings.acting_night_range[0]}
                  onChange={(e) => setRange("acting_night_range", 0, Number(e.target.value))}
                />
                <input
                  className={`w-full rounded border px-2 py-1 ${
                    settings.enable_acting_night_range ? "" : "bg-slate-100 text-slate-500"
                  }`}
                  type="number"
                  disabled={!settings.enable_acting_night_range}
                  value={settings.acting_night_range[1]}
                  onChange={(e) => setRange("acting_night_range", 1, Number(e.target.value))}
                />
              </div>
            </div>

            <details className="mt-3 rounded border bg-slate-50 p-2">
              <summary className="cursor-pointer text-xs font-semibold text-slate-700">고급 나이트 제약(호환)</summary>
              <div className="mt-2 space-y-2">
                <label className="text-xs text-slate-600">나이트근무인원 범위 [최소, 최대]</label>
                <div className="flex gap-2">
                  <input
                    className="w-full rounded border px-2 py-1"
                    type="number"
                    value={settings.total_night_range[0]}
                    onChange={(e) => setRange("total_night_range", 0, Number(e.target.value))}
                  />
                  <input
                    className="w-full rounded border px-2 py-1"
                    type="number"
                    value={settings.total_night_range[1]}
                    onChange={(e) => setRange("total_night_range", 1, Number(e.target.value))}
                  />
                </div>
                <label className="mt-3 flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={settings.enable_sunday_holiday_night_max}
                    onChange={(e) =>
                      setSettings((prev) => ({
                        ...prev,
                        enable_sunday_holiday_night_max: e.target.checked
                      }))
                    }
                  />
                  일요일/공휴일 나이트 최대인원 설정
                </label>
                {settings.enable_sunday_holiday_night_max ? (
                  <div className="mt-2">
                    <label className="mb-1 block text-xs text-slate-600">일요일/공휴일 나이트 최대인원</label>
                    <input
                      className="w-full rounded border px-2 py-1"
                      type="number"
                      value={settings.sunday_holiday_night_max}
                      onChange={(e) =>
                        setSettings((prev) => ({ ...prev, sunday_holiday_night_max: Number(e.target.value) }))
                      }
                    />
                  </div>
                ) : null}
              </div>
            </details>
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settings.enable_team_nursing}
                onChange={(e) => setSettings((prev) => ({ ...prev, enable_team_nursing: e.target.checked }))}
              />
              팀간호 설정(매일 1~4팀 각 1명 이상)
            </label>
            <label className="mt-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settings.enable_precept_relation_sync}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, enable_precept_relation_sync: e.target.checked }))
                }
              />
              프셉관계 동일 근무 설정
            </label>
            <p className="mt-1 text-xs text-slate-600">팀간호 기준으로만 운영하려면 4-1 숙련도 균형 설정 체크를 해제하세요.</p>
          </div>

          <div className="order-2 rounded-lg border p-3">
            <h2 className="mb-2 text-sm font-bold">2) 연속 나이트 비율 목표</h2>
            <p className="mb-2 text-xs text-slate-600">run1(1연속)은 하드 금지, run2/3/4 비율은 매우 강한 소프트 목표로 적용됩니다.</p>
            <label className="text-xs text-slate-600">1연속(run1) 비율 %</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.run_distribution_target.run1}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  run_distribution_target: { ...prev.run_distribution_target, run1: Number(e.target.value) }
                }))
              }
            />
            <label className="text-xs text-slate-600">2연속(run2) 비율 %</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.run_distribution_target.run2}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  run_distribution_target: { ...prev.run_distribution_target, run2: Number(e.target.value) }
                }))
              }
            />
            <label className="text-xs text-slate-600">3연속(run3) 비율 %</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.run_distribution_target.run3}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  run_distribution_target: { ...prev.run_distribution_target, run3: Number(e.target.value) }
                }))
              }
            />
            <label className="text-xs text-slate-600">4연속(run4) 비율 %</label>
            <input
              className="w-full rounded border px-2 py-1"
              type="number"
              value={settings.run_distribution_target.run4}
              onChange={(e) =>
                setSettings((prev) => ({
                  ...prev,
                  run_distribution_target: { ...prev.run_distribution_target, run4: Number(e.target.value) }
                }))
              }
            />
          </div>

          <div className="order-3 rounded-lg border p-3">
            <h2 className="mb-2 text-sm font-bold">3) 간격 휴식 토글</h2>
            <label className="text-xs text-slate-600">나이트 런 사이 최소 간격(일)</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.min_gap_days_between_night_runs}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, min_gap_days_between_night_runs: Number(e.target.value) }))
              }
            />
            <label className="text-xs text-slate-600">런 종료 후 최소 휴식일</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.min_rest_days_after_run_end}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, min_rest_days_after_run_end: Number(e.target.value) }))
              }
            />
            <label className="mb-2 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settings.prefer_second_rest_day}
                onChange={(e) => setSettings((prev) => ({ ...prev, prefer_second_rest_day: e.target.checked }))}
              />
              둘째 휴식일 선호
            </label>
            <label className="text-xs text-slate-600">둘째 휴식일 선호 가중치</label>
            <input
              className="mb-2 w-full rounded border px-2 py-1"
              type="number"
              value={settings.prefer_second_rest_day_weight}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, prefer_second_rest_day_weight: Number(e.target.value) }))
              }
            />
            <p className="mb-1 text-xs text-slate-600">
              희망 OFF/신청근무/교육·공가 등 당일 요청은 나이트 배치가 항상 금지됩니다.
            </p>
            <label className="mb-1 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settings.forbid_night_before_requested_off}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, forbid_night_before_requested_off: e.target.checked }))
                }
              />
              희망 오프 전날 나이트 금지
            </label>
            <label className="mb-1 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={settings.forbid_night_before_fixed_event}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, forbid_night_before_fixed_event: e.target.checked }))
                }
              />
              고정 이벤트 전날 나이트 금지
            </label>
          </div>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">일자별 근무수 그리드 (D/E/N)</h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="rounded bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white"
              onClick={loadSavedSettingsToGridAndPreview}
            >
              설정 가져오기
            </button>
            <button
              className="rounded bg-indigo-700 px-3 py-1.5 text-xs font-semibold text-white"
              onClick={saveDailyShiftGrid}
            >
              근무수 그리드 저장
            </button>
          </div>
        </div>
        <p className="mb-2 text-xs text-slate-600">
          설정과 미리보기 사이에서 한 번에 확인/수정할 수 있습니다. 현재 생성기는 N 행을 일자별 목표로 사용합니다.
        </p>
        <div className="overflow-x-auto rounded border p-2">
          <table className="mx-auto w-max table-fixed text-xs">
            <thead>
              <tr>
                <th className="sticky left-0 z-10 w-12 border bg-slate-100 px-2 py-1 text-center">근무</th>
                {dateKeys.map((dayKey) => {
                  const holidayMeta = getHolidayMetaByDateKey(dayKey);
                  const dayNo = Number(dayKey.slice(8, 10));
                  return (
                    <th
                      key={`target-day-${dayKey}`}
                      className={`w-11 min-w-[2.75rem] border px-2 py-1 text-center font-semibold ${
                        holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"
                      }`}
                    >
                      {dayNo}
                    </th>
                  );
                })}
                <th className="w-14 border bg-slate-100 px-2 py-1 text-center font-semibold">합계</th>
              </tr>
              <tr>
                <th className="sticky left-0 z-10 w-12 border bg-slate-50 px-2 py-1 text-center">요일</th>
                {dateKeys.map((dayKey) => {
                  const holidayMeta = getHolidayMetaByDateKey(dayKey);
                  return (
                    <th
                      key={`target-weekday-${dayKey}`}
                      className={`w-11 min-w-[2.75rem] border px-2 py-1 text-center ${
                        holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-50"
                      }`}
                    >
                      {weekdayLabelFromDateKey(dayKey)}
                    </th>
                  );
                })}
                <th className="w-14 border bg-slate-50 px-2 py-1 text-center text-[11px] font-medium">-</th>
              </tr>
            </thead>
            <tbody>
              {SHIFT_CODES.map((shiftCode) => (
                <tr key={`target-row-${shiftCode}`}>
                  <td className="sticky left-0 z-10 w-12 border bg-slate-100 px-2 py-1 text-center font-bold">{shiftCode}</td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = getHolidayMetaByDateKey(dayKey);
                    const value = dailyShiftTargetsByDate[dayKey]?.[shiftCode] ?? 0;
                    return (
                      <td
                        key={`target-${shiftCode}-${dayKey}`}
                        className={`w-11 min-w-[2.75rem] border px-1 py-1 text-center ${
                          holidayMeta.isHoliday ? "bg-rose-50" : "bg-white"
                        }`}
                      >
                        <input
                          className="mx-auto block w-10 rounded border px-1 py-0.5 text-center"
                          type="number"
                          min={0}
                          value={value}
                          onChange={(e) => setDailyShiftTarget(dayKey, shiftCode, Number(e.target.value))}
                        />
                      </td>
                    );
                  })}
                  <td className="w-14 border bg-slate-50 px-2 py-1 text-center font-semibold">
                    {dateKeys.reduce(
                      (sum, dayKey) => sum + toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.[shiftCode], 0),
                      0
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">
            잔여 근무일 미리보기 ({yearMonth.year}-{String(yearMonth.month).padStart(2, "0")})
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <button
              className="rounded bg-slate-800 px-3 py-1.5 text-xs font-semibold text-white"
              onClick={loadSavedPerNurseTargetsToPreview}
            >
              설정 가져오기
            </button>
            <button
              className="rounded bg-indigo-700 px-3 py-1.5 text-xs font-semibold text-white"
              onClick={() => persistNightTargets()}
            >
              미리보기 목표 저장
            </button>
          </div>
        </div>
        <div
          className={`mb-2 rounded border p-2 text-xs ${
            nightTargetSummary.isMatched
              ? "border-emerald-300 bg-emerald-50 text-emerald-900"
              : "border-amber-300 bg-amber-50 text-amber-900"
          }`}
        >
          <p className="font-semibold">
            N(근무일) 합계: {nightTargetSummary.targetTotal} / 필요 {requiredNightManpower}
          </p>
          <p>
            {nightTargetSummary.diff === 0
              ? "필요 총량과 일치합니다."
              : nightTargetSummary.diff > 0
                ? `현재 +${nightTargetSummary.diff} 초과입니다.`
                : `현재 ${Math.abs(nightTargetSummary.diff)} 부족입니다.`}
          </p>
          <p>미설정 인원: {nightTargetSummary.unsetCount}명</p>
          <p>개인 목표가 잔여근무일을 초과한 인원: {nightTargetSummary.overRemainingCount}명</p>
        </div>
        <div className="rounded border">
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 bg-slate-100">
              <tr>
                <th className="border px-2 py-1 text-center">NO.</th>
                <th className="border px-2 py-1 text-left">간호사</th>
                <th className="border px-2 py-1 text-left">그룹</th>
                <th className="border px-2 py-1 text-left">팀</th>
                <th className="border px-2 py-1 text-right">연차(V)</th>
                <th className="border px-2 py-1 text-right">신청OFF 수량</th>
                <th className="border px-2 py-1 text-right">NA 수량</th>
                <th className="border px-2 py-1 text-right">교육/훈련/공무 수량</th>
                <th className="border px-2 py-1 text-center">프셉관계</th>
                <th className="border px-2 py-1 text-right">D(근무일)</th>
                <th className="border px-2 py-1 text-right">E(근무일)</th>
                <th className="border px-2 py-1 text-right">N(근무일)</th>
                <th className="border px-2 py-1 text-right">잔여근무일</th>
                <th className="border px-2 py-1 text-right">이전달 마지막 나이트-DAY</th>
              </tr>
            </thead>
            <tbody>
              {remainingRows.map((row, index) => {
                const nurse = nurses[index];
                const canNight = !!nurse && nurse.can_night && !isDayOnlyNurse(nurse);
                const prevMap = settings.prev_last_night_day_by_nurse ?? {};
                const perNurseWorkTargets = settings.per_nurse_shift_work_targets ?? {};
                const dayWorkTarget = toNonNegativeInt(perNurseWorkTargets[row.nurseId]?.D, 0);
                const eveningWorkTarget = toNonNegativeInt(perNurseWorkTargets[row.nurseId]?.E, 0);
                const parsedNWorkTarget = parseNightTargetInput(nightTargetInputs[row.nurseId]);
                const nWorkTarget =
                  !canNight
                    ? 0
                    : nurse?.group === "NIGHT_KEEP"
                      ? Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse))
                      : toNonNegativeInt(parsedNWorkTarget, 0);
                const offQuotaForPreview = nurse
                  ? offQuotaForNurse(nurse, settings, dateKeys.length)
                  : Math.max(0, Math.floor(settings.off_quota_per_nurse));
                const remainingByQuota =
                  dateKeys.length -
                  offQuotaForPreview -
                  row.naDays -
                  row.eduTrainDutyDays -
                  dayWorkTarget -
                  eveningWorkTarget -
                  nWorkTarget;
                return (
                <tr key={row.nurseId}>
                  <td className="border px-2 py-1 text-center font-semibold">{formatNurseNo(index)}</td>
                  <td className="border px-2 py-1">{row.nurseName}</td>
                  <td className="border px-2 py-1">{groupLabel(nurse?.group ?? "ACTING")}</td>
                  <td className="border px-2 py-1">{nurse ? nurseTeamLabel(nurse.team) : "-"}</td>
                  <td className="border px-2 py-1 text-right">{row.annualLeaveVDays}</td>
                  <td className="border px-2 py-1 text-right">{row.requestedOffDays}</td>
                  <td className="border px-2 py-1 text-right">{row.naDays}</td>
                  <td className="border px-2 py-1 text-right">{row.eduTrainDutyDays}</td>
                  <td className="border px-2 py-1 text-center font-semibold">
                    {preceptRelationLabel(nurse?.preceptee_id)}
                  </td>
                  <td className="border px-2 py-1 text-right">
                    <input
                      className="w-20 rounded border px-1 py-0.5 text-right"
                      type="number"
                      min={0}
                      value={dayWorkTarget}
                      onChange={(e) => setPerNurseWorkTarget(row.nurseId, "D", Number(e.target.value))}
                    />
                  </td>
                  <td className="border px-2 py-1 text-right">
                    <input
                      className="w-20 rounded border px-1 py-0.5 text-right"
                      type="number"
                      min={0}
                      value={eveningWorkTarget}
                      onChange={(e) => setPerNurseWorkTarget(row.nurseId, "E", Number(e.target.value))}
                    />
                  </td>
                  <td className="border px-2 py-1 text-right">
                    {!canNight ? (
                      <span className="font-semibold">0</span>
                    ) : nurse.group === "NIGHT_KEEP" ? (
                      <span className="font-semibold">{Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse))}</span>
                    ) : (
                      <input
                        className="w-20 rounded border px-1 py-0.5 text-right"
                        type="number"
                        min={0}
                        value={nightTargetInputs[row.nurseId] ?? ""}
                        onChange={(e) =>
                          setNightTargetInputs((prev) => ({
                            ...prev,
                            [row.nurseId]: e.target.value
                          }))
                        }
                        placeholder="미설정"
                      />
                    )}
                  </td>
                  <td
                    className={`border px-2 py-1 text-right font-semibold ${
                      remainingByQuota < 0 ? "bg-rose-50 text-rose-700" : ""
                    }`}
                  >
                    {remainingByQuota}
                  </td>
                  <td className="border px-2 py-1 text-right">
                    {canNight ? (
                      <select
                        className="w-20 rounded border px-1 py-0.5 text-right"
                        value={prevMap[row.nurseId] ?? ""}
                        onChange={(e) =>
                          setSettings((prev) => ({
                            ...prev,
                            prev_last_night_day_by_nurse: {
                              ...(prev.prev_last_night_day_by_nurse ?? {}),
                              [row.nurseId]: e.target.value
                            }
                          }))
                        }
                      >
                        {prevLastNightOptions.map((opt) => (
                          <option key={`prev-last-night-${row.nurseId}-${opt.value || "blank"}`} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-slate-500">-</span>
                    )}
                  </td>
                </tr>
              )})}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-slate-600">
          이전달 마지막 나이트-DAY 값은 스케줄 생성 화면의 경계조건 입력을 대체해 런 간격 계산에 사용됩니다.
        </p>
      </section>
    </div>
  );
}

