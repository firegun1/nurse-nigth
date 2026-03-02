import { getDateKeys } from "@/lib/date";
import { getHolidayMetaByDateKey } from "@/lib/holiday";
import { DayRequest, FixedEvent, NightSettings, Nurse, NurseTeam, RequestCode, RequestsMap } from "@/lib/types";

export const nurseTeamOptions: Array<{ value: NurseTeam; label: string }> = [
  { value: "TEAM_1", label: "1팀" },
  { value: "TEAM_2", label: "2팀" },
  { value: "TEAM_3", label: "3팀" },
  { value: "TEAM_4", label: "4팀" },
  { value: "TEAM_5", label: "5팀" },
  { value: "TEAM_6", label: "6팀" },
  { value: "TEAM_7", label: "7팀" },
  { value: "TEAM_8", label: "8팀" },
  { value: "PRECEPTEE", label: "프리셉티" },
  { value: "ETC", label: "기타" },
  { value: "MANAGEMENT", label: "수간호사" }
];

export function nurseTeamLabel(team: NurseTeam): string {
  return nurseTeamOptions.find((option) => option.value === team)?.label ?? "기타";
}

export const HEAD_NURSE_ID = "30711";
export const HEAD_NURSE_NAME = "한선아";

const imageRosterSeeds: Array<{ id: string; name: string }> = [
  { id: "30711", name: "한선아" },
  { id: "30197", name: "이혜미" },
  { id: "30841", name: "김아영" },
  { id: "31668", name: "김현호" },
  { id: "31002", name: "곽진영" },
  { id: "31020", name: "박해준" },
  { id: "31293", name: "여수진" },
  { id: "31658", name: "서민진" },
  { id: "31275", name: "신민지" },
  { id: "31344", name: "전지혜" },
  { id: "31334", name: "이선영" },
  { id: "31336", name: "김세연" },
  { id: "31343", name: "류도아" },
  { id: "31536", name: "김하경" },
  { id: "31529", name: "이윤의" },
  { id: "31733", name: "서지오" },
  { id: "31452", name: "박서현" },
  { id: "31461", name: "최정원" },
  { id: "31466", name: "최윤실" },
  { id: "31459", name: "문유민" },
  { id: "31458", name: "김태현" },
  { id: "31462", name: "최서은" },
  { id: "31591", name: "윤준호" },
  { id: "31603", name: "김민서" },
  { id: "31604", name: "김윤희" },
  { id: "31605", name: "김은지" },
  { id: "31601", name: "김가현" },
  { id: "31609", name: "김하늘" },
  { id: "31621", name: "임유리" },
  { id: "31615", name: "유지혜" },
  { id: "31598", name: "김가람" },
  { id: "31619", name: "임가을" },
  { id: "31640", name: "김도훈" },
  { id: "31655", name: "임효선" },
  { id: "31688", name: "최영서" },
  { id: "30745", name: "이소영" },
  { id: "31003", name: "송지현" }
];

export const defaultSettings: NightSettings = {
  total_nurses: 40,
  charting_count: 14,
  acting_count: 24,
  off_quota_per_nurse: 9,
  night_keep_off_quota_per_nurse: 15,
  night_keep_work_days_per_nurse: 15,
  enable_team1_night_work_days: false,
  team1_night_work_days_min: 6,
  team1_night_work_days_max: 6,
  min_day_shifts: 0,
  max_day_shifts: 31,
  min_evening_shifts: 0,
  max_evening_shifts: 31,
  min_nights: 4,
  max_nights: 7,
  enable_charting_night_range: true,
  enable_acting_night_range: true,
  charting_night_range: [2, 3],
  acting_night_range: [3, 4],
  total_night_range: [5, 6],
  enable_sunday_holiday_night_max: false,
  sunday_holiday_night_max: 6,
  day_type_shift_targets: {
    weekday: { D: 8, E: 7, N: 6 },
    weekend: { D: 7, E: 7, N: 7 }
  },
  enable_team_nursing: false,
  enable_precept_relation_sync: false,
  run_distribution_target: {
    run1: 0,
    run2: 80,
    run3: 20,
    run4: 0
  },
  min_gap_days_between_night_runs: 3,
  min_rest_days_after_run_end: 1,
  prefer_second_rest_day: true,
  prefer_second_rest_day_weight: 5,
  forbid_night_on_requested_off_day: true,
  forbid_night_before_requested_off: true,
  forbid_night_before_fixed_event: true,
  auto_relax_on_infeasible: false,
  pipeline_preset: "BALANCED",
  pipeline_tries: 60,
  pipeline_time_budget_seconds: 24,
  stage_a_solver_seconds: 3,
  run3_gate_probability: 0.75,
  repair_iters: 40,
  repair_accept_worse_prob: 0.05,
  penalty_3: 60,
  penalty_4: 300,
  enable_local_repair: true,
  debug_violation_logs: true,
  run3_target_ratio: 0.1,
  solver_max_time_seconds: 20,
  solver_workers: 12,
  solver_stop_after_first_solution: false,
  solver_log_search_progress: false,
  prev_last_night_day_by_nurse: {},
  objective_weights: {
    run1: 1000,
    dev2: 20,
    dev3: 20,
    fair: 8
  }
};

export function applySettingsDefaults(settings: Partial<NightSettings> | null | undefined): NightSettings {
  const merged: NightSettings = {
    ...defaultSettings,
    ...(settings ?? {}),
    run_distribution_target: {
      ...defaultSettings.run_distribution_target,
      ...(settings?.run_distribution_target ?? {})
    },
    objective_weights: {
      ...defaultSettings.objective_weights,
      ...(settings?.objective_weights ?? {})
    }
  };

  const legacyTeam1WorkRaw = Number(settings?.team1_night_work_days);
  const legacyTeam1Work = Number.isFinite(legacyTeam1WorkRaw)
    ? Math.max(0, Math.floor(legacyTeam1WorkRaw))
    : defaultSettings.team1_night_work_days_min;
  const team1MinRaw = Number(settings?.team1_night_work_days_min);
  const team1MaxRaw = Number(settings?.team1_night_work_days_max);
  const team1MinCandidate = Number.isFinite(team1MinRaw) ? Math.max(0, Math.floor(team1MinRaw)) : legacyTeam1Work;
  const team1MaxCandidate = Number.isFinite(team1MaxRaw) ? Math.max(0, Math.floor(team1MaxRaw)) : legacyTeam1Work;
  const minDayRaw = Number(settings?.min_day_shifts);
  const maxDayRaw = Number(settings?.max_day_shifts);
  const minEveningRaw = Number(settings?.min_evening_shifts);
  const maxEveningRaw = Number(settings?.max_evening_shifts);
  const minDayCandidate = Number.isFinite(minDayRaw) ? Math.max(0, Math.floor(minDayRaw)) : defaultSettings.min_day_shifts;
  const maxDayCandidate = Number.isFinite(maxDayRaw) ? Math.max(0, Math.floor(maxDayRaw)) : defaultSettings.max_day_shifts;
  const minEveningCandidate = Number.isFinite(minEveningRaw)
    ? Math.max(0, Math.floor(minEveningRaw))
    : defaultSettings.min_evening_shifts;
  const maxEveningCandidate = Number.isFinite(maxEveningRaw)
    ? Math.max(0, Math.floor(maxEveningRaw))
    : defaultSettings.max_evening_shifts;
  const defaultDayTypeTargets = defaultSettings.day_type_shift_targets ?? {
    weekday: { D: 8, E: 7, N: 6 },
    weekend: { D: 7, E: 7, N: 7 }
  };
  const normalizeShiftTarget = (
    value: unknown,
    fallback: number
  ): number => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return Math.max(0, Math.floor(fallback));
    return Math.max(0, Math.floor(parsed));
  };
  const rawDayTypeTargets = settings?.day_type_shift_targets;
  const normalizedDayTypeTargets = {
    weekday: {
      D: normalizeShiftTarget(rawDayTypeTargets?.weekday?.D, defaultDayTypeTargets.weekday.D),
      E: normalizeShiftTarget(rawDayTypeTargets?.weekday?.E, defaultDayTypeTargets.weekday.E),
      N: normalizeShiftTarget(rawDayTypeTargets?.weekday?.N, defaultDayTypeTargets.weekday.N)
    },
    weekend: {
      D: normalizeShiftTarget(rawDayTypeTargets?.weekend?.D, defaultDayTypeTargets.weekend.D),
      E: normalizeShiftTarget(rawDayTypeTargets?.weekend?.E, defaultDayTypeTargets.weekend.E),
      N: normalizeShiftTarget(rawDayTypeTargets?.weekend?.N, defaultDayTypeTargets.weekend.N)
    }
  };

  return {
    ...merged,
    prev_last_night_day_by_nurse:
      settings?.prev_last_night_day_by_nurse && typeof settings.prev_last_night_day_by_nurse === "object"
        ? { ...settings.prev_last_night_day_by_nurse }
        : {},
    day_type_shift_targets: normalizedDayTypeTargets,
    min_day_shifts: Math.min(minDayCandidate, maxDayCandidate),
    max_day_shifts: Math.max(minDayCandidate, maxDayCandidate),
    min_evening_shifts: Math.min(minEveningCandidate, maxEveningCandidate),
    max_evening_shifts: Math.max(minEveningCandidate, maxEveningCandidate),
    team1_night_work_days_min: Math.min(team1MinCandidate, team1MaxCandidate),
    team1_night_work_days_max: Math.max(team1MinCandidate, team1MaxCandidate)
  };
}

export function createAutoNurses(total: number, chartingCount: number, actingCount?: number): Nurse[] {
  const normalizedTotal = Number.isFinite(total) ? Math.floor(total) : 40;
  const normalizedCharting = Number.isFinite(chartingCount) ? Math.floor(chartingCount) : 14;
  const safeTotal = Math.max(1, normalizedTotal);
  const remaining = Math.max(0, safeTotal - 1);
  const safeCharting = Math.min(Math.max(0, normalizedCharting), remaining);

  const normalizedActing = Number.isFinite(actingCount as number) ? Math.floor(actingCount as number) : 0;
  const desiredActing = Number.isFinite(actingCount as number)
    ? Math.max(0, normalizedActing)
    : Math.max(0, remaining - safeCharting - (remaining - safeCharting > 0 ? 1 : 0));
  const safeActing = Math.min(desiredActing, Math.max(0, remaining - safeCharting));
  const safeNightKeep = Math.max(0, remaining - safeCharting - safeActing);

  const nurses: Nurse[] = [
    {
      id: HEAD_NURSE_ID,
      name: HEAD_NURSE_NAME,
      group: "DAY_KEEP",
      team: "MANAGEMENT",
      can_night: false
    }
  ];

  let rosterIndex = 0;
  const nextProfile = (fallbackSeq: number): { id: string; name: string } => {
    while (rosterIndex < imageRosterSeeds.length && imageRosterSeeds[rosterIndex].id === HEAD_NURSE_ID) {
      rosterIndex += 1;
    }
    const seed = imageRosterSeeds[rosterIndex];
    rosterIndex += 1;
    if (seed) {
      return seed;
    }
    const suffix = String(fallbackSeq).padStart(2, "0");
    return {
      id: `N${suffix}`,
      name: `간호사${suffix}`
    };
  };

  let seq = 2;
  for (let i = 0; i < safeCharting; i += 1) {
    const profile = nextProfile(seq);
    nurses.push({
      id: profile.id,
      name: profile.name,
      group: "CHARTING",
      team: "ETC",
      can_night: true
    });
    seq += 1;
  }

  for (let i = 0; i < safeActing; i += 1) {
    const profile = nextProfile(seq);
    nurses.push({
      id: profile.id,
      name: profile.name,
      group: "ACTING",
      team: "ETC",
      can_night: true
    });
    seq += 1;
  }

  for (let i = 0; i < safeNightKeep; i += 1) {
    const profile = nextProfile(seq);
    nurses.push({
      id: profile.id,
      name: profile.name,
      group: "NIGHT_KEEP",
      team: "ETC",
      can_night: true
    });
    seq += 1;
  }
  return normalizeSpecialNurses(nurses);
}

export function isDayOnlyNurse(nurse: Nurse): boolean {
  return nurse.id === HEAD_NURSE_ID || nurse.group === "DAY_KEEP";
}

export function normalizeSpecialNurses(nurses: Nurse[]): Nurse[] {
  let changed = false;
  const next = nurses.map((nurse): Nurse => {
    if (nurse.id === HEAD_NURSE_ID) {
      const nextName = HEAD_NURSE_NAME;
      if (
        nurse.group !== "DAY_KEEP" ||
        nurse.can_night !== false ||
        nurse.name !== nextName ||
        nurse.team !== "MANAGEMENT"
      ) {
        changed = true;
        return { ...nurse, group: "DAY_KEEP", team: "MANAGEMENT", can_night: false, name: nextName };
      }
      return nurse;
    }
    if (nurse.group === "DAY_KEEP" && nurse.can_night !== false) {
      changed = true;
      return { ...nurse, can_night: false };
    }
    if (nurse.group === "NIGHT_KEEP" && nurse.can_night !== true) {
      changed = true;
      return { ...nurse, can_night: true };
    }
    return nurse;
  });
  return changed ? next : nurses;
}

export function defaultDayRequest(): DayRequest {
  return { requested_off: false, fixed_event: "NONE", request_code: "" };
}

export function getDayRequest(requests: RequestsMap, nurseId: string, dateKey: string): DayRequest {
  return requests[nurseId]?.[dateKey] ?? defaultDayRequest();
}

export function updateDayRequest(
  requests: RequestsMap,
  nurseId: string,
  dateKey: string,
  patch: Partial<DayRequest>
): RequestsMap {
  const current = getDayRequest(requests, nurseId, dateKey);
  const next: DayRequest = {
    requested_off: patch.requested_off ?? current.requested_off,
    fixed_event: patch.fixed_event ?? current.fixed_event,
    request_code: patch.request_code ?? current.request_code ?? ""
  };
  const nextRequests: RequestsMap = { ...requests, [nurseId]: { ...(requests[nurseId] ?? {}) } };
  if (!next.requested_off && next.fixed_event === "NONE" && !next.request_code) {
    delete nextRequests[nurseId][dateKey];
  } else {
    nextRequests[nurseId][dateKey] = next;
  }
  return nextRequests;
}

export const requestCodeOptions: Array<{ value: RequestCode; label: string }> = [
  { value: "OFF", label: "OFF" },
  { value: "V", label: "V" },
  { value: "H", label: "H" },
  { value: "D", label: "D" },
  { value: "E", label: "E" },
  { value: "N", label: "N" },
  { value: "NA", label: "NA" },
  { value: "MD", label: "MD" },
  { value: "P", label: "P" },
  { value: "EDU", label: "교육" },
  { value: "DUTY", label: "공무" },
  { value: "TRAIN", label: "훈련" }
];

export function requestCodeToPatch(code: RequestCode): Partial<DayRequest> {
  switch (code) {
    case "OFF":
      return { requested_off: true, fixed_event: "NONE", request_code: "OFF" };
    case "V":
      return { requested_off: false, fixed_event: "LEAVE_V", request_code: "V" };
    case "H":
      return { requested_off: false, fixed_event: "LEAVE_H", request_code: "H" };
    case "D":
    case "E":
    case "N":
    case "NA":
    case "MD":
      return { requested_off: false, fixed_event: "NONE", request_code: code };
    case "P":
      return { requested_off: false, fixed_event: "HALF_DAY", request_code: "P" };
    case "EDU":
      return { requested_off: false, fixed_event: "EDUCATION", request_code: "EDU" };
    case "DUTY":
      return { requested_off: false, fixed_event: "PUBLIC_DUTY", request_code: "DUTY" };
    case "TRAIN":
      // 훈련은 나이트 불가 처리로 교육과 동일하게 취급
      return { requested_off: false, fixed_event: "EDUCATION", request_code: "TRAIN" };
    default:
      return { requested_off: false, fixed_event: "NONE", request_code: "" };
  }
}

export function requestCodeLabel(code: RequestCode | ""): string {
  switch (code) {
    case "OFF":
    case "V":
    case "H":
    case "D":
    case "E":
    case "N":
    case "NA":
    case "MD":
    case "P":
      return code;
    case "EDU":
      return "교육";
    case "DUTY":
      return "공무";
    case "TRAIN":
      return "훈련";
    default:
      return "";
  }
}

export function requestBadge(request: DayRequest): string {
  const codeLabel = requestCodeLabel(request.request_code ?? "");
  if (codeLabel) {
    return codeLabel;
  }
  if (request.requested_off) {
    return "OFF";
  }
  if (request.fixed_event === "PUBLIC_DUTY") {
    return "공무";
  }
  if (request.fixed_event === "EDUCATION") {
    return "교육";
  }
  return fixedEventBadge(request.fixed_event);
}

export function applyAutoDayOnlyRequests(
  requests: RequestsMap,
  nurses: Nurse[],
  year: number,
  month: number
): RequestsMap {
  const dateKeys = getDateKeys(year, month);
  const dateKeySet = new Set(dateKeys);
  let changed = false;
  let nextRequests = requests;
  const ensureRootClone = () => {
    if (!changed) {
      nextRequests = { ...requests };
      changed = true;
    }
  };

  for (const nurse of nurses) {
    if (!isDayOnlyNurse(nurse)) {
      continue;
    }

    const currentMap = nextRequests[nurse.id] ?? requests[nurse.id] ?? {};
    let nurseChanged = false;
    let nextNurseMap = currentMap;
    const ensureNurseClone = () => {
      if (!nurseChanged) {
        nextNurseMap = { ...currentMap };
        nurseChanged = true;
      }
    };

    for (const existingDayKey of Object.keys(currentMap)) {
      if (!dateKeySet.has(existingDayKey)) {
        ensureNurseClone();
        delete nextNurseMap[existingDayKey];
      }
    }

    const weekdayDefaultCode: RequestCode = nurse.id === HEAD_NURSE_ID ? "D" : "MD";
    // Backward compatibility: clear old auto-filled weekday pattern
    // only when the whole month matches the previous rigid auto pattern.
    const isLegacyRigidPattern =
      dateKeys.length > 0 &&
      dateKeys.every((dayKey) => {
        const current = currentMap[dayKey];
        if (!current) {
          return false;
        }
        const isHoliday = getHolidayMetaByDateKey(dayKey).isHoliday;
        if (isHoliday) {
          return (
            current.requested_off === false &&
            current.fixed_event === "LEAVE_H" &&
            (current.request_code ?? "") === "H"
          );
        }
        return (
          current.requested_off === false &&
          current.fixed_event === "NONE" &&
          (current.request_code ?? "") === "D"
        );
      });

    if (isLegacyRigidPattern) {
      ensureNurseClone();
      for (const dayKey of dateKeys) {
        if (!getHolidayMetaByDateKey(dayKey).isHoliday) {
          delete nextNurseMap[dayKey];
        }
      }
    }

    for (const dayKey of dateKeys) {
      const isHoliday = getHolidayMetaByDateKey(dayKey).isHoliday;
      const current = (nurseChanged ? nextNurseMap : currentMap)[dayKey];
      // Day-only nurses get defaults only when the cell is empty.
      // Existing values are preserved so users can edit/override freely.
      if (!current) {
        ensureNurseClone();
        nextNurseMap[dayKey] = isHoliday
          ? { requested_off: false, fixed_event: "LEAVE_H", request_code: "H" }
          : { requested_off: false, fixed_event: "NONE", request_code: weekdayDefaultCode };
      }
    }

    if (nurseChanged) {
      ensureRootClone();
      nextRequests[nurse.id] = nextNurseMap;
    }
  }

  return nextRequests;
}

export const fixedEventOptions: { value: FixedEvent; label: string }[] = [
  { value: "NONE", label: "없음" },
  { value: "LEAVE_H", label: "휴가(H)" },
  { value: "LEAVE_V", label: "휴가(V)" },
  { value: "LEAVE_MU", label: "휴가(무)" },
  { value: "PUBLIC_DUTY", label: "공무(공)" },
  { value: "EDUCATION", label: "교육(T)" },
  { value: "HALF_DAY", label: "반차(P)" }
];

export function fixedEventBadge(fixed: FixedEvent): string {
  switch (fixed) {
    case "LEAVE_H":
      return "H";
    case "LEAVE_V":
      return "V";
    case "LEAVE_MU":
      return "무";
    case "PUBLIC_DUTY":
      return "공";
    case "EDUCATION":
      return "T";
    case "HALF_DAY":
      return "P";
    default:
      return "";
  }
}

export function buildSampleRequests(year: number, month: number, nurses: Nurse[]): RequestsMap {
  const dateKeys = getDateKeys(year, month);
  const requests: RequestsMap = {};
  for (let i = 0; i < nurses.length; i += 1) {
    const nurseId = nurses[i].id;
    requests[nurseId] = {};
    const offDate = dateKeys[(i % 7) + 1] ?? dateKeys[0];
    if (offDate) {
      requests[nurseId][offDate] = { requested_off: true, fixed_event: "NONE", request_code: "OFF" };
    }
    if (i % 10 === 0) {
      const eduDate = dateKeys[(i * 2) % dateKeys.length];
      requests[nurseId][eduDate] = { requested_off: false, fixed_event: "EDUCATION", request_code: "EDU" };
    }
    if (i % 12 === 0) {
      const halfDate = dateKeys[(i * 3 + 1) % dateKeys.length];
      requests[nurseId][halfDate] = { requested_off: false, fixed_event: "HALF_DAY" };
    }
    if (i % 15 === 0) {
      const dutyDate = dateKeys[(i * 4 + 2) % dateKeys.length];
      requests[nurseId][dutyDate] = { requested_off: false, fixed_event: "PUBLIC_DUTY" };
    }
  }
  return requests;
}


