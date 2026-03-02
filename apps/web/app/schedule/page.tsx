"use client";

import { useEffect, useMemo, useState } from "react";

import { getDateKeys, getDaysInMonth, getWeekdayKoByDateKey } from "@/lib/date";
import { getHolidayMetaByDateKey } from "@/lib/holiday";
import {
  applyAutoDayOnlyRequests,
  applySettingsDefaults,
  createAutoNurses,
  getDayRequest,
  isDayOnlyNurse,
  nurseTeamLabel,
  normalizeSpecialNurses,
  requestBadge
} from "@/lib/sample";
import {
  loadLastGeneratedScheduleSnapshot,
  loadNurses,
  loadRequests,
  loadSettings,
  loadYearMonth,
  saveLastGeneratedScheduleSnapshot,
  saveNurses,
  saveOriginalSavedScheduleSnapshot,
  saveRequests,
  saveSavedScheduleSnapshot,
  saveSettings
} from "@/lib/storage";
import {
  GeneratePayload,
  GenerateResponse,
  NightSettings,
  Nurse,
  RequestsMap,
  SavedScheduleSnapshot,
  Violation,
  YearMonth
} from "@/lib/types";

const API_BASE = process.env.NEXT_PUBLIC_API_BASE ?? "http://localhost:8000";
const TEAM_SEQUENCE = ["TEAM_1", "TEAM_2", "TEAM_3", "TEAM_4"] as const;
const TEAM34_MAX_ATTEMPTS = 4;
const TEAM_SINGLE_MAX_ATTEMPTS = 4;
const FULL_GENERATE_TEAM1_MAX_ATTEMPTS = 4;
const FULL_GENERATE_TEAM1_CANDIDATE_LIMIT = 3;
const FULL_GENERATE_TEAM2_MAX_ATTEMPTS = 4;
const FULL_GENERATE_TEAM2_CANDIDATE_LIMIT = 3;
const FULL_GENERATE_TEAM34_RESEARCH_CYCLES = 1;
const TEAM4_MAX_ATTEMPTS_PER_TEAM3 = 3;
const FAST_RETRY_SOLVER_SECONDS = 10;
const FAST_RETRY_SOLVER_WORKERS = 12;
const TEAM12_RETRY_SOLVER_SECONDS = 14;
const TEAM12_RETRY_SOLVER_WORKERS = 12;
const FULL_GENERATE_TIME_BUDGET_MS = 180_000;
const GLOBAL_FIRST_MAX_ATTEMPTS = 8;
const GLOBAL_FIRST_SOLVER_SECONDS = 12;
const GLOBAL_FIRST_WIDE_SOLVER_SECONDS = 24;
const REQUEST_TIMEOUT_GRACE_MS = 4_000;
const REQUEST_TIMEOUT_MIN_MS = 5_000;
const REQUEST_TIMEOUT_MAX_MS = 45_000;
const HEALTH_CHECK_TIMEOUT_MS = 3_000;
const FULL_GENERATE_PHASE_TOTAL = 5;
const PERFECT_FULL_GENERATE_MAX_ATTEMPTS = 6;
const TEAM3_RELAX_START_ATTEMPT = 3;
const ENABLE_INCREMENTAL_GATE = true;
const PRECEPT_RELATION_SET = new Set<string>(["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"]);
const DATE_KEY_PATTERN = /\b\d{4}-\d{2}-\d{2}\b/g;
const CORE_TEAM_PATTERN = /\bTEAM_[1-4]\b/g;
const MAX_CONFLICT_HINT_DAYS = 12;
const MAX_CONFLICT_HINT_TEAMS = 4;
const MAX_SOLVER_SECONDS = 30;
const MIN_SOLVER_SECONDS = 1;
const TEAM4_SIGNATURE_TABU_REPEAT = 5;
const TEAM4_BACKJUMP_TRIGGER = 10;
const TEAM4_BACKJUMP_DEPTH_DEFAULT = 5;
type TeamCode = (typeof TEAM_SEQUENCE)[number];
type LockedAssignments = Record<string, Record<string, string>>;
type LoadingAction = "all" | "perfect" | "team1" | "team2" | "team3" | "team4" | "team34";
type DailyShiftTarget = { D: number; E: number; N: number };
type TeamConflictSignature = {
  team: TeamCode;
  day: string;
  reason: string;
  candidate_count: number;
  top_blocking_rules: string[];
};
type ConflictStats = {
  teamFailures: Partial<Record<TeamCode, number>>;
  dayFailures: Record<string, number>;
  issueFailures: Record<string, number>;
  teamDayFailures: Partial<Record<TeamCode, Record<string, number>>>;
  statusFailures: Record<string, number>;
  signatureFailures: Record<string, number>;
  signatureMeta: Record<string, TeamConflictSignature>;
};

type FullGenerateRunOutcome = {
  success: boolean;
  result: GenerateResponse | null;
  violationCount: number;
  lockedAssignments?: LockedAssignments;
};

type FullGenerateProgress = {
  phaseIndex: number;
  phaseTotal: number;
  phaseLabel: string;
  detail: string;
  current: number;
  total: number;
  cycle?: number;
  subCycle?: number;
  subCycleTotal?: number;
  startedAtMs: number;
  updatedAtMs: number;
};

type Team34ProgressPayload = {
  phase: "team3" | "team4";
  message: string;
  team3Cycle: number;
  team3Cycles: number;
  attempt: number;
  attemptTotal: number;
  team3Attempt?: number;
};

type GenerateErrorInfo = {
  title: string;
  summary: string;
  reasons: string[];
  actions: string[];
  raw?: string;
};

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((v): v is string => typeof v === "string");
}

function buildGenerateErrorInfo(err: unknown): GenerateErrorInfo {
  const message = err instanceof Error ? err.message : String(err);
  if (message.startsWith("REQUEST_TIMEOUT")) {
    const timeoutSeconds = Number(message.split(":")[1] ?? 0);
    return {
      title: "요청 시간 초과",
      summary: "생성 요청이 제한 시간을 넘어 중단되었습니다.",
      reasons: [
        timeoutSeconds > 0
          ? `요청 제한 시간: ${timeoutSeconds}초`
          : "요청 제한 시간에 도달했습니다."
      ],
      actions: [
        "다시 시도해 주세요.",
        "같은 현상이 반복되면 제약을 조금 완화해 주세요."
      ],
      raw: message
    };
  }
  const isFetchError =
    message.includes("Failed to fetch") ||
    message.includes("NetworkError") ||
    message.includes("fetch failed") ||
    message === "TypeError: Failed to fetch";

  if (isFetchError) {
    return {
      title: "백엔드 연결 실패",
      summary: "스케줄 생성 API에 연결하지 못했습니다.",
      reasons: [`Request URL: ${API_BASE}/api/night/generate`, `Browser error: ${message}`],
      actions: [
        "먼저 start_mvp.bat 또는 run_backend.bat를 실행해 주세요.",
        "http://localhost:8000/health 응답을 확인해 주세요.",
        "실패하면 백엔드 터미널 로그에서 시작 오류를 확인해 주세요."
      ],
      raw: message
    };
  }

  if (message.startsWith("HTTP 400")) {
    return {
      title: "요청 값 오류",
      summary: "백엔드가 생성 입력을 거부했습니다.",
      reasons: [message],
      actions: [
        "숫자 범위를 확인해 주세요 (예: min <= max).",
        "일자/팀 제약 값 충돌이 없는지 확인해 주세요.",
        "필요하면 간격 같은 강한 제약을 완화 후 다시 시도해 주세요."
      ],
      raw: message
    };
  }

  if (message.startsWith("HTTP 500")) {
    return {
      title: "서버 오류",
      summary: "생성 중 백엔드 내부 오류가 발생했습니다.",
      reasons: [message],
      actions: ["백엔드 터미널 로그에서 정확한 예외를 확인해 주세요."],
      raw: message
    };
  }

  return {
    title: "생성 실패",
    summary: "생성 요청 중 예기치 못한 오류가 발생했습니다.",
    reasons: [message],
    actions: [
      "http://localhost:8000/health 상태를 확인해 주세요.",
      "같은 오류가 반복되면 오류 문구를 공유해 주세요."
    ],
    raw: message
  };
}

function resolveRequestTimeoutMs(payload: GeneratePayload): number {
  const solverSeconds = toNonNegativeInt(payload.settings?.solver_max_time_seconds, 0);
  const preferredTimeoutMs =
    solverSeconds > 0 ? solverSeconds * 1000 + REQUEST_TIMEOUT_GRACE_MS : REQUEST_TIMEOUT_MAX_MS;
  return Math.min(REQUEST_TIMEOUT_MAX_MS, Math.max(REQUEST_TIMEOUT_MIN_MS, preferredTimeoutMs));
}

function buildClientTimeoutResult(timeoutMs: number): GenerateResponse {
  return {
    status: "INFEASIBLE",
    assignments: {},
    derived_rest: {},
    totals: { perDay: {}, perNurse: {} },
    violations: [
      {
        severity: "WARNING",
        nurseId: "-",
        date: "-",
        rule: "REQUEST_TIMEOUT",
        message: `생성 요청 ${Math.floor(timeoutMs / 1000)}초 초과로 다음 시도로 넘어갔습니다.`
      }
    ],
    diagnostics: {
      client_timeout: true,
      client_timeout_ms: timeoutMs
    }
  };
}

function isClientTimeoutResult(response: GenerateResponse | null | undefined): boolean {
  if (!response) return false;
  const diagnostics = response.diagnostics as Record<string, unknown> | undefined;
  return diagnostics?.client_timeout === true;
}

function groupLabel(group: Nurse["group"]): string {
  if (group === "CHARTING") return "차팅";
  if (group === "ACTING") return "액팅";
  if (group === "DAY_KEEP") return "주간";
  return "나이트킵";
}

function nurseSubtitle(nurse: Nurse): string {
  return `${nurseTeamLabel(nurse.team)} ${groupLabel(nurse.group)}`;
}

function formatNurseNo(index: number): string {
  return String(index + 1).padStart(2, "0");
}

function preceptRelationLabel(value?: string): string {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (!normalized) return "-";
  return PRECEPT_RELATION_SET.has(normalized) ? normalized : "-";
}

function isNightAssignableNurse(nurse: Nurse): boolean {
  return nurse.can_night && !isDayOnlyNurse(nurse);
}

function isCountedNightForTotals(nurse: Nurse): boolean {
  return nurse.team !== "PRECEPTEE";
}

function toNonNegativeInt(value: unknown, fallback = 0): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return Math.max(0, Math.floor(fallback));
  return Math.max(0, Math.floor(parsed));
}

function defaultNightTargetForDateKey(dateKey: string, settings: NightSettings): number {
  const [totalMin, totalMax] = settings.total_night_range;
  const safeMin = toNonNegativeInt(totalMin, 0);
  const safeMax = toNonNegativeInt(totalMax, safeMin);
  const normalTarget = Math.max(safeMin, Math.min(safeMax, Math.round((safeMin + safeMax) / 2)));
  const isSundayOrPublicHoliday =
    isSundayByDateKey(dateKey) || Boolean(getHolidayMetaByDateKey(dateKey).isPublicHoliday);
  if (settings.enable_sunday_holiday_night_max && isSundayOrPublicHoliday) {
    return Math.max(normalTarget, toNonNegativeInt(settings.sunday_holiday_night_max, normalTarget));
  }
  return normalTarget;
}

function buildDailyShiftTargetsByDate(
  dateKeys: string[],
  settings: NightSettings
): Record<string, DailyShiftTarget> {
  const raw = settings.daily_shift_targets_by_date ?? {};
  const targets: Record<string, DailyShiftTarget> = {};
  for (const dayKey of dateKeys) {
    const baseN = defaultNightTargetForDateKey(dayKey, settings);
    const current = raw[dayKey];
    targets[dayKey] = {
      D: toNonNegativeInt(current?.D, 7),
      E: toNonNegativeInt(current?.E, 7),
      N: toNonNegativeInt(current?.N, baseN)
    };
  }
  return targets;
}

function severityLabel(severity: "ERROR" | "WARNING" | "INFO"): string {
  if (severity === "ERROR") return "오류";
  if (severity === "WARNING") return "경고";
  return "참고";
}

function dayLabelFromDateKey(dateKey: string): string {
  if (!dateKey || dateKey.length < 10) {
    return "";
  }
  const rawDay = Number(dateKey.slice(8, 10));
  if (!Number.isFinite(rawDay) || rawDay <= 0) {
    return "";
  }
  return `${rawDay}일`;
}

function violationSummaryKo(violation: Violation, nurseNoById: Record<string, string>): string {
  const nurseNo = violation.nurseId ? nurseNoById[violation.nurseId] ?? "" : "";
  const prefix = nurseNo ? `NO.${nurseNo}` : "공통";
  const dayLabel = dayLabelFromDateKey(violation.date);
  const daySuffix = dayLabel ? ` (${dayLabel})` : "";

  if (violation.rule === "EXACT6_PATTERN_SOFT") {
    if (violation.message.includes("[3,3]")) {
      return `${prefix} 기존 2연속 근무 -> 3연속 근무로 위반${daySuffix}`;
    }
    return `${prefix} 6회 근무는 2,2,2 패턴 권장 위반${daySuffix}`;
  }
  if (violation.rule === "RUN_GAP_HARD") {
    return `${prefix} 나이트 런 간격 위반${daySuffix}`;
  }
  if (violation.rule === "RUN1_SOFT") {
    return `${prefix} 1연속 나이트 발생${daySuffix}`;
  }
  if (violation.rule === "RUN2_STRICT_PATTERN_SOFT") {
    return `${prefix} 2연속 100% 개인 패턴 편차${daySuffix}`;
  }
  if (violation.rule === "RUN1_SOFT_SUMMARY" || violation.rule === "RUN3_SOFT_SUMMARY") {
    return violation.message;
  }
  if (violation.rule === "RUN4_PLUS_SUMMARY") {
    return `공통 ${violation.message}`;
  }
  if (violation.rule === "SECOND_REST_SOFT") {
    return `${prefix} 둘째 휴식일 선호 미충족${daySuffix}`;
  }
  if (violation.rule === "LOCK_HARD") {
    return `${prefix} 고정 근무 불일치${daySuffix}`;
  }
  if (violation.rule === "NIGHT_KEEP_REST_HARD") {
    return `${prefix} 나이트킵 런 후 휴식일 위반${daySuffix}`;
  }
  if (violation.rule === "NIGHT_KEEP_RUN2_CAP_HARD") {
    return `${prefix} 나이트킵 2연속 비율 상한 위반${daySuffix}`;
  }
  if (violation.rule === "CHARTING_RANGE_HARD") {
    return `공통 차팅 인원 범위 위반${daySuffix}`;
  }
  if (violation.rule === "ACTING_RANGE_HARD") {
    return `공통 액팅 인원 범위 위반${daySuffix}`;
  }
  if (violation.rule === "TOTAL_RANGE_HARD") {
    return `공통 일자별 총 나이트 인원 위반${daySuffix}`;
  }
  if (violation.rule === "TEAM_COVERAGE_HARD") {
    return `공통 팀별 최소 1명 배치 위반${daySuffix}`;
  }
  if (violation.rule === "INFEASIBLE_HINT") {
    return `공통 생성 불가 제약 충돌`;
  }
  if (violation.rule === "SOLVER_UNKNOWN_HINT") {
    return `공통 제한 시간 내 해를 찾지 못함`;
  }
  return `${prefix} ${severityLabel(violation.severity)}: ${violation.rule}${daySuffix}`;
}

function statusLabel(status: GenerateResponse["status"]): string {
  if (status === "OPTIMAL") return "최적";
  if (status === "FEASIBLE") return "가능";
  if (status === "UNKNOWN") return "탐색중단";
  return "불가";
}

function localizeDiagnosticText(text: string): string {
  const raw = String(text ?? "").trim();
  if (!raw) return "";

  const directRules: Array<{ pattern: RegExp; replace: string }> = [
    { pattern: /^Solver status:\s*([A-Z_]+).*$/i, replace: "Solver 상태: $1. 하드 제약 동시 만족 불가." },
    {
      pattern: /^Precept ghost sync is enabled.*$/i,
      replace: "프리셉트 고스트 동기화가 활성화됨(PRECEPTEE가 관계코드 기준 멘토 패턴을 따름)."
    },
    { pattern: /^run1=0% hard rule is enabled.*$/i, replace: "run1=0% 하드 규칙이 활성화됨(1연속 나이트 금지)." },
    { pattern: /^run4=0% hard rule is enabled.*$/i, replace: "run4=0% 하드 규칙이 활성화됨(4연속 이상 나이트 금지)." },
    { pattern: /^Staged hard daily-total targets are enabled\.$/i, replace: "단계별 일자 총원 하드 타깃이 활성화되어 있습니다." },
    {
      pattern: /^Staged hard daily-total lower bounds are enabled\.$/i,
      replace: "단계별 일자 총원 하드 하한이 활성화되어 있습니다."
    },
    {
      pattern: /^Staged hard daily-total upper bounds are enabled\.$/i,
      replace: "단계별 일자 총원 하드 상한이 활성화되어 있습니다."
    },
    {
      pattern: /^Strict run2=100 pattern is enabled.*$/i,
      replace: "run2=100 강한 선호 패턴이 활성화됨(짝수 나이트: 모두 2연속, 홀수 나이트: 3연속 1회 + 나머지 2연속)."
    },
    {
      pattern: /^Strict run2=100 mode is active.*$/i,
      replace: "run2=100 강한 선호 모드가 활성화되어 있습니다. 계속 실패하면 run2/run3 비율을 완화하세요."
    },
    {
      pattern: /^Check sunday_holiday_night_max.*$/i,
      replace: "sunday_holiday_night_max 값이 일자별 최소/커버 제약과 충돌하는지 확인하세요."
    },
    {
      pattern: /^Adjust team assignment or disable team nursing.*$/i,
      replace: "TEAM_1~TEAM_4 커버가 불가능하면 팀 배치를 조정하거나 팀 간호를 비활성화하세요."
    },
    {
      pattern: /^Enable TEAM_1 night work-day range.*$/i,
      replace: "TEAM_1 커버 안정화를 위해 TEAM_1 나이트 근무일 범위(예: 5~6일)를 활성화하세요."
    },
    {
      pattern: /^Auto-relax tried toggles\/min_nights reductions.*$/i,
      replace: "자동 완화(토글/min_nights 하향)를 시도했지만 여전히 불가능합니다. 일자별 최소 인원 또는 차단 요청을 줄여 보세요."
    },
    {
      pattern: /^Run ratio is fixed at run2=100%.*$/i,
      replace: "run2=100%는 매우 강한 소프트 목표입니다. 반복 실패 시 run2/run3 비율을 완화해 보세요."
    }
  ];

  for (const rule of directRules) {
    if (rule.pattern.test(raw)) {
      return raw.replace(rule.pattern, rule.replace);
    }
  }

  if (raw.includes("min_gap_days_between_night_runs")) {
    return "min_gap_days_between_night_runs 값을 낮춰 보세요.";
  }
  if (raw.includes("min_nights")) {
    return "개인별 min_nights를 낮추거나 차단 요청을 줄여 보세요.";
  }
  if (raw.includes("TEAM_1~TEAM_4")) {
    return "TEAM_1~TEAM_4 커버가 불가능하면 팀 배치를 조정하거나 팀 간호를 비활성화하세요.";
  }

  return raw;
}

function isSolvedStatus(status: GenerateResponse["status"]): boolean {
  return status === "OPTIMAL" || status === "FEASIBLE";
}

function teamLabel(team: TeamCode): string {
  return `${team.replace("TEAM_", "")}팀`;
}

function teamSeedOffset(team: TeamCode): number {
  if (team === "TEAM_1") return 11;
  if (team === "TEAM_2") return 23;
  if (team === "TEAM_3") return 37;
  return 53;
}

function stageBaseSolverSeconds(team: TeamCode): number {
  if (team === "TEAM_1") return 3;
  if (team === "TEAM_2") return 5;
  if (team === "TEAM_3") return 10;
  return 20;
}

function objectiveValueFromResult(data: GenerateResponse): number {
  const raw = (data.diagnostics as Record<string, unknown> | undefined)?.objective_value;
  const parsed = typeof raw === "number" ? raw : Number(raw);
  return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function failureFingerprint(data: GenerateResponse): string {
  const diagnostics = (data.diagnostics as Record<string, unknown> | undefined) ?? {};
  const solverStatusName = String(diagnostics.solver_status_name ?? data.status ?? "");
  const issues = toStringArray(diagnostics.issues).slice(0, 3).join("|");
  const hardViolations = Number(diagnostics.hard_constraint_violations ?? -1);
  return `${solverStatusName}::${issues}::${hardViolations}`;
}

function pickTeam4SolverSeconds(
  attempt: number,
  maxAttempts: number,
  baseSeconds = stageBaseSolverSeconds("TEAM_4")
): number {
  const earlyCut = Math.max(1, Math.floor(maxAttempts * 0.7));
  if (attempt <= earlyCut) return Math.max(1, baseSeconds);
  return Math.max(2, baseSeconds + 1);
}

function shuffleTeamOrder(seed: number): TeamCode[] {
  const arr: TeamCode[] = [...TEAM_SEQUENCE];
  let state = Math.max(1, Math.floor(seed % 2_147_483_647));
  const rand = () => {
    state = (state * 48271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function isTeamCode(value: string): value is TeamCode {
  return TEAM_SEQUENCE.includes(value as TeamCode);
}

function toUniqueArray<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function normalizeConflictIssueKey(text: string): string {
  return text
    .replace(DATE_KEY_PATTERN, "{DATE}")
    .replace(CORE_TEAM_PATTERN, "{TEAM}")
    .replace(/\d+/g, "{NUM}")
    .trim()
    .slice(0, 160);
}

function parseConflictSignals(result: GenerateResponse | null | undefined): {
  dates: string[];
  teams: TeamCode[];
  issues: string[];
  statusKey: string;
} {
  if (!result) {
    return { dates: [], teams: [], issues: [], statusKey: "UNKNOWN" };
  }
  const diagnostics = (result.diagnostics as Record<string, unknown> | undefined) ?? {};
  const rawIssues = toStringArray(diagnostics.issues);
  const violationMessages = (result.violations ?? []).map((item) => item.message ?? "");
  const sourceTexts = [...rawIssues, ...violationMessages];
  const dateCandidates = sourceTexts.flatMap((text) => text.match(DATE_KEY_PATTERN) ?? []);
  const teamCandidates = sourceTexts.flatMap((text) => text.match(CORE_TEAM_PATTERN) ?? []);
  const teams = toUniqueArray(teamCandidates).filter(isTeamCode);
  const issues = toUniqueArray(sourceTexts.map((text) => normalizeConflictIssueKey(String(text))).filter(Boolean));
  const solverStatusName = String(diagnostics.solver_status_name ?? result.status ?? "UNKNOWN").trim() || "UNKNOWN";
  return {
    dates: toUniqueArray(dateCandidates),
    teams,
    issues,
    statusKey: solverStatusName
  };
}

function parseTeamConflictSignatures(
  result: GenerateResponse | null | undefined,
  fallbackTeam?: TeamCode | null
): TeamConflictSignature[] {
  if (!result || !result.diagnostics || typeof result.diagnostics !== "object") {
    return [];
  }
  const diagnostics = result.diagnostics as Record<string, unknown>;
  const raw = diagnostics.conflict_signatures;
  if (!Array.isArray(raw)) return [];
  const signatures: TeamConflictSignature[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const day = String(obj.day ?? "").trim();
    const reason = String(obj.reason ?? "").trim() || "UNKNOWN";
    const teamRaw = String(obj.team ?? fallbackTeam ?? "").trim().toUpperCase();
    if (!day || !isTeamCode(teamRaw)) continue;
    signatures.push({
      team: teamRaw,
      day,
      reason,
      candidate_count: toNonNegativeInt(obj.candidate_count, 0),
      top_blocking_rules: toStringArray(obj.top_blocking_rules)
    });
  }
  return signatures;
}

function buildSignatureKey(signature: TeamConflictSignature): string {
  return `${signature.team}|${signature.day}|${signature.reason}`;
}

function getTopConflictSignatures(stats: ConflictStats, limit = 5): Array<{ signature: TeamConflictSignature; count: number }> {
  return Object.entries(stats.signatureFailures)
    .map(([key, count]) => ({ key, count, signature: stats.signatureMeta[key] }))
    .filter((item): item is { key: string; count: number; signature: TeamConflictSignature } => Boolean(item.signature))
    .sort((a, b) => b.count - a.count || a.signature.day.localeCompare(b.signature.day))
    .slice(0, limit)
    .map((item) => ({ signature: item.signature, count: item.count }));
}

function formatConflictTop5Summary(stats: ConflictStats): string {
  const top = getTopConflictSignatures(stats, 5);
  if (!top.length) return "핵심 충돌 TOP 5: 수집 중";
  return `핵심 충돌 TOP 5: ${top
    .map((item) => `${item.signature.day}/${item.signature.reason}/${item.count}회`)
    .join(" | ")}`;
}

function createConflictStats(): ConflictStats {
  return {
    teamFailures: {},
    dayFailures: {},
    issueFailures: {},
    teamDayFailures: {},
    statusFailures: {},
    signatureFailures: {},
    signatureMeta: {}
  };
}

function incrementCounter(map: Record<string, number>, key: string, delta = 1): void {
  if (!key) return;
  map[key] = (map[key] ?? 0) + delta;
}

function getTopConflictKeys(counter: Record<string, number>, limit: number): string[] {
  return Object.entries(counter)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key]) => key);
}

function getTeamFailureCount(stats: ConflictStats, team: TeamCode): number {
  return stats.teamFailures[team] ?? 0;
}

function reorderTeamsByConflict(baseOrder: TeamCode[], stats: ConflictStats): TeamCode[] {
  const baseIndex = new Map<TeamCode, number>(baseOrder.map((team, index) => [team, index]));
  return [...baseOrder].sort((left, right) => {
    const diff = getTeamFailureCount(stats, right) - getTeamFailureCount(stats, left);
    if (diff !== 0) return diff;
    return (baseIndex.get(left) ?? 0) - (baseIndex.get(right) ?? 0);
  });
}

function pickAdaptiveSolverSeconds(baseSeconds: number, attempt: number, pressure: number): number {
  const safeBase = Math.max(MIN_SOLVER_SECONDS, Math.floor(baseSeconds));
  const attemptBoost = Math.max(0, attempt - 1) * 2;
  const pressureBoost = Math.min(10, Math.floor(pressure / 2));
  return Math.max(MIN_SOLVER_SECONDS, Math.min(MAX_SOLVER_SECONDS, safeBase + attemptBoost + pressureBoost));
}

function highestConflictPressure(stats: ConflictStats): number {
  const topIssueCount = Math.max(0, ...Object.values(stats.issueFailures));
  const topTeamCount = Math.max(0, ...TEAM_SEQUENCE.map((team) => getTeamFailureCount(stats, team)));
  return Math.max(topIssueCount, topTeamCount);
}

function conflictHintSummary(stats: ConflictStats): string {
  const topSignature = getTopConflictSignatures(stats, 1)[0];
  if (topSignature) {
    const { signature, count } = topSignature;
    return `핵심 충돌: ${teamLabel(signature.team)} ${count}회 (${signature.day}, ${signature.reason})`;
  }
  const topTeam = TEAM_SEQUENCE.map((team) => ({ team, score: getTeamFailureCount(stats, team) }))
    .sort((a, b) => b.score - a.score)[0];
  const topDay = getTopConflictKeys(stats.dayFailures, 1)[0];
  if (!topTeam || topTeam.score <= 0) {
    return "충돌 통계 수집 중";
  }
  if (!topDay) {
    return `핵심 충돌: ${teamLabel(topTeam.team)} ${topTeam.score}회`;
  }
  return `핵심 충돌: ${teamLabel(topTeam.team)} ${topTeam.score}회 / ${topDay}`;
}

function isSundayByDateKey(dateKey: string): boolean {
  return new Date(`${dateKey}T12:00:00`).getDay() === 0;
}

function parsePrevLastNightDayValue(value: unknown): number | undefined {
  const raw = String(value ?? "").trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return undefined;
  const safe = Math.floor(parsed);
  if (safe > -1 || safe < -5) return undefined;
  return safe;
}

function buildBoundaryInputsFromSettings(
  nurses: Nurse[],
  settings: NightSettings
): { boundaryPrev3?: Record<string, string[]>; boundaryPrevLastNightByNurse?: Record<string, number> } {
  const rawMap = settings.prev_last_night_day_by_nurse ?? {};
  const boundaryPrev3: Record<string, string[]> = {};
  const boundaryPrevLastNightByNurse: Record<string, number> = {};
  for (const nurse of nurses) {
    const offset = parsePrevLastNightDayValue(rawMap[nurse.id]);
    if (offset === undefined) {
      continue;
    }
    boundaryPrevLastNightByNurse[nurse.id] = offset;
    if (offset === -1) {
      boundaryPrev3[nurse.id] = ["", "", "N"];
    } else if (offset === -2) {
      boundaryPrev3[nurse.id] = ["", "N", ""];
    } else if (offset === -3) {
      boundaryPrev3[nurse.id] = ["N", "", ""];
    }
  }
  return {
    boundaryPrev3: Object.keys(boundaryPrev3).length ? boundaryPrev3 : undefined,
    boundaryPrevLastNightByNurse: Object.keys(boundaryPrevLastNightByNurse).length
      ? boundaryPrevLastNightByNurse
      : undefined
  };
}

export default function SchedulePage() {
  const [yearMonth, setYearMonth] = useState<YearMonth>({ year: 2026, month: 1 });
  const [settings, setSettings] = useState<NightSettings>(applySettingsDefaults(null));
  const [nurses, setNurses] = useState<Nurse[]>([]);
  const [requests, setRequests] = useState<RequestsMap>({});
  const [result, setResult] = useState<GenerateResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingAction, setLoadingAction] = useState<LoadingAction | null>(null);
  const [error, setError] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [errorInfo, setErrorInfo] = useState<GenerateErrorInfo | null>(null);
  const [backendStatus, setBackendStatus] = useState<"unknown" | "ok" | "fail">("unknown");
  const [isCheckingBackend, setIsCheckingBackend] = useState<boolean>(false);
  const [sequenceLockedAssignments, setSequenceLockedAssignments] = useState<LockedAssignments>({});
  const [sequenceGeneratedTeams, setSequenceGeneratedTeams] = useState<TeamCode[]>([]);
  const [pendingTeamToSave, setPendingTeamToSave] = useState<TeamCode | null>(null);
  const [fullGenerateProgress, setFullGenerateProgress] = useState<FullGenerateProgress | null>(null);
  const [fullGenerateNowMs, setFullGenerateNowMs] = useState<number>(Date.now());
  const [perfectGenerateAttempt, setPerfectGenerateAttempt] = useState<number>(0);

  useEffect(() => {
    const ym = loadYearMonth();
    const lastGeneratedSnapshot = loadLastGeneratedScheduleSnapshot();
    const storedSettings = loadSettings();
    const loadedSettings = applySettingsDefaults(storedSettings);
    const parsedTotal = Number(loadedSettings.total_nurses);
    const parsedCharting = Number(loadedSettings.charting_count);
    const parsedActing = Number(loadedSettings.acting_count);
    const safeTotal = Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.floor(parsedTotal) : 40;
    const safeCharting = Number.isFinite(parsedCharting) && parsedCharting >= 0 ? Math.floor(parsedCharting) : 14;
    const safeActing = Number.isFinite(parsedActing) && parsedActing >= 0 ? Math.floor(parsedActing) : 24;

    const storedNurses = loadNurses();
    const baseNurses = storedNurses ?? createAutoNurses(safeTotal, safeCharting, safeActing);
    const loadedNurses = normalizeSpecialNurses(baseNurses);
    const baseRequests = loadRequests() ?? {};
    const loadedRequests = applyAutoDayOnlyRequests(baseRequests, loadedNurses, ym.year, ym.month);

    if (!storedNurses || loadedNurses !== baseNurses) saveNurses(loadedNurses);
    if (!storedSettings) saveSettings(loadedSettings);
    if (loadedRequests !== baseRequests) saveRequests(loadedRequests);

    setYearMonth(ym);
    setSettings(loadedSettings);
    setNurses(loadedNurses);
    setRequests(loadedRequests);
    if (
      lastGeneratedSnapshot &&
      lastGeneratedSnapshot.year === ym.year &&
      lastGeneratedSnapshot.month === ym.month
    ) {
      setResult(lastGeneratedSnapshot.result);
      setSequenceLockedAssignments(lastGeneratedSnapshot.lockedAssignments ?? {});
    }
  }, []);

  useEffect(() => {
    if (!result) {
      return;
    }
    const snapshot: SavedScheduleSnapshot = {
      year: yearMonth.year,
      month: yearMonth.month,
      result,
      lockedAssignments: sequenceLockedAssignments,
      savedAt: new Date().toISOString()
    };
    saveLastGeneratedScheduleSnapshot(snapshot);
  }, [result, sequenceLockedAssignments, yearMonth.year, yearMonth.month]);

  const checkBackendHealth = async () => {
    setIsCheckingBackend(true);
    let timeoutHandle: number | null = null;
    try {
      const abortController = new AbortController();
      timeoutHandle = window.setTimeout(() => abortController.abort(), HEALTH_CHECK_TIMEOUT_MS);
      const response = await fetch(`${API_BASE}/health`, {
        method: "GET",
        signal: abortController.signal
      });
      setBackendStatus(response.ok ? "ok" : "fail");
    } catch {
      setBackendStatus("fail");
    } finally {
      if (timeoutHandle !== null) {
        window.clearTimeout(timeoutHandle);
      }
      setIsCheckingBackend(false);
    }
  };

  useEffect(() => {
    void checkBackendHealth();
  }, []);

  useEffect(() => {
    if (!fullGenerateProgress || (loadingAction !== "all" && loadingAction !== "perfect")) {
      return;
    }
    const timer = window.setInterval(() => {
      setFullGenerateNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [fullGenerateProgress, loadingAction]);

  const dateKeys = useMemo(() => getDateKeys(yearMonth.year, yearMonth.month), [yearMonth.year, yearMonth.month]);
  const dayNumbers = useMemo(
    () => Array.from({ length: getDaysInMonth(yearMonth.year, yearMonth.month) }, (_, i) => i + 1),
    [yearMonth.year, yearMonth.month]
  );
  const NO_COL_WIDTH = 48;
  const NAME_COL_WIDTH = 128;
  const DAY_COL_WIDTH = 48;
  const COUNT_COL_WIDTH = 40;
  const REMAIN_COL_WIDTH = 64;
  const PRECEPT_COL_WIDTH = 56;
  const tableTotalWidth = useMemo(
    () =>
      NO_COL_WIDTH +
      NAME_COL_WIDTH +
      dateKeys.length * DAY_COL_WIDTH +
      COUNT_COL_WIDTH * 3 +
      REMAIN_COL_WIDTH +
      PRECEPT_COL_WIDTH,
    [dateKeys.length]
  );
  const holidayMetaByDateKey = useMemo(
    () =>
      Object.fromEntries(dateKeys.map((dayKey) => [dayKey, getHolidayMetaByDateKey(dayKey)])) as Record<
        string,
        ReturnType<typeof getHolidayMetaByDateKey>
      >,
    [dateKeys]
  );
  const weekdayByDateKey = useMemo(
    () => Object.fromEntries(dateKeys.map((dayKey) => [dayKey, getWeekdayKoByDateKey(dayKey)])) as Record<string, string>,
    [dateKeys]
  );
  const yearOptions = useMemo(() => Array.from({ length: 11 }, (_, i) => yearMonth.year - 5 + i), [yearMonth.year]);
  const monthOptions = useMemo(() => Array.from({ length: 12 }, (_, i) => i + 1), []);
  const fiveRowDividerClass = (rowIndex: number) =>
    (rowIndex + 1) % 5 === 0 ? "border-b-2 border-b-slate-300" : "";
  const nurseNoById = useMemo(() => {
    const map: Record<string, string> = {};
    nurses.forEach((nurse, index) => {
      map[nurse.id] = formatNurseNo(index);
    });
    return map;
  }, [nurses]);
  const dailyShiftTargetsByDate = useMemo(
    () => buildDailyShiftTargetsByDate(dateKeys, settings),
    [dateKeys, settings]
  );
  const finalDailyTargetByDate = useMemo(() => {
    const byDate: Record<string, number> = {};
    for (const dayKey of dateKeys) {
      byDate[dayKey] = toNonNegativeInt(dailyShiftTargetsByDate[dayKey]?.N, 0);
    }
    return byDate;
  }, [dateKeys, dailyShiftTargetsByDate]);
  const teamNightAssignableIds = useMemo(() => {
    const byTeam: Record<TeamCode, string[]> = { TEAM_1: [], TEAM_2: [], TEAM_3: [], TEAM_4: [] };
    for (const nurse of nurses) {
      if (!isNightAssignableNurse(nurse)) continue;
      if (nurse.team === "TEAM_1" || nurse.team === "TEAM_2" || nurse.team === "TEAM_3" || nurse.team === "TEAM_4") {
        byTeam[nurse.team].push(nurse.id);
      }
    }
    return byTeam;
  }, [nurses]);
  const nurseById = useMemo(() => {
    const map = new Map<string, Nurse>();
    for (const nurse of nurses) {
      map.set(nurse.id, nurse);
    }
    return map;
  }, [nurses]);

  const nurseNightRange = (nurse: Nurse): { min: number; max: number } => {
    if (!nurse.can_night || isDayOnlyNurse(nurse)) return { min: 0, max: 0 };
    if (nurse.group === "NIGHT_KEEP") {
      const fixed = Math.max(0, Math.floor(settings.night_keep_work_days_per_nurse));
      return { min: fixed, max: fixed };
    }
    const hasPersonal = nurse.min_nights !== undefined || nurse.max_nights !== undefined;
    if (hasPersonal) {
      const rawMin = Math.max(0, Math.floor(nurse.min_nights ?? settings.min_nights));
      const rawMax = Math.max(0, Math.floor(nurse.max_nights ?? settings.max_nights));
      return { min: Math.min(rawMin, rawMax), max: Math.max(rawMin, rawMax) };
    }
    if (settings.enable_team1_night_work_days && nurse.team === "TEAM_1") {
      const teamMin = Math.max(0, Math.floor(settings.team1_night_work_days_min));
      const teamMax = Math.max(0, Math.floor(settings.team1_night_work_days_max));
      return { min: Math.min(teamMin, teamMax), max: Math.max(teamMin, teamMax) };
    }
    const min = Math.max(0, Math.floor(settings.min_nights));
    const max = Math.max(0, Math.floor(settings.max_nights));
    return { min: Math.min(min, max), max: Math.max(min, max) };
  };

  const prioritizeExact6PatternSearch = false;

  const runIncrementalLockedCheck = (
    prevLocked: LockedAssignments,
    nextLocked: LockedAssignments,
    options?: { remainingTeams?: TeamCode[]; strictFinalTarget?: boolean; relaxRemainingSlotsBy?: number }
  ): { ok: boolean; reason?: string } => {
    const changedNurseIds: string[] = [];
    const changedDaySet = new Set<number>();
    for (const nurse of nurses) {
      const nurseId = nurse.id;
      let nurseChanged = false;
      for (let dIdx = 0; dIdx < dateKeys.length; dIdx += 1) {
        const dayKey = dateKeys[dIdx];
        const beforeCode = prevLocked[nurseId]?.[dayKey] === "N" ? "N" : "";
        const afterCode = nextLocked[nurseId]?.[dayKey] === "N" ? "N" : "";
        if (beforeCode !== afterCode) {
          nurseChanged = true;
          changedDaySet.add(dIdx);
        }
      }
      if (nurseChanged) changedNurseIds.push(nurseId);
    }
    if (!changedNurseIds.length || !changedDaySet.size) {
      return { ok: true };
    }

    const localRadius = Math.max(2, Math.min(5, Math.floor(settings.min_gap_days_between_night_runs / 2) + 1));
    const scopedDaySet = new Set<number>();
    for (const dIdx of changedDaySet.values()) {
      const from = Math.max(0, dIdx - localRadius);
      const to = Math.min(dateKeys.length - 1, dIdx + localRadius);
      for (let idx = from; idx <= to; idx += 1) scopedDaySet.add(idx);
    }
    const scopedDays = Array.from(scopedDaySet.values()).sort((a, b) => a - b);

    const remainingTeams = (options?.remainingTeams ?? []).filter((team) => teamNightAssignableIds[team].length > 0);
    const relaxRemainingSlotsBy = Math.max(0, options?.relaxRemainingSlotsBy ?? 0);
    const remainingMaxCapacityPerDay = remainingTeams.reduce((sum, team) => {
      return sum + teamNightAssignableIds[team].length;
    }, 0);
    const canNursePossiblyWorkDay = (nurseId: string, dIdx: number): boolean => {
      const nurse = nurseById.get(nurseId);
      if (!nurse || !isNightAssignableNurse(nurse)) return false;
      const dayKey = dateKeys[dIdx];
      const lockedCode = nextLocked[nurseId]?.[dayKey];
      if (lockedCode === "N") return false;
      if (lockedCode === "") return false;

      const request = getDayRequest(requests, nurseId, dayKey);
      if (request.requested_off || request.fixed_event !== "NONE" || Boolean(request.request_code)) return false;
      if (settings.forbid_night_before_requested_off && dIdx + 1 < dateKeys.length) {
        const requestNext = getDayRequest(requests, nurseId, dateKeys[dIdx + 1]);
        if (requestNext.requested_off) return false;
      }
      if (settings.forbid_night_before_fixed_event && dIdx + 1 < dateKeys.length) {
        const requestNext = getDayRequest(requests, nurseId, dateKeys[dIdx + 1]);
        if (requestNext.fixed_event !== "NONE") return false;
      }

      const prevOffset = parsePrevLastNightDayValue(settings.prev_last_night_day_by_nurse?.[nurseId]);
      if (prevOffset === -1 && (dIdx === 0 || dIdx === 1)) return false;
      if (prevOffset === -2 && dIdx === 0) return false;
      const gapDaysSetting = Math.max(0, settings.min_gap_days_between_night_runs);
      if (prevOffset !== undefined && gapDaysSetting > 0) {
        const earliestStartIdx = Math.max(0, prevOffset + gapDaysSetting + 1);
        if (dIdx < earliestStartIdx) return false;
      }
      return true;
    };
    for (const dIdx of scopedDays) {
      const dayKey = dateKeys[dIdx];
      let assignedTotal = 0;
      for (const nurse of nurses) {
        if (!isCountedNightForTotals(nurse)) continue;
        if (nextLocked[nurse.id]?.[dayKey] === "N") assignedTotal += 1;
      }
      const targetTotal = finalDailyTargetByDate[dayKey] ?? 0;
      if (assignedTotal > targetTotal) {
        return { ok: false, reason: `${dayKey} 인원 초과(${assignedTotal}/${targetTotal})` };
      }
      if (options?.strictFinalTarget && assignedTotal !== targetTotal) {
        return { ok: false, reason: `${dayKey} 최종 인원 불일치(${assignedTotal}/${targetTotal})` };
      }
      const remainingSlots = targetTotal - assignedTotal;
      if (remainingTeams.length > 0 && remainingSlots + relaxRemainingSlotsBy < remainingTeams.length) {
        return {
          ok: false,
          reason: `${dayKey} 남은 슬롯 부족(${remainingSlots}+완화${relaxRemainingSlotsBy} < 남은팀 최소 ${remainingTeams.length})`
        };
      }
      if (remainingTeams.length > 0 && remainingSlots > remainingMaxCapacityPerDay) {
        return {
          ok: false,
          reason: `${dayKey} 남은 슬롯 과다(${remainingSlots} > 남은팀 최대 ${remainingMaxCapacityPerDay})`
        };
      }
      if (remainingTeams.length > 0) {
        let totalDayCandidates = 0;
        for (const team of remainingTeams) {
          let teamDayCandidates = 0;
          for (const nurseId of teamNightAssignableIds[team]) {
            if (canNursePossiblyWorkDay(nurseId, dIdx)) {
              teamDayCandidates += 1;
              totalDayCandidates += 1;
            }
          }
          if (teamDayCandidates < 1) {
            return {
              ok: false,
              reason: `${dayKey} ${teamLabel(team)} 일자 후보 부족(0명)`
            };
          }
        }
        if (assignedTotal + totalDayCandidates < targetTotal) {
          return {
            ok: false,
            reason: `${dayKey} 일자 자원 부족(확정${assignedTotal}+후보${totalDayCandidates} < 목표${targetTotal})`
          };
        }
      }
    }

    if (remainingTeams.length > 0) {
      const remainingNurseIds = Array.from(
        new Set(remainingTeams.flatMap((team) => teamNightAssignableIds[team]))
      );
      let remainingSlotsTotal = 0;
      for (const dayKey of dateKeys) {
        let assignedTotal = 0;
        for (const nurse of nurses) {
          if (!isCountedNightForTotals(nurse)) continue;
          if (nextLocked[nurse.id]?.[dayKey] === "N") assignedTotal += 1;
        }
        remainingSlotsTotal += Math.max(0, (finalDailyTargetByDate[dayKey] ?? 0) - assignedTotal);
      }
      let mandatoryMinTotal = 0;
      let possibleMaxTotal = 0;
      for (const nurseId of remainingNurseIds) {
        const nurse = nurseById.get(nurseId);
        if (!nurse) continue;
        const { min, max } = nurseNightRange(nurse);
        let lockedN = 0;
        for (const dayKey of dateKeys) {
          if (nextLocked[nurseId]?.[dayKey] === "N") lockedN += 1;
        }
        mandatoryMinTotal += Math.max(0, min - lockedN);
        possibleMaxTotal += Math.max(0, max - lockedN);
      }
      if (mandatoryMinTotal > remainingSlotsTotal + relaxRemainingSlotsBy) {
        return {
          ok: false,
          reason: `잔여 의무근무 과다(${mandatoryMinTotal} > 잔여슬롯 ${remainingSlotsTotal})`
        };
      }
      if (possibleMaxTotal < remainingSlotsTotal) {
        return {
          ok: false,
          reason: `잔여 최대근무 부족(${possibleMaxTotal} < 잔여슬롯 ${remainingSlotsTotal})`
        };
      }
    }

    const scopedDayIndexSet = new Set(scopedDays);
    const gapDays = Math.max(0, settings.min_gap_days_between_night_runs);
    for (const nurseId of changedNurseIds) {
      const row = dateKeys.map((dayKey) => (nextLocked[nurseId]?.[dayKey] === "N" ? 1 : 0));
      const prevOffset = parsePrevLastNightDayValue(settings.prev_last_night_day_by_nurse?.[nurseId]);
      if (prevOffset === -1 && ((row[0] ?? 0) === 1 || (row[1] ?? 0) === 1)) {
        return { ok: false, reason: `${nurseId} 경계(-1) 위반` };
      }
      if (prevOffset === -2 && (row[0] ?? 0) === 1) {
        return { ok: false, reason: `${nurseId} 경계(-2) 위반` };
      }

      let streak = 0;
      for (let dIdx = 0; dIdx < row.length; dIdx += 1) {
        if (row[dIdx] === 1) {
          streak += 1;
          if (streak > 3) {
            const start = dIdx - streak + 1;
            let overlapsScope = false;
            for (let k = start; k <= dIdx; k += 1) {
              if (scopedDayIndexSet.has(k)) {
                overlapsScope = true;
                break;
              }
            }
            if (overlapsScope) {
              return { ok: false, reason: `${nurseId} 4연속 이상 발생` };
            }
          }
        } else {
          streak = 0;
        }
      }

      if (gapDays > 0) {
        const runs: Array<{ start: number; end: number }> = [];
        let runStart = -1;
        for (let dIdx = 0; dIdx < row.length; dIdx += 1) {
          if (row[dIdx] === 1 && runStart < 0) runStart = dIdx;
          if (row[dIdx] === 0 && runStart >= 0) {
            runs.push({ start: runStart, end: dIdx - 1 });
            runStart = -1;
          }
        }
        if (runStart >= 0) runs.push({ start: runStart, end: row.length - 1 });
        for (let i = 0; i + 1 < runs.length; i += 1) {
          const prevEnd = runs[i].end;
          const nextStart = runs[i + 1].start;
          const offBetween = nextStart - prevEnd - 1;
          if (offBetween < gapDays && (scopedDayIndexSet.has(prevEnd) || scopedDayIndexSet.has(nextStart))) {
            return { ok: false, reason: `${nurseId} 런간격 위반(${offBetween} < ${gapDays})` };
          }
        }
        if (prevOffset !== undefined && runs.length > 0) {
          const firstStart = runs[0].start;
          const offFromBoundary = firstStart - prevOffset - 1;
          if (offFromBoundary < gapDays && scopedDayIndexSet.has(firstStart)) {
            return {
              ok: false,
              reason: `${nurseId} 경계 런간격 위반(${offFromBoundary} < ${gapDays})`
            };
          }
        }
      }
    }

    return { ok: true };
  };

  const buildBasePayload = (): GeneratePayload => {
    const holidayDates = dateKeys.filter((dayKey) => holidayMetaByDateKey[dayKey]?.isPublicHoliday);
    const boundaryInputs = buildBoundaryInputsFromSettings(nurses, settings);
    return {
      year: yearMonth.year,
      month: yearMonth.month,
      settings: {
        ...settings,
        auto_relax_on_infeasible: true,
        debug_violation_logs: true,
        solver_log_search_progress: false
      },
      nurses: normalizeSpecialNurses(nurses).map((nurse) => (isNightAssignableNurse(nurse) ? nurse : { ...nurse, can_night: false })),
      requests: applyAutoDayOnlyRequests(requests, nurses, yearMonth.year, yearMonth.month),
      boundaryPrev3: boundaryInputs.boundaryPrev3,
      boundaryPrevLastNightByNurse: boundaryInputs.boundaryPrevLastNightByNurse,
      holidayDates,
      stageDailyHardTargetByDate: finalDailyTargetByDate
    };
  };

  const requestGenerate = async (payload: GeneratePayload): Promise<GenerateResponse> => {
    const timeoutMs = resolveRequestTimeoutMs(payload);
    const abortController = new AbortController();
    const timeoutHandle = window.setTimeout(() => {
      abortController.abort();
    }, timeoutMs);
    try {
      const response = await fetch(`${API_BASE}/api/night/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: abortController.signal
      });
      if (!response.ok) {
        const text = await response.text();
        let detail = text;
        try {
          const parsed = JSON.parse(text) as { detail?: string };
          detail = parsed.detail ?? text;
        } catch {
          // keep raw text
        }
        throw new Error(`HTTP ${response.status}: ${detail}`);
      }
      return (await response.json()) as GenerateResponse;
    } catch (err) {
      const name = typeof err === "object" && err && "name" in err ? String(err.name) : "";
      if (name === "AbortError") {
        return buildClientTimeoutResult(timeoutMs);
      }
      throw err;
    } finally {
      window.clearTimeout(timeoutHandle);
    }
  };

  const buildStagedTeamPayload = (
    team: TeamCode,
    lockedAssignments: LockedAssignments,
    options?: {
      solverRandomSeed?: number;
      relaxTeam3Bounds?: boolean;
      solverMaxTimeSeconds?: number;
      solverStopAfterFirstSolution?: boolean;
      solverWorkers?: number;
      solverLogSearchProgress?: boolean;
      fastRetryMode?: boolean;
      stageDailyTargetWeight?: number;
      conflictDayPriority?: string[];
      conflictTeamPriority?: TeamCode[];
      remainingTeams?: TeamCode[];
    }
  ): GeneratePayload => {
    const basePayload = buildBasePayload();
    const includeNightKeep = team === "TEAM_1";
    const isFinalStage = team === "TEAM_4";
    const solverRandomSeed = options?.solverRandomSeed;
    const relaxTeam3Bounds = options?.relaxTeam3Bounds === true;
    const solverMaxTimeSeconds = options?.solverMaxTimeSeconds;
    const solverStopAfterFirstSolution = options?.solverStopAfterFirstSolution;
    const solverWorkers = options?.solverWorkers;
    const solverLogSearchProgress = options?.solverLogSearchProgress;
    const fastRetryMode = options?.fastRetryMode === true;
    const stageDailyTargetWeight = options?.stageDailyTargetWeight ?? (isFinalStage ? 600 : 1200);
    const conflictDayPriority = options?.conflictDayPriority ?? [];
    const conflictTeamPriority = options?.conflictTeamPriority ?? [];
    const remainingTeams = toUniqueArray((options?.remainingTeams ?? []).filter((code) => code !== team));
    const countedNurseIdsForTotals = new Set(
      basePayload.nurses.filter((nurse) => isCountedNightForTotals(nurse)).map((nurse) => nurse.id)
    );
    const countedNurseCountForTotals = countedNurseIdsForTotals.size;
    const countLockedNightsForDay = (dayKey: string): number => {
      let count = 0;
      for (const nurseId of countedNurseIdsForTotals) {
        if (lockedAssignments[nurseId]?.[dayKey] === "N") count += 1;
      }
      return count;
    };
    const teamAssignableNurses = basePayload.nurses.filter((nurse) => nurse.team === team && nurse.can_night);
    const stageAssignableNurses = basePayload.nurses.filter(
      (nurse) => nurse.can_night && (nurse.team === team || (includeNightKeep && nurse.group === "NIGHT_KEEP"))
    );
    const targetTeamIds = new Set(stageAssignableNurses.map((nurse) => nurse.id));
    const teamAssignableCount = teamAssignableNurses.length;
    if (teamAssignableCount < 1) {
      throw new Error(`${teamLabel(team)}에 나이트 가능 인원이 없습니다.`);
    }
    const stageAssignableCount = stageAssignableNurses.length;
    const teamDailyMax = Math.max(1, stageAssignableCount);
    const teamIndex = TEAM_SEQUENCE.indexOf(team);
    const remainingTeamsCount = Math.max(1, TEAM_SEQUENCE.length - teamIndex);
    const stageProgress = (teamIndex + 1) / TEAM_SEQUENCE.length;
    const lockedDailyMax = dateKeys.reduce((accMax, dayKey) => Math.max(accMax, countLockedNightsForDay(dayKey)), 0);
    const stageDailyMax = Math.min(countedNurseCountForTotals, lockedDailyMax + teamDailyMax);
    const stageDailyTargetByDate: Record<string, number> = {};
    const stageDailyHardTargetByDate: Record<string, number> = {};
    const stageDailyHardMinByDate: Record<string, number> = {};
    const stageDailyHardMaxByDate: Record<string, number> = {};
    const disableStageHardBounds = fastRetryMode && !isFinalStage;
    for (const dayKey of dateKeys) {
      const lockedCount = countLockedNightsForDay(dayKey);
      const finalTarget = toNonNegativeInt(finalDailyTargetByDate[dayKey], 0);
      const neededRemaining = Math.max(0, finalTarget - lockedCount);
      const minExpectedAdd = Math.floor(neededRemaining / remainingTeamsCount);
      const expectedAdd = Math.round(neededRemaining / remainingTeamsCount);
      const minTotalForStage = Math.min(countedNurseCountForTotals, lockedCount + minExpectedAdd);
      const maxTotalForStage = Math.min(countedNurseCountForTotals, lockedCount + teamDailyMax);
      const remainingTeamsAfterStage = Math.max(0, TEAM_SEQUENCE.length - (teamIndex + 1));
      const progressMinBase = Math.floor(finalTarget * stageProgress);
      let progressMinTarget = progressMinBase;
      if (team === "TEAM_2") {
        progressMinTarget = Math.max(0, progressMinBase - 1);
      }
      if (team === "TEAM_3" && relaxTeam3Bounds) {
        progressMinTarget = Math.max(0, progressMinTarget - 1);
      }
      const progressMaxTarget = Math.ceil(finalTarget * stageProgress);
      const hardMinForStage = Math.min(
        countedNurseCountForTotals,
        Math.max(lockedCount, progressMinTarget)
      );
      const maxByFutureSlots = Math.max(hardMinForStage, finalTarget - remainingTeamsAfterStage);
      let hardMaxForStage = Math.min(finalTarget, Math.max(hardMinForStage, progressMaxTarget, maxByFutureSlots));
      if (!fastRetryMode && team === "TEAM_2") {
        hardMaxForStage = Math.min(hardMaxForStage, 5);
      }
      if (!fastRetryMode && team === "TEAM_3") {
        const isSundayOrPublicHoliday =
          isSundayByDateKey(dayKey) || Boolean(holidayMetaByDateKey[dayKey]?.isPublicHoliday);
        const team3HardCap = relaxTeam3Bounds && isSundayOrPublicHoliday ? 6 : 5;
        hardMaxForStage = Math.min(hardMaxForStage, team3HardCap);
      }
      const stageTarget = Math.max(
        minTotalForStage,
        Math.min(maxTotalForStage, lockedCount + expectedAdd)
      );
      stageDailyTargetByDate[dayKey] = Math.max(
        hardMinForStage,
        Math.min(hardMaxForStage, stageTarget)
      );
      if (isFinalStage) {
        stageDailyHardTargetByDate[dayKey] = finalTarget;
      } else if (!disableStageHardBounds) {
        stageDailyHardMinByDate[dayKey] = hardMinForStage;
        stageDailyHardMaxByDate[dayKey] = hardMaxForStage;
      }
    }
    const stageTotalUpperBound = isFinalStage ? countedNurseCountForTotals : stageDailyMax;
    const stagedSettings: NightSettings = {
      ...basePayload.settings,
      // Staged team generation: keep only target team flexible for this step.
      // TEAM_1 step also includes NIGHT_KEEP pool.
      enable_team_nursing: false,
      stage_require_daily_coverage: true,
      exempt_night_keep_from_run_gap: includeNightKeep ? true : basePayload.settings.exempt_night_keep_from_run_gap,
      enable_charting_night_range: false,
      enable_acting_night_range: false,
      enable_sunday_holiday_night_max: false,
      total_night_range: [0, stageTotalUpperBound]
    };
    stagedSettings.use_most_constrained_first = true;
    stagedSettings.use_shuffled_heuristic = true;
    if (typeof solverRandomSeed === "number" && Number.isFinite(solverRandomSeed)) {
      stagedSettings.solver_random_seed = Math.max(1, Math.floor(solverRandomSeed));
      stagedSettings.solver_randomize_search = true;
    }
    if (typeof solverMaxTimeSeconds === "number" && Number.isFinite(solverMaxTimeSeconds)) {
      stagedSettings.solver_max_time_seconds = Math.max(1, Math.floor(solverMaxTimeSeconds));
      stagedSettings.solver_randomize_search = true;
    }
    if (typeof solverWorkers === "number" && Number.isFinite(solverWorkers)) {
      stagedSettings.solver_workers = Math.max(1, Math.floor(solverWorkers));
    }
    if (typeof solverLogSearchProgress === "boolean") {
      stagedSettings.solver_log_search_progress = solverLogSearchProgress;
    }
    if (typeof solverStopAfterFirstSolution === "boolean") {
      stagedSettings.solver_stop_after_first_solution = solverStopAfterFirstSolution;
    }
    if (conflictDayPriority.length) {
      stagedSettings.conflict_day_priority = conflictDayPriority;
    }
    if (conflictTeamPriority.length) {
      stagedSettings.conflict_team_priority = conflictTeamPriority;
    }
    if (remainingTeams.length) {
      stagedSettings.stage_remaining_team_codes = remainingTeams;
    }
    stagedSettings.stage_remaining_team_min_per_day = 1;
    if (fastRetryMode) {
      stagedSettings.prefer_second_rest_day = false;
      stagedSettings.prefer_second_rest_day_weight = 0;
      stagedSettings.objective_weights = {
        ...stagedSettings.objective_weights,
        run1: 0,
        dev2: 0,
        dev3: 0,
        fair: 0,
        night_keep_run2_pref: 0
      };
    }

    return {
      ...basePayload,
      settings: stagedSettings,
      nurses: basePayload.nurses.map((nurse) =>
        targetTeamIds.has(nurse.id)
          ? nurse
          : {
              ...nurse,
              can_night: false,
              min_nights: 0,
              max_nights: 0
            }
      ),
      lockedAssignments,
      stageTeamCode: team,
      stageDailyTargetByDate,
      stageDailyHardTargetByDate: isFinalStage ? stageDailyHardTargetByDate : undefined,
      stageDailyHardMinByDate:
        isFinalStage || disableStageHardBounds ? undefined : stageDailyHardMinByDate,
      stageDailyHardMaxByDate:
        isFinalStage || disableStageHardBounds ? undefined : stageDailyHardMaxByDate,
      stageDailyTargetWeight
    };
  };

  const lockTeamFromResult = (
    currentLocked: LockedAssignments,
    stepResult: GenerateResponse,
    team: TeamCode
  ): LockedAssignments => {
    // TEAM_4 is final stage; backend may repair previous-team slots (soft-lock).
    // Persist full rows so incremental checks use the same schedule the solver returned.
    if (team === "TEAM_4") {
      return lockAllTeamsFromResult(stepResult);
    }
    const nextLocked = { ...currentLocked };
    const includeNightKeep = team === "TEAM_1";
    const teamNurseIds = nurses
      .filter((nurse) => nurse.team === team || (includeNightKeep && nurse.group === "NIGHT_KEEP"))
      .map((nurse) => nurse.id);
    for (const nurseId of teamNurseIds) {
      const row = { ...(nextLocked[nurseId] ?? {}) };
      for (const dayKey of dateKeys) {
        row[dayKey] = stepResult.assignments?.[nurseId]?.[dayKey] === "N" ? "N" : "";
      }
      nextLocked[nurseId] = row;
    }
    return nextLocked;
  };

  const lockAllTeamsFromResult = (stepResult: GenerateResponse): LockedAssignments => {
    const nextLocked: LockedAssignments = {};
    for (const nurse of nurses) {
      const row: Record<string, string> = {};
      for (const dayKey of dateKeys) {
        row[dayKey] = stepResult.assignments?.[nurse.id]?.[dayKey] === "N" ? "N" : "";
      }
      nextLocked[nurse.id] = row;
    }
    return nextLocked;
  };

  const mergeGeneratedTeams = (prev: TeamCode[], teams: TeamCode[]): TeamCode[] => {
    const next = [...prev];
    for (const team of teams) {
      if (!next.includes(team)) next.push(team);
    }
    return next;
  };

  const buildTeam1DiversifyLock = (
    previousTeam1Locked: LockedAssignments,
    cycleSalt: number
  ): LockedAssignments => {
    const candidateNurseIds = nurses
      .filter((nurse) => nurse.team === "TEAM_1" || nurse.group === "NIGHT_KEEP")
      .map((nurse) => nurse.id);
    const candidateSlots: Array<{ nurseId: string; dayKey: string }> = [];
    for (const nurseId of candidateNurseIds) {
      const row = previousTeam1Locked[nurseId] ?? {};
      for (const dayKey of dateKeys) {
        if (row[dayKey] === "N") {
          candidateSlots.push({ nurseId, dayKey });
        }
      }
    }
    if (!candidateSlots.length) return {};
    const pickIndex = Math.abs(cycleSalt) % candidateSlots.length;
    const picked = candidateSlots[pickIndex];
    return { [picked.nurseId]: { [picked.dayKey]: "" } };
  };

  const runTeam34Attempts = async (
    baseLocked: LockedAssignments,
    options?: {
      seedBase?: number;
      noticePrefix?: string;
      team3Cycles?: number;
      team3MaxAttemptsPerCycle?: number;
      team4MaxAttemptsPerTeam3?: number;
      team3SolverMaxTimeSeconds?: number;
      team4BaseSolverSeconds?: number;
      team4AdaptiveSolverSeconds?: boolean;
      deadlineAtMs?: number;
      fastRetryMode?: boolean;
      onProgress?: (progress: Team34ProgressPayload) => void;
    }
  ): Promise<
    | {
        status: "success";
        result: GenerateResponse;
        lockedAssignments: LockedAssignments;
        team3Cycle: number;
        team3Attempt: number;
        attempt: number;
      }
    | {
        status: "failed";
        failedStep: TeamCode;
        lastResult: GenerateResponse | null;
        team3LockedAssignments?: LockedAssignments;
        team3Cycle?: number;
        team3Attempt?: number;
      }
  > => {
    const retrySeedBase = typeof options?.seedBase === "number" ? options.seedBase : Date.now() % 1_000_000_000;
    const team3Cycles = Math.max(1, options?.team3Cycles ?? 1);
    const team3MaxAttemptsPerCycle = Math.max(1, options?.team3MaxAttemptsPerCycle ?? TEAM34_MAX_ATTEMPTS);
    const team4MaxAttemptsPerTeam3 = Math.max(1, options?.team4MaxAttemptsPerTeam3 ?? TEAM34_MAX_ATTEMPTS);
    const noticePrefix = options?.noticePrefix ?? "";
    const team3SolverMaxTimeSeconds = Math.max(
      1,
      Math.floor(options?.team3SolverMaxTimeSeconds ?? stageBaseSolverSeconds("TEAM_3"))
    );
    const team4AdaptiveSolverSeconds = options?.team4AdaptiveSolverSeconds !== false;
    const team4BaseSolverSeconds = Math.max(
      1,
      Math.floor(options?.team4BaseSolverSeconds ?? stageBaseSolverSeconds("TEAM_4"))
    );
    const deadlineAtMs = options?.deadlineAtMs;
    const fastRetryMode = options?.fastRetryMode === true;
    const onProgress = options?.onProgress;
    const buildRetrySeed = (attempt: number, team: TeamCode, salt = 0): number => {
      return (retrySeedBase + attempt * 101 + teamSeedOffset(team) + salt * 1009) % 1_000_000_000;
    };

    let failedStep: TeamCode = "TEAM_3";
    let lastResult: GenerateResponse | null = null;
    let lastTeam3Locked: LockedAssignments | null = null;
    let lastTeam3Cycle = -1;
    let lastTeam3Attempt = -1;

    for (let team3Cycle = 1; team3Cycle <= team3Cycles; team3Cycle += 1) {
      if (typeof deadlineAtMs === "number" && Date.now() > deadlineAtMs) {
        return { status: "failed", failedStep, lastResult };
      }

      let team3Locked: LockedAssignments | null = null;
      let team3SuccessAttempt = -1;
      let team3HadError = false;

      for (let attempt = 1; attempt <= team3MaxAttemptsPerCycle; attempt += 1) {
        if (typeof deadlineAtMs === "number" && Date.now() > deadlineAtMs) {
          return { status: "failed", failedStep, lastResult };
        }
        const relaxTeam3Bounds = attempt >= TEAM3_RELAX_START_ATTEMPT;
        const relaxLabel = relaxTeam3Bounds ? " (완화 탐색)" : "";
        const team3Message = `${noticePrefix}${teamLabel("TEAM_3")} 재탐색 ${team3Cycle}/${team3Cycles}, 시도 ${attempt}/${team3MaxAttemptsPerCycle}${relaxLabel}...`;
        setNotice(team3Message);
        onProgress?.({
          phase: "team3",
          message: team3Message,
          team3Cycle,
          team3Cycles,
          attempt,
          attemptTotal: team3MaxAttemptsPerCycle
        });

        const team3Payload = buildStagedTeamPayload("TEAM_3", baseLocked, {
          solverRandomSeed: buildRetrySeed(attempt, "TEAM_3", team3Cycle * 1000),
          relaxTeam3Bounds,
          solverMaxTimeSeconds: team3SolverMaxTimeSeconds,
          solverStopAfterFirstSolution: true,
          solverWorkers: fastRetryMode ? FAST_RETRY_SOLVER_WORKERS : undefined,
          solverLogSearchProgress: team3HadError && attempt > 1,
          fastRetryMode,
          stageDailyTargetWeight: fastRetryMode ? 0 : undefined,
          remainingTeams: ["TEAM_4"]
        });
        const team3Result = await requestGenerate(team3Payload);
        if (isClientTimeoutResult(team3Result)) {
          setBackendStatus("fail");
          failedStep = "TEAM_3";
          team3HadError = true;
          continue;
        }
        lastResult = team3Result;
        setBackendStatus("ok");
        if (!isSolvedStatus(team3Result.status)) {
          failedStep = "TEAM_3";
          team3HadError = true;
          continue;
        }

        const lockedAfterTeam3 = lockTeamFromResult(baseLocked, team3Result, "TEAM_3");
        if (ENABLE_INCREMENTAL_GATE) {
          const incrementalTeam3Check = runIncrementalLockedCheck(baseLocked, lockedAfterTeam3, {
            remainingTeams: ["TEAM_4"]
          });
          if (!incrementalTeam3Check.ok) {
            failedStep = "TEAM_3";
            team3HadError = true;
            continue;
          }
        }
        team3Locked = lockedAfterTeam3;
        team3SuccessAttempt = attempt;
        lastTeam3Locked = lockedAfterTeam3;
        lastTeam3Cycle = team3Cycle;
        lastTeam3Attempt = attempt;
        // Show TEAM_3 fixed schedule immediately while TEAM_4 is being explored.
        setResult(team3Result);
        setSequenceLockedAssignments(lockedAfterTeam3);
        setSequenceGeneratedTeams((prev) => mergeGeneratedTeams(prev, ["TEAM_3"]));
        break;
      }

      if (!team3Locked) {
        continue;
      }

      failedStep = "TEAM_4";
      let repeatedTeam4InfeasibleCount = 0;
      let lastTeam4Failure = "";
      let team4HadError = false;
      for (let attempt = 1; attempt <= team4MaxAttemptsPerTeam3; attempt += 1) {
        if (typeof deadlineAtMs === "number" && Date.now() > deadlineAtMs) {
          return {
            status: "failed",
            failedStep,
            lastResult,
            team3LockedAssignments: team3Locked,
            team3Cycle,
            team3Attempt: team3SuccessAttempt
          };
        }
        const team4SolverSeconds = team4AdaptiveSolverSeconds
          ? pickTeam4SolverSeconds(attempt, team4MaxAttemptsPerTeam3, team4BaseSolverSeconds)
          : team4BaseSolverSeconds;
        const team4Message = `${noticePrefix}${teamLabel("TEAM_3")} 재탐색 ${team3Cycle}/${team3Cycles}에서 고정(시도 ${team3SuccessAttempt}) 후 ${teamLabel("TEAM_4")} 시도 ${attempt}/${team4MaxAttemptsPerTeam3} (${team4SolverSeconds}s)...`;
        setNotice(team4Message);
        onProgress?.({
          phase: "team4",
          message: team4Message,
          team3Cycle,
          team3Cycles,
          attempt,
          attemptTotal: team4MaxAttemptsPerTeam3,
          team3Attempt: team3SuccessAttempt
        });

        const team4Payload = buildStagedTeamPayload("TEAM_4", team3Locked, {
          solverRandomSeed: buildRetrySeed(attempt, "TEAM_4", team3Cycle * 1000 + team3SuccessAttempt * 10),
          solverMaxTimeSeconds: team4SolverSeconds,
          solverStopAfterFirstSolution: true,
          solverWorkers: fastRetryMode ? FAST_RETRY_SOLVER_WORKERS : undefined,
          solverLogSearchProgress: team4HadError && attempt > 1,
          fastRetryMode,
          stageDailyTargetWeight: fastRetryMode ? 0 : undefined,
          remainingTeams: []
        });
        const team4Result = await requestGenerate(team4Payload);
        if (isClientTimeoutResult(team4Result)) {
          setBackendStatus("fail");
          failedStep = "TEAM_4";
          team4HadError = true;
          continue;
        }
        lastResult = team4Result;
        setBackendStatus("ok");
        if (!isSolvedStatus(team4Result.status)) {
          failedStep = "TEAM_4";
          team4HadError = true;
          if (team4Result.status === "INFEASIBLE") {
            const currentFailure = failureFingerprint(team4Result);
            if (currentFailure === lastTeam4Failure) {
              repeatedTeam4InfeasibleCount += 1;
            } else {
              repeatedTeam4InfeasibleCount = 1;
              lastTeam4Failure = currentFailure;
            }
            if (repeatedTeam4InfeasibleCount >= 2) {
              setNotice(
                `${noticePrefix}${teamLabel("TEAM_4")} 동일 실패 반복 감지 -> ${teamLabel("TEAM_3")} 재탐색으로 전환`
              );
              break;
            }
          } else {
            repeatedTeam4InfeasibleCount = 0;
            lastTeam4Failure = "";
          }
          continue;
        }

        const lockedFinal = lockTeamFromResult(team3Locked, team4Result, "TEAM_4");
        if (ENABLE_INCREMENTAL_GATE) {
          const incrementalTeam4Check = runIncrementalLockedCheck(team3Locked, lockedFinal, {
            strictFinalTarget: true
          });
          if (!incrementalTeam4Check.ok) {
            failedStep = "TEAM_4";
            team4HadError = true;
            continue;
          }
        }

        return {
          status: "success",
          result: team4Result,
          lockedAssignments: lockedFinal,
          team3Cycle,
          team3Attempt: team3SuccessAttempt,
          attempt
        };
      }
    }

    return {
      status: "failed",
      failedStep,
      lastResult,
      team3LockedAssignments: lastTeam3Locked ?? undefined,
      team3Cycle: lastTeam3Cycle > 0 ? lastTeam3Cycle : undefined,
      team3Attempt: lastTeam3Attempt > 0 ? lastTeam3Attempt : undefined
    };
  };

  const generate = async (options?: { managedLoading?: boolean }): Promise<FullGenerateRunOutcome> => {
    const managedLoading = options?.managedLoading !== false;
    if (managedLoading) {
      setIsLoading(true);
      setLoadingAction("all");
    }
    setError("");
    setNotice("");
    setErrorInfo(null);
    setSequenceGeneratedTeams([]);
    setPendingTeamToSave(null);
    const progressStartedAtMs = Date.now();
    const updateFullProgress = (
      payload: Omit<FullGenerateProgress, "startedAtMs" | "updatedAtMs">
    ) => {
      const now = Date.now();
      setFullGenerateNowMs(now);
      setFullGenerateProgress({
        ...payload,
        startedAtMs: progressStartedAtMs,
        updatedAtMs: now
      });
    };
    updateFullProgress({
      phaseIndex: 1,
      phaseTotal: FULL_GENERATE_PHASE_TOTAL,
      phaseLabel: "글로벌 우선 탐색",
      detail: "초기 탐색 준비 중...",
      current: 0,
      total: GLOBAL_FIRST_MAX_ATTEMPTS
    });
    const retrySeedBase = Date.now() % 1_000_000_000;
    const deadlineAtMs = Date.now() + FULL_GENERATE_TIME_BUDGET_MS;
    const isTimeBudgetExceeded = () => Date.now() > deadlineAtMs;
    const buildRetrySeed = (attempt: number, team: TeamCode, salt = 0): number => {
      return (retrySeedBase + attempt * 97 + teamSeedOffset(team) + salt * 1009) % 1_000_000_000;
    };
    const dateKeySet = new Set(dateKeys);
    const conflictStats = createConflictStats();
    const getTabuDays = (): string[] => {
      const top = Object.entries(conflictStats.signatureFailures)
        .filter(([key, count]) => count >= TEAM4_SIGNATURE_TABU_REPEAT && conflictStats.signatureMeta[key]?.team === "TEAM_4")
        .sort((a, b) => b[1] - a[1]);
      return toUniqueArray(
        top
          .map(([key]) => conflictStats.signatureMeta[key]?.day ?? "")
          .filter((dayKey) => Boolean(dayKey) && dateKeySet.has(dayKey))
      );
    };
    const getConflictDayPriority = (): string[] => {
      const tabuDays = getTabuDays();
      const baseDays = getTopConflictKeys(conflictStats.dayFailures, MAX_CONFLICT_HINT_DAYS).filter((dayKey) =>
        dateKeySet.has(dayKey)
      );
      return toUniqueArray([...tabuDays, ...baseDays]).slice(0, MAX_CONFLICT_HINT_DAYS);
    };
    const getConflictTeamPriority = (): TeamCode[] =>
      getTopConflictKeys(conflictStats.teamFailures as Record<string, number>, MAX_CONFLICT_HINT_TEAMS).filter(
        isTeamCode
      );
    const recordConflict = (team: TeamCode | null, targetResult?: GenerateResponse | null, reason?: string) => {
      const signals = parseConflictSignals(targetResult);
      incrementCounter(conflictStats.statusFailures, signals.statusKey || "UNKNOWN");
      const reasonText = String(reason ?? "").trim();
      const reasonDates = reasonText.match(DATE_KEY_PATTERN) ?? [];
      const reasonTeams = (reasonText.match(CORE_TEAM_PATTERN) ?? []).filter(isTeamCode);
      const allTeams = toUniqueArray(
        [...signals.teams, ...reasonTeams, ...(team ? [team] : [])].filter((value): value is TeamCode => isTeamCode(value))
      );
      const allDates = toUniqueArray([...signals.dates, ...reasonDates]).filter((dayKey) => dateKeySet.has(dayKey));
      const issueKeys = [...signals.issues];
      if (reasonText) {
        issueKeys.push(normalizeConflictIssueKey(reasonText));
      }
      for (const issueKey of toUniqueArray(issueKeys)) {
        incrementCounter(conflictStats.issueFailures, issueKey);
      }
      const signatures = parseTeamConflictSignatures(targetResult, team);
      for (const signature of signatures) {
        const key = buildSignatureKey(signature);
        incrementCounter(conflictStats.signatureFailures, key);
        conflictStats.signatureMeta[key] = signature;
      }
      for (const dayKey of allDates) {
        incrementCounter(conflictStats.dayFailures, dayKey);
      }
      for (const teamCode of allTeams) {
        incrementCounter(conflictStats.teamFailures as Record<string, number>, teamCode);
        const bucket = conflictStats.teamDayFailures[teamCode] ?? {};
        for (const dayKey of allDates) {
          incrementCounter(bucket, dayKey);
        }
        conflictStats.teamDayFailures[teamCode] = bucket;
      }
      if (!allTeams.length && team) {
        incrementCounter(conflictStats.teamFailures as Record<string, number>, team);
      }
    };
    const backjumpDepth = Math.max(
      3,
      Math.min(7, toNonNegativeInt((settings as Record<string, unknown>).backjump_depth, TEAM4_BACKJUMP_DEPTH_DEFAULT))
    );
    const applyPartialBackjump = (
      currentLocked: LockedAssignments,
      targetTeams: TeamCode[],
      centerDayKey: string
    ): LockedAssignments => {
      const centerIdx = dateKeys.indexOf(centerDayKey);
      if (centerIdx < 0) return currentLocked;
      const startIdx = Math.max(0, centerIdx - backjumpDepth);
      const endIdx = Math.min(dateKeys.length - 1, centerIdx + backjumpDepth);
      const teamSet = new Set<TeamCode>(targetTeams);
      const nextLocked: LockedAssignments = { ...currentLocked };
      for (const nurse of nurses) {
        if (!teamSet.has(nurse.team as TeamCode)) continue;
        if (!nextLocked[nurse.id]) continue;
        const row = { ...nextLocked[nurse.id] };
        for (let dIdx = startIdx; dIdx <= endIdx; dIdx += 1) {
          row[dateKeys[dIdx]] = "";
        }
        nextLocked[nurse.id] = row;
      }
      return nextLocked;
    };
    try {
      let finalResult: GenerateResponse | null = null;
      let finalLocked: LockedAssignments | null = null;
      let finalCycle = -1;
      let finalTeamOrderText = "";
      let finalAttemptSummaryText = "";
      let failedStep: TeamCode = "TEAM_1";
      let lastTriedResult: GenerateResponse | null = null;
      let cyclesTried = 0;
      let globalHadError = false;

      for (let attempt = 1; attempt <= GLOBAL_FIRST_MAX_ATTEMPTS && !finalResult; attempt += 1) {
        if (isTimeBudgetExceeded()) break;
        const globalSeed = buildRetrySeed(attempt, "TEAM_4", 70000 + attempt * 31);
        const shuffledOrder = reorderTeamsByConflict(shuffleTeamOrder(globalSeed), conflictStats);
        const shuffledOrderText = shuffledOrder.map((team) => teamLabel(team)).join("->");
        const baseGlobalSolverSeconds =
          attempt <= Math.max(1, Math.floor((GLOBAL_FIRST_MAX_ATTEMPTS * 3) / 4))
            ? GLOBAL_FIRST_SOLVER_SECONDS
            : GLOBAL_FIRST_WIDE_SOLVER_SECONDS;
        const conflictPressure = highestConflictPressure(conflictStats);
        const globalSolverSeconds = pickAdaptiveSolverSeconds(baseGlobalSolverSeconds, attempt, conflictPressure);
        const globalWorkers = conflictPressure >= 6 ? TEAM12_RETRY_SOLVER_WORKERS : FAST_RETRY_SOLVER_WORKERS;
        const conflictDayPriority = getConflictDayPriority();
        const conflictTeamPriority = getConflictTeamPriority();
        const conflictText = conflictHintSummary(conflictStats);
        const conflictTop5 = formatConflictTop5Summary(conflictStats);
        const globalMessage =
          `전체 자동생성(글로벌 우선) ${attempt}/${GLOBAL_FIRST_MAX_ATTEMPTS} 시도... ` +
          `우선순위 ${shuffledOrderText} · ${globalSolverSeconds}s · ${conflictText} · ${conflictTop5}`;
        updateFullProgress({
          phaseIndex: 1,
          phaseTotal: FULL_GENERATE_PHASE_TOTAL,
          phaseLabel: "글로벌 우선 탐색",
          detail: globalMessage,
          current: attempt,
          total: GLOBAL_FIRST_MAX_ATTEMPTS
        });
        setNotice(globalMessage);
        const globalPayload = buildBasePayload();
        globalPayload.settings = {
          ...globalPayload.settings,
          solver_random_seed: globalSeed,
          solver_randomize_search: true,
          solver_max_time_seconds: globalSolverSeconds,
          solver_stop_after_first_solution: true,
          solver_workers: globalWorkers,
          solver_log_search_progress: globalHadError && attempt > 1,
          use_most_constrained_first: true,
          use_shuffled_heuristic: true,
          conflict_day_priority: conflictDayPriority,
          conflict_team_priority: conflictTeamPriority,
          prefer_second_rest_day: false,
          prefer_second_rest_day_weight: 0
        };
        const globalResult = await requestGenerate(globalPayload);
        if (isClientTimeoutResult(globalResult)) {
          setBackendStatus("fail");
          recordConflict(null, globalResult, "REQUEST_TIMEOUT");
          globalHadError = true;
          setNotice(`전체 자동생성(글로벌 우선) ${attempt}/${GLOBAL_FIRST_MAX_ATTEMPTS}: 요청 시간 초과, 다음 시도 진행`);
          continue;
        }
        lastTriedResult = globalResult;
        setResult(globalResult);
        setBackendStatus("ok");
        if (!isSolvedStatus(globalResult.status)) {
          recordConflict(null, globalResult, "GLOBAL_FIRST_INFEASIBLE");
          globalHadError = true;
          continue;
        }
        const globalLocked = lockAllTeamsFromResult(globalResult);
        if (ENABLE_INCREMENTAL_GATE) {
          const globalCheck = runIncrementalLockedCheck({}, globalLocked, { strictFinalTarget: true });
          if (!globalCheck.ok) {
            recordConflict(null, globalResult, globalCheck.reason);
            globalHadError = true;
            continue;
          }
        }
        finalResult = globalResult;
        finalLocked = globalLocked;
        finalCycle = 0;
      }

      while (!isTimeBudgetExceeded() && !finalResult) {
        cyclesTried += 1;
        const shuffledStageOrder = shuffleTeamOrder(buildRetrySeed(cyclesTried, "TEAM_4", 90000 + cyclesTried * 19));
        const stageOrder = reorderTeamsByConflict(shuffledStageOrder, conflictStats);
        const stageOrderText = stageOrder.map((team) => teamLabel(team)).join("->");
        let cycleLocked: LockedAssignments = {};
        let cycleResult: GenerateResponse | null = null;
        const cycleAttempts: Partial<Record<TeamCode, number>> = {};
        let cycleFailedStep: TeamCode | null = null;

        for (let stageIndex = 0; stageIndex < stageOrder.length; stageIndex += 1) {
          if (isTimeBudgetExceeded()) break;

          const team = stageOrder[stageIndex];
          const remainingTeams = stageOrder.slice(stageIndex + 1);
          const phaseIndex = Math.min(FULL_GENERATE_PHASE_TOTAL, stageIndex + 2);
          const stageWorkers = phaseIndex <= 3 ? TEAM12_RETRY_SOLVER_WORKERS : FAST_RETRY_SOLVER_WORKERS;
          const baseStageSolverSeconds = stageBaseSolverSeconds(team);
          let stageSolved = false;
          let stageHadError = false;

          for (let attempt = 1; attempt <= TEAM_SINGLE_MAX_ATTEMPTS; attempt += 1) {
            if (isTimeBudgetExceeded()) break;
            const relaxTeam3Bounds = team === "TEAM_3" && attempt >= TEAM3_RELAX_START_ATTEMPT;
            const relaxLabel = relaxTeam3Bounds ? " (완화탐색)" : "";
            const teamPressure = getTeamFailureCount(conflictStats, team);
            const stageSolverSeconds = pickAdaptiveSolverSeconds(
              baseStageSolverSeconds,
              attempt,
              teamPressure + Math.floor(highestConflictPressure(conflictStats) / 2)
            );
            const conflictDayPriority = getConflictDayPriority();
            const conflictTeamPriority = toUniqueArray([team, ...getConflictTeamPriority()]).slice(
              0,
              MAX_CONFLICT_HINT_TEAMS
            );
            const stageMessage =
              `전체 자동생성 ${cyclesTried}회차: 셔플 ${stageOrderText} · ` +
              `${teamLabel(team)} ${attempt}/${TEAM_SINGLE_MAX_ATTEMPTS}${relaxLabel} (${stageSolverSeconds}s) · ${conflictHintSummary(conflictStats)} · ${formatConflictTop5Summary(conflictStats)}`;
            updateFullProgress({
              phaseIndex,
              phaseTotal: FULL_GENERATE_PHASE_TOTAL,
              phaseLabel: `${teamLabel(team)} 탐색`,
              detail: stageMessage,
              current: attempt,
              total: TEAM_SINGLE_MAX_ATTEMPTS,
              cycle: cyclesTried
            });
            setNotice(stageMessage);

            const stagePayload = buildStagedTeamPayload(team, cycleLocked, {
              solverRandomSeed: buildRetrySeed(attempt, team, cyclesTried * 10000 + stageIndex * 1000),
              relaxTeam3Bounds,
              solverMaxTimeSeconds: stageSolverSeconds,
              solverStopAfterFirstSolution: true,
              solverWorkers: stageWorkers,
              solverLogSearchProgress: stageHadError && attempt > 1,
              fastRetryMode: true,
              stageDailyTargetWeight: 0,
              conflictDayPriority,
              conflictTeamPriority,
              remainingTeams
            });

            const stageResult = await requestGenerate(stagePayload);
            if (isClientTimeoutResult(stageResult)) {
              setBackendStatus("fail");
              recordConflict(team, stageResult, "REQUEST_TIMEOUT");
              stageHadError = true;
              continue;
            }
            lastTriedResult = stageResult;
            setResult(stageResult);
            setBackendStatus("ok");
            if (!isSolvedStatus(stageResult.status)) {
              recordConflict(team, stageResult, "STAGE_INFEASIBLE");
              stageHadError = true;
              continue;
            }

            const nextLocked = lockTeamFromResult(cycleLocked, stageResult, team);
            if (ENABLE_INCREMENTAL_GATE) {
              const incrementalCheck =
                remainingTeams.length > 0
                  ? runIncrementalLockedCheck(cycleLocked, nextLocked, {
                      remainingTeams,
                      relaxRemainingSlotsBy: 1
                    })
                  : runIncrementalLockedCheck(cycleLocked, nextLocked, {
                      strictFinalTarget: true
                    });
              if (!incrementalCheck.ok) {
                recordConflict(team, stageResult, incrementalCheck.reason);
                stageHadError = true;
                continue;
              }
            }

            cycleLocked = nextLocked;
            cycleResult = stageResult;
            cycleAttempts[team] = attempt;
            setSequenceLockedAssignments(cycleLocked);
            setSequenceGeneratedTeams(stageOrder.slice(0, stageIndex + 1));
            stageSolved = true;
            break;
          }

          if (!stageSolved) {
            cycleFailedStep = team;
            failedStep = team;
            recordConflict(team, lastTriedResult, "STAGE_ATTEMPTS_EXHAUSTED");
            break;
          }
        }

        if (cycleFailedStep || !cycleResult) {
          if (lastTriedResult) {
            setResult(lastTriedResult);
          }
          if (Object.keys(cycleLocked).length > 0) {
            setSequenceLockedAssignments(cycleLocked);
            const generatedCount =
              cycleFailedStep && stageOrder.includes(cycleFailedStep)
                ? stageOrder.indexOf(cycleFailedStep)
                : stageOrder.length;
            setSequenceGeneratedTeams(generatedCount > 0 ? stageOrder.slice(0, generatedCount) : []);
          }
          continue;
        }

        finalResult = cycleResult;
        finalLocked = cycleLocked;
        finalCycle = cyclesTried;
        finalTeamOrderText = stageOrderText;
        finalAttemptSummaryText = stageOrder
          .map((team) => `${teamLabel(team)}(${cycleAttempts[team] ?? "-"})`)
          .join(", ");
      }

      if (!finalResult || !finalLocked) {
        setNotice("");
        if (lastTriedResult) {
          setResult(lastTriedResult);
        }
        const conflictSummary = conflictHintSummary(conflictStats);
        const conflictTop5Summary = formatConflictTop5Summary(conflictStats);
        if (isTimeBudgetExceeded()) {
          updateFullProgress({
            phaseIndex: FULL_GENERATE_PHASE_TOTAL,
            phaseTotal: FULL_GENERATE_PHASE_TOTAL,
            phaseLabel: "시간 제한 도달",
            detail: `전체 자동생성 중단: 시간 제한(${Math.floor(FULL_GENERATE_TIME_BUDGET_MS / 1000)}초) 도달 · ${conflictSummary} · ${conflictTop5Summary}`,
            current: 1,
            total: 1,
            cycle: cyclesTried
          });
          setError(
            `전체 자동생성 중단: 시간 제한(${Math.floor(FULL_GENERATE_TIME_BUDGET_MS / 1000)}초) 도달. ${cyclesTried}회차 탐색 진행 · ${conflictSummary} · ${conflictTop5Summary}`
          );
        } else {
          const failedPhaseIndex =
            failedStep === "TEAM_1" ? 2 : failedStep === "TEAM_2" ? 3 : failedStep === "TEAM_3" ? 4 : 5;
          updateFullProgress({
            phaseIndex: failedPhaseIndex,
            phaseTotal: FULL_GENERATE_PHASE_TOTAL,
            phaseLabel: `${teamLabel(failedStep)} 탐색 실패`,
            detail: `전체 자동생성 실패: ${cyclesTried}회차 탐색 후에도 실패 (${failedStep} 단계) · ${conflictSummary} · ${conflictTop5Summary}`,
            current: 1,
            total: 1,
            cycle: cyclesTried
          });
          setError(
            `전체 자동생성 실패: ${cyclesTried}회차 탐색 후에도 실패 (${failedStep} 단계). ${conflictSummary} · ${conflictTop5Summary}`
          );
        }
        return {
          success: false,
          result: lastTriedResult,
          violationCount: lastTriedResult?.violations?.length ?? Number.MAX_SAFE_INTEGER
        };
      }

      updateFullProgress({
        phaseIndex: FULL_GENERATE_PHASE_TOTAL,
        phaseTotal: FULL_GENERATE_PHASE_TOTAL,
        phaseLabel: "결과 반영",
        detail: "해를 찾았습니다. 결과를 화면에 반영하는 중...",
        current: 1,
        total: 1,
        cycle: finalCycle > 0 ? finalCycle : undefined
      });
      setResult(finalResult);
      setSequenceLockedAssignments(finalLocked);
      setSequenceGeneratedTeams([...TEAM_SEQUENCE]);
      setPendingTeamToSave(null);
      setError("");
      if (finalCycle === 0) {
        setNotice("전체 자동생성 완료: 글로벌 제약 우선 탐색에서 바로 성공");
      } else {
        setNotice(
          `전체 자동생성 완료: ${finalCycle}회차 셔플(${finalTeamOrderText}) · ${finalAttemptSummaryText}`
        );
      }
      return {
        success: true,
        result: finalResult,
        violationCount: finalResult.violations?.length ?? 0,
        lockedAssignments: finalLocked
      };
    } catch (err) {
      const info = buildGenerateErrorInfo(err);
      setError(`${info.title}: ${info.summary}`);
      setErrorInfo(info);
      setBackendStatus("fail");
      return {
        success: false,
        result: null,
        violationCount: Number.MAX_SAFE_INTEGER
      };
    } finally {
      if (managedLoading) {
        setIsLoading(false);
        setLoadingAction(null);
        setFullGenerateProgress(null);
      }
    }
  };

  const generatePerfect = async () => {
    if (isLoading) return;
    setIsLoading(true);
    setLoadingAction("perfect");
    setError("");
    setErrorInfo(null);
    setNotice("");
    setPerfectGenerateAttempt(0);

    let bestOutcome: FullGenerateRunOutcome | null = null;
    let solvedWithoutViolation = false;

    try {
      for (let attempt = 1; attempt <= PERFECT_FULL_GENERATE_MAX_ATTEMPTS; attempt += 1) {
        setPerfectGenerateAttempt(attempt);
        setNotice(`완벽 전체생성 ${attempt}/${PERFECT_FULL_GENERATE_MAX_ATTEMPTS} 시도 중...`);
        const outcome = await generate({ managedLoading: false });
        if (outcome.success && outcome.result) {
          if (!bestOutcome || outcome.violationCount < bestOutcome.violationCount) {
            bestOutcome = outcome;
          }
          if (outcome.violationCount === 0) {
            solvedWithoutViolation = true;
            setError("");
            setNotice(`완벽 전체생성 성공: ${attempt}/${PERFECT_FULL_GENERATE_MAX_ATTEMPTS}회차에서 위반 없음`);
            break;
          }
        }
      }

      if (!solvedWithoutViolation) {
        if (bestOutcome?.success && bestOutcome.result) {
          setResult(bestOutcome.result);
          if (bestOutcome.lockedAssignments) {
            setSequenceLockedAssignments(bestOutcome.lockedAssignments);
            setSequenceGeneratedTeams([...TEAM_SEQUENCE]);
          }
          setError("");
          setNotice(
            `완벽 전체생성 종료: ${PERFECT_FULL_GENERATE_MAX_ATTEMPTS}회 시도했지만 위반 0건 해는 없음. 최저 위반 ${bestOutcome.violationCount}건 결과를 표시합니다.`
          );
        } else {
          setNotice("");
          setError(`완벽 전체생성 실패: ${PERFECT_FULL_GENERATE_MAX_ATTEMPTS}회 시도했지만 해를 찾지 못했습니다.`);
        }
      }
    } finally {
      setIsLoading(false);
      setLoadingAction(null);
      setPerfectGenerateAttempt(0);
      setFullGenerateProgress(null);
    }
  };

  const loadingActionForTeam = (team: TeamCode): LoadingAction => {
    if (team === "TEAM_1") return "team1";
    if (team === "TEAM_2") return "team2";
    if (team === "TEAM_3") return "team3";
    return "team4";
  };

  const canGenerateTeam = (team: TeamCode): boolean => {
    if (isLoading) return false;
    if (team === "TEAM_1") return true;
    if (pendingTeamToSave && pendingTeamToSave !== team) return false;
    if (sequenceGeneratedTeams.includes(team) && pendingTeamToSave !== team) return false;
    const teamIndex = TEAM_SEQUENCE.indexOf(team);
    if (teamIndex > 0) {
      const prevTeam = TEAM_SEQUENCE[teamIndex - 1];
      if (!sequenceGeneratedTeams.includes(prevTeam)) return false;
    }
    return true;
  };

  const generateSingleTeam = async (
    team: TeamCode,
    options?: { lockedAssignments?: LockedAssignments; bypassPendingCheck?: boolean }
  ) => {
    const activeLockedAssignments = options?.lockedAssignments ?? sequenceLockedAssignments;
    const bypassPendingCheck = options?.bypassPendingCheck === true;
    const teamIndex = TEAM_SEQUENCE.indexOf(team);
    if (teamIndex > 0) {
      const prevTeam = TEAM_SEQUENCE[teamIndex - 1];
      if (!sequenceGeneratedTeams.includes(prevTeam)) {
        setError(`${teamLabel(prevTeam)}을 먼저 생성하고 고정해 주세요.`);
        setNotice("");
        return;
      }
    }
    if (!bypassPendingCheck && pendingTeamToSave && pendingTeamToSave !== team) {
      setError(`${teamLabel(pendingTeamToSave)} 결과를 먼저 고정해 주세요.`);
      setNotice("");
      return;
    }

    setIsLoading(true);
    setLoadingAction(loadingActionForTeam(team));
    setError("");
    setNotice("");
    setErrorInfo(null);
    const retrySeedBase = Date.now() % 1_000_000_000;
    const teamOffset = teamSeedOffset(team);
    const maxAttempts = TEAM_SINGLE_MAX_ATTEMPTS;
    const team12Mode = team === "TEAM_1" || team === "TEAM_2";
    const fastRetryMode = false;
    const defaultSolverMaxTimeSeconds = maxAttempts <= 1 ? undefined : stageBaseSolverSeconds(team);
    const solverStopAfterFirstSolutionEffective =
      maxAttempts > 1 && !prioritizeExact6PatternSearch;
    const solverWorkers =
      maxAttempts <= 1
        ? undefined
        : team12Mode
          ? TEAM12_RETRY_SOLVER_WORKERS
          : fastRetryMode
            ? FAST_RETRY_SOLVER_WORKERS
            : undefined;
    let lastAttemptResult: GenerateResponse | null = null;
    let hadError = false;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const relaxTeam3Bounds = team === "TEAM_3" && attempt >= TEAM3_RELAX_START_ATTEMPT;
        const solverMaxTimeSeconds =
          team === "TEAM_4" && maxAttempts > 1
            ? pickTeam4SolverSeconds(attempt, maxAttempts, stageBaseSolverSeconds("TEAM_4"))
            : defaultSolverMaxTimeSeconds;
        if (maxAttempts > 1) {
          const relaxLabel = relaxTeam3Bounds ? " (완화 탐색)" : "";
          const solverLabel =
            typeof solverMaxTimeSeconds === "number" ? ` (${solverMaxTimeSeconds}s)` : "";
          setNotice(`${teamLabel(team)} 생성 시도 ${attempt}/${maxAttempts}${relaxLabel}${solverLabel}...`);
        }
        const stagedPayload = buildStagedTeamPayload(team, activeLockedAssignments, {
          solverRandomSeed: (retrySeedBase + attempt * 97 + teamOffset) % 1_000_000_000,
          relaxTeam3Bounds,
          solverMaxTimeSeconds,
          solverStopAfterFirstSolution: solverStopAfterFirstSolutionEffective,
          solverWorkers,
          solverLogSearchProgress: hadError && attempt > 1,
          fastRetryMode,
          stageDailyTargetWeight: fastRetryMode ? 0 : undefined,
          remainingTeams: TEAM_SEQUENCE.slice(teamIndex + 1)
        });
        const stepResult = await requestGenerate(stagedPayload);
        if (isClientTimeoutResult(stepResult)) {
          setBackendStatus("fail");
          hadError = true;
          continue;
        }
        lastAttemptResult = stepResult;
        setBackendStatus("ok");
        if (!isSolvedStatus(stepResult.status)) {
          hadError = true;
          continue;
        }
        if (team !== "TEAM_1") {
          const nextLocked = lockTeamFromResult(activeLockedAssignments, stepResult, team);
          if (ENABLE_INCREMENTAL_GATE) {
            const incrementalCheck =
              team === "TEAM_2"
                ? runIncrementalLockedCheck(activeLockedAssignments, nextLocked, {
                    remainingTeams: ["TEAM_3", "TEAM_4"],
                    relaxRemainingSlotsBy: 1
                  })
                : team === "TEAM_3"
                  ? runIncrementalLockedCheck(activeLockedAssignments, nextLocked, {
                      remainingTeams: ["TEAM_4"]
                    })
                  : runIncrementalLockedCheck(activeLockedAssignments, nextLocked, {
                      strictFinalTarget: true
                    });
            if (!incrementalCheck.ok) {
              hadError = true;
              continue;
            }
          }
        }
        setResult(stepResult);
        setPendingTeamToSave(team);
        if (relaxTeam3Bounds) {
          setNotice(`${teamLabel(team)} 생성 완료 (완화 탐색 적용). '팀 고정 저장' 버튼으로 확정해 주세요.`);
        } else {
          setNotice(`${teamLabel(team)} 생성 완료. '팀 고정 저장' 버튼으로 확정해 주세요.`);
        }
        return;
      }
      setPendingTeamToSave(null);
      if (lastAttemptResult) {
        setResult(lastAttemptResult);
      }
      if (team === "TEAM_3") {
        setError(`${teamLabel(team)} 생성에 실패했습니다. ${maxAttempts}회 재시도 후에도 해를 찾지 못했습니다.`);
      } else if (team === "TEAM_4") {
        setError(`${teamLabel(team)} 생성에 실패했습니다. ${maxAttempts}회 재시도 후에도 해를 찾지 못했습니다.`);
      } else {
        setError(`${teamLabel(team)} 생성에 실패했습니다. ${maxAttempts}회 재시도 후에도 해를 찾지 못했습니다.`);
      }
    } catch (err) {
      const info = buildGenerateErrorInfo(err);
      setError(`${info.title}: ${info.summary}`);
      setErrorInfo(info);
      setBackendStatus("fail");
    } finally {
      setIsLoading(false);
      setLoadingAction(null);
    }
  };

  const generateTeam1Only = async () => {
    // TEAM_1 button always restarts staged generation from scratch.
    setSequenceLockedAssignments({});
    setSequenceGeneratedTeams([]);
    setPendingTeamToSave(null);
    await generateSingleTeam("TEAM_1", { lockedAssignments: {}, bypassPendingCheck: true });
  };

  const generateTeam2Only = async () => {
    await generateSingleTeam("TEAM_2");
  };

  const generateTeam3Only = async () => {
    await generateSingleTeam("TEAM_3");
  };

  const generateTeam4Only = async () => {
    await generateSingleTeam("TEAM_4");
  };

  const canGenerateTeam34 = (): boolean => {
    if (isLoading) return false;
    if (pendingTeamToSave) return false;
    if (!sequenceGeneratedTeams.includes("TEAM_2")) return false;
    if (sequenceGeneratedTeams.includes("TEAM_3")) return false;
    if (sequenceGeneratedTeams.includes("TEAM_4")) return false;
    return true;
  };

  const generateTeam34Together = async () => {
    if (!sequenceGeneratedTeams.includes("TEAM_2")) {
      setError(`${teamLabel("TEAM_2")} 먼저 생성 후 고정해 주세요.`);
      setNotice("");
      return;
    }
    if (pendingTeamToSave) {
      setError(`${teamLabel(pendingTeamToSave)} 결과를 먼저 고정해 주세요.`);
      setNotice("");
      return;
    }

    setIsLoading(true);
    setLoadingAction("team34");
    setError("");
    setNotice("");
    setErrorInfo(null);

    try {
      const baseLocked = sequenceLockedAssignments;
      const deadlineAtMs = Date.now() + FULL_GENERATE_TIME_BUDGET_MS;
      const team3ResearchCycles = FULL_GENERATE_TEAM34_RESEARCH_CYCLES;
      const team4AttemptsPerTeam3 = TEAM4_MAX_ATTEMPTS_PER_TEAM3;
      const outcome = await runTeam34Attempts(baseLocked, {
        team3Cycles: team3ResearchCycles,
        team3MaxAttemptsPerCycle: TEAM34_MAX_ATTEMPTS,
        team4MaxAttemptsPerTeam3: team4AttemptsPerTeam3,
        team3SolverMaxTimeSeconds: stageBaseSolverSeconds("TEAM_3"),
        team4BaseSolverSeconds: stageBaseSolverSeconds("TEAM_4"),
        team4AdaptiveSolverSeconds: true,
        deadlineAtMs,
        fastRetryMode: true
      });
      if (outcome.status === "failed") {
        if (outcome.lastResult) {
          setResult(outcome.lastResult);
        }
        setNotice("");
        if (Date.now() > deadlineAtMs) {
          setError(`3+4팀 생성 중단: 시간 제한(${Math.floor(FULL_GENERATE_TIME_BUDGET_MS / 1000)}초) 도달`);
          return;
        }
        if (outcome.failedStep === "TEAM_3") {
          setError(
            `${teamLabel("TEAM_3")} 재탐색 ${team3ResearchCycles}회(각 ${TEAM34_MAX_ATTEMPTS}시도) 후 실패 (TEAM_3 단계)`
          );
        } else {
          setError(
            `${teamLabel("TEAM_3")} 재탐색 ${team3ResearchCycles}회 후에도 ${teamLabel("TEAM_4")} ${team4AttemptsPerTeam3}회 탐색 실패 (TEAM_4 단계)`
          );
        }
        return;
      }
      setSequenceLockedAssignments(outcome.lockedAssignments);
      setSequenceGeneratedTeams((prev) => mergeGeneratedTeams(prev, ["TEAM_3", "TEAM_4"]));
      setPendingTeamToSave(null);
      setError("");
      setNotice(
        `${teamLabel("TEAM_3")} 재탐색 ${outcome.team3Cycle}/${team3ResearchCycles}(시도 ${outcome.team3Attempt})에서 고정 후 ${teamLabel("TEAM_4")} ${outcome.attempt}/${team4AttemptsPerTeam3} 성공`
      );
    } catch (err) {
      const info = buildGenerateErrorInfo(err);
      setError(`${info.title}: ${info.summary}`);
      setErrorInfo(info);
      setBackendStatus("fail");
    } finally {
      setIsLoading(false);
      setLoadingAction(null);
    }
  };

  const savePendingTeam = () => {
    if (!pendingTeamToSave) {
      setError("고정 저장할 팀이 없습니다. 먼저 팀 생성을 실행해 주세요.");
      setNotice("");
      return;
    }
    if (!result || !isSolvedStatus(result.status)) {
      setError("해를 찾지 못한 결과(INFEASIBLE/UNKNOWN)는 고정 저장할 수 없습니다.");
      setNotice("");
      return;
    }
    const team = pendingTeamToSave;
    const nextLocked = lockTeamFromResult(sequenceLockedAssignments, result, team);
    setSequenceLockedAssignments(nextLocked);
    setSequenceGeneratedTeams((prev) => (prev.includes(team) ? prev : [...prev, team]));
    setPendingTeamToSave(null);
    setError("");
    setNotice(`${teamLabel(team)} 고정 저장 완료. 다음 팀을 생성해 주세요.`);
  };

  const saveCurrentSchedule = () => {
    if (!result || !isSolvedStatus(result.status)) {
      setError("저장할 생성 결과가 없습니다. 먼저 전체 생성을 실행해 주세요.");
      setNotice("");
      return;
    }
    const snapshot: SavedScheduleSnapshot = {
      year: yearMonth.year,
      month: yearMonth.month,
      result,
      lockedAssignments: sequenceLockedAssignments,
      savedAt: new Date().toISOString()
    };
    saveSavedScheduleSnapshot(snapshot);
    saveOriginalSavedScheduleSnapshot(snapshot);
    setError("");
    setNotice("근무 저장 완료. 상단 메뉴의 나이트근무 수정 탭에서 확인하세요.");
  };

  const renderScheduleResultGrid = (displayResult: GenerateResponse | null, lockedAssignments: LockedAssignments) => {
    return (
      <div className="overflow-x-auto rounded border">
        <table
          className="table-fixed text-xs"
          style={{ width: tableTotalWidth, minWidth: tableTotalWidth, maxWidth: tableTotalWidth }}
        >
          <colgroup>
            <col style={{ width: NO_COL_WIDTH }} />
            <col style={{ width: NAME_COL_WIDTH }} />
            {dateKeys.map((dayKey) => (
              <col key={`col-${dayKey}`} style={{ width: DAY_COL_WIDTH }} />
            ))}
            <col style={{ width: COUNT_COL_WIDTH }} />
            <col style={{ width: COUNT_COL_WIDTH }} />
            <col style={{ width: COUNT_COL_WIDTH }} />
            <col style={{ width: REMAIN_COL_WIDTH }} />
            <col style={{ width: PRECEPT_COL_WIDTH }} />
          </colgroup>
          <thead className="sticky top-0">
            <tr>
              <th className="sticky left-0 z-30 border bg-slate-100 px-2 py-1 text-center" style={{ width: NO_COL_WIDTH }} rowSpan={2}>NO.</th>
              <th className="sticky z-30 border bg-slate-100 px-2 py-1" style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }} rowSpan={2}>간호사</th>
              {dateKeys.map((dayKey, idx) => {
                const holidayMeta = holidayMetaByDateKey[dayKey];
                return (
                  <th
                    key={dayKey}
                    className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                    style={{ width: DAY_COL_WIDTH }}
                    title={holidayMeta.label || undefined}
                  >
                    {dayNumbers[idx]}
                  </th>
                );
              })}
              <th className="border bg-slate-100 px-1 py-1" style={{ width: COUNT_COL_WIDTH }} rowSpan={2}>N</th>
              <th className="border bg-slate-100 px-1 py-1" style={{ width: COUNT_COL_WIDTH }} rowSpan={2}>OF</th>
              <th className="border bg-slate-100 px-1 py-1" style={{ width: COUNT_COL_WIDTH }} rowSpan={2}>R</th>
              <th className="border bg-slate-100 px-1 py-1" style={{ width: REMAIN_COL_WIDTH }} rowSpan={2}>잔여 근무일</th>
              <th className="border bg-slate-100 px-1 py-1" style={{ width: PRECEPT_COL_WIDTH }} rowSpan={2}>프셉관계</th>
            </tr>
            <tr>
              {dateKeys.map((dayKey) => {
                const holidayMeta = holidayMetaByDateKey[dayKey];
                return (
                  <th
                    key={`weekday-${dayKey}`}
                    className={`border px-1 py-1 text-center text-[11px] font-medium ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-50"}`}
                    style={{ width: DAY_COL_WIDTH }}
                    title={holidayMeta.label || undefined}
                  >
                    {weekdayByDateKey[dayKey]}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {nurses.map((nurse, index) => {
              const rowDividerClass = fiveRowDividerClass(index);
              const nurseTotal = displayResult?.totals.perNurse?.[nurse.id];
              const displayNCount = dateKeys.reduce((acc, dayKey) => {
                const lockedNCode = lockedAssignments[nurse.id]?.[dayKey] === "N" ? "N" : "";
                const resultNCode = displayResult?.assignments?.[nurse.id]?.[dayKey] ?? "";
                const req = getDayRequest(requests, nurse.id, dayKey);
                const reqCodeRaw = String(req.request_code ?? "").trim().toUpperCase();
                const hasN = lockedNCode === "N" || resultNCode === "N" || reqCodeRaw === "N";
                return acc + (hasN ? 1 : 0);
              }, 0);
              const displayOFCount = dateKeys.reduce((acc, dayKey) => {
                const lockedNCode = lockedAssignments[nurse.id]?.[dayKey] === "N" ? "N" : "";
                const resultNCode = displayResult?.assignments?.[nurse.id]?.[dayKey] ?? "";
                const req = getDayRequest(requests, nurse.id, dayKey);
                const reqCodeRaw = String(req.request_code ?? "").trim().toUpperCase();
                const hasN = lockedNCode === "N" || resultNCode === "N" || reqCodeRaw === "N";
                const ofCode = displayResult?.derived_rest?.[nurse.id]?.[dayKey] ?? "";
                const hasOFF = req.requested_off || reqCodeRaw === "OFF" || reqCodeRaw === "H";
                return acc + (!hasN && (ofCode === "OF" || hasOFF) ? 1 : 0);
              }, 0);
              return (
                <tr key={nurse.id} className="h-9">
                  <td className={`sticky left-0 z-20 border bg-white px-2 py-0.5 text-center font-semibold ${rowDividerClass}`} style={{ width: NO_COL_WIDTH }}>
                    {formatNurseNo(index)}
                  </td>
                  <td className={`sticky z-20 border bg-white px-2 py-0.5 leading-tight overflow-hidden ${rowDividerClass}`} style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}>
                    {nurse.name}
                    <div className="truncate whitespace-nowrap text-[10px] leading-tight text-slate-500">{nurseSubtitle(nurse)}</div>
                  </td>
                  {dateKeys.map((dayKey, idx) => {
                    const lockedNCode = lockedAssignments[nurse.id]?.[dayKey] === "N" ? "N" : "";
                    const resultNCode = displayResult?.assignments?.[nurse.id]?.[dayKey] ?? "";
                    const nCode = lockedNCode === "N" ? "N" : resultNCode;
                    const ofCode = displayResult?.derived_rest?.[nurse.id]?.[dayKey] ?? "";
                    const req = getDayRequest(requests, nurse.id, dayKey);
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    const requestCode = requestBadge(req);
                    const mainCode = nCode === "N" ? "N" : ofCode === "OF" ? "OF" : "";
                    const cellClass =
                      mainCode === "N"
                        ? "bg-emerald-700 text-white"
                        : mainCode === "OF"
                          ? "bg-sky-100 text-sky-900"
                          : holidayMeta.isHoliday
                            ? "bg-rose-100 text-slate-900"
                            : "bg-white text-slate-900";
                    return (
                      <td
                        key={`${nurse.id}-${dayKey}`}
                        className={`h-9 border px-0 py-0 text-center align-middle ${cellClass} ${rowDividerClass}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        <div className="flex h-9 flex-col items-center justify-center overflow-hidden">
                          <div className="h-4 w-full text-center text-[11px] font-bold leading-4">{mainCode}</div>
                          <div className="h-3 w-full truncate whitespace-nowrap text-center text-[9px] leading-3">{requestCode}</div>
                        </div>
                      </td>
                    );
                  })}
                  <td className={`border px-1 py-1 text-right ${rowDividerClass}`} style={{ width: COUNT_COL_WIDTH }}>{displayNCount}</td>
                  <td className={`border px-1 py-1 text-right ${rowDividerClass}`} style={{ width: COUNT_COL_WIDTH }}>{displayOFCount}</td>
                  <td className={`border px-1 py-1 text-right ${rowDividerClass}`} style={{ width: COUNT_COL_WIDTH }}>{nurseTotal?.requested_off_count ?? 0}</td>
                  <td className={`border px-1 py-1 text-right font-semibold ${rowDividerClass}`} style={{ width: REMAIN_COL_WIDTH }}>{nurseTotal?.remaining_work_days ?? 0}</td>
                  <td className={`border px-1 py-1 text-center font-semibold ${rowDividerClass}`} style={{ width: PRECEPT_COL_WIDTH }}>
                    {preceptRelationLabel(nurse.preceptee_id)}
                  </td>
                </tr>
              );
            })}

            {displayResult ? (
              <>
                <tr className="bg-slate-100 font-semibold">
                  <td className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center" style={{ width: NO_COL_WIDTH }}>-</td>
                  <td className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap" style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}>일자별 나이트 총원</td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`night-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {displayResult.totals.perDay[dayKey]?.night_total ?? 0}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={5} />
                </tr>
                <tr className="bg-slate-100 font-semibold">
                  <td className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center" style={{ width: NO_COL_WIDTH }}>-</td>
                  <td className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap" style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}>차팅 나이트 인원</td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`chart-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {displayResult.totals.perDay[dayKey]?.charting_night_total ?? 0}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={5} />
                </tr>
                <tr className="bg-slate-100 font-semibold">
                  <td className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center" style={{ width: NO_COL_WIDTH }}>-</td>
                  <td className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap" style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}>액팅 나이트 인원</td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`acting-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {displayResult.totals.perDay[dayKey]?.acting_night_total ?? 0}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={5} />
                </tr>
                <tr className="bg-slate-100 font-semibold">
                  <td className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center" style={{ width: NO_COL_WIDTH }}>-</td>
                  <td className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap" style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}>일자별 OFF 요청 수</td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    const offLikeRequestTotal = nurses.reduce((acc, nurse) => {
                      const req = getDayRequest(requests, nurse.id, dayKey);
                      const reqCodeRaw = String(req.request_code ?? "").trim().toUpperCase();
                      return acc + (req.requested_off || reqCodeRaw === "OFF" || reqCodeRaw === "H" ? 1 : 0);
                    }, 0);
                    return (
                      <td
                        key={`req-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {offLikeRequestTotal}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={5} />
                </tr>
              </>
            ) : null}
          </tbody>
        </table>
      </div>
    );
  };

  const issues = toStringArray(result?.diagnostics?.issues).map((item) => localizeDiagnosticText(item));
  const suggestions = toStringArray(result?.diagnostics?.suggestions).map((item) =>
    localizeDiagnosticText(item)
  );
  const autoRelaxMeta =
    result && result.diagnostics && typeof result.diagnostics === "object"
      ? ((result.diagnostics as Record<string, unknown>).auto_relax as Record<string, unknown> | undefined)
      : undefined;
  const autoRelaxApplied = autoRelaxMeta?.applied === true;
  const autoRelaxStep = autoRelaxMeta && typeof autoRelaxMeta.applied_step === "string" ? autoRelaxMeta.applied_step : "";
  const fullGenerateElapsedSeconds = fullGenerateProgress
    ? Math.max(0, Math.floor((fullGenerateNowMs - fullGenerateProgress.startedAtMs) / 1000))
    : 0;
  const fullGenerateAttemptPercent =
    fullGenerateProgress && fullGenerateProgress.total > 0
      ? Math.max(0, Math.min(100, Math.round((fullGenerateProgress.current / fullGenerateProgress.total) * 100)))
      : 0;
  const isFullGenerateRunning = loadingAction === "all" || loadingAction === "perfect";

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
          <button className="rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white disabled:bg-slate-400" onClick={() => void generate()} disabled={isLoading}>
            {loadingAction === "all" ? "전체 생성 중..." : "전체 생성"}
          </button>
          <button
            className="rounded bg-teal-700 px-3 py-2 text-sm font-semibold text-white disabled:bg-slate-400"
            onClick={generatePerfect}
            disabled={isLoading}
          >
            {loadingAction === "perfect"
              ? `완벽 전체생성 중... (${Math.max(1, perfectGenerateAttempt)}/${PERFECT_FULL_GENERATE_MAX_ATTEMPTS})`
              : "완벽 전체생성"}
          </button>
          <button
            className="rounded bg-indigo-700 px-3 py-2 text-sm font-semibold text-white disabled:bg-slate-400"
            onClick={saveCurrentSchedule}
            disabled={isLoading || !result || !isSolvedStatus(result.status)}
          >
            근무 저장
          </button>
          <button className="rounded bg-slate-700 px-3 py-2 text-sm font-semibold text-white disabled:bg-slate-400" onClick={() => void checkBackendHealth()} disabled={isCheckingBackend}>
            {isCheckingBackend ? "확인 중..." : "백엔드 상태 확인"}
          </button>
          <span className={`rounded px-2 py-1 text-xs font-semibold text-white ${backendStatus === "ok" ? "bg-emerald-700" : backendStatus === "fail" ? "bg-rose-700" : "bg-slate-500"}`}>
            Backend: {backendStatus === "ok" ? "OK" : backendStatus === "fail" ? "FAIL" : "UNKNOWN"}
          </span>
          {result ? <span className="rounded bg-slate-900 px-2 py-1 text-xs font-semibold text-white">상태: {statusLabel(result.status)}</span> : null}
          {autoRelaxApplied ? <span className="rounded bg-amber-700 px-2 py-1 text-xs font-semibold text-white">자동 완화 적용: {autoRelaxStep || "optional_rule"}</span> : null}
          {notice ? <span className="text-sm font-semibold text-emerald-700">{notice}</span> : null}
          {error ? <span className="text-sm font-semibold text-rose-700">{error}</span> : null}
        </div>

        {isFullGenerateRunning && fullGenerateProgress ? (
          <div className="mb-3 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
            <p className="font-semibold">
              진행 단계 {fullGenerateProgress.phaseIndex}/{fullGenerateProgress.phaseTotal}: {fullGenerateProgress.phaseLabel}
            </p>
            <p className="mt-1">
              시도 {fullGenerateProgress.current}/{fullGenerateProgress.total}
              {typeof fullGenerateProgress.cycle === "number" ? ` · 회차 ${fullGenerateProgress.cycle}` : ""}
              {typeof fullGenerateProgress.subCycle === "number" &&
              typeof fullGenerateProgress.subCycleTotal === "number"
                ? ` · 3팀 사이클 ${fullGenerateProgress.subCycle}/${fullGenerateProgress.subCycleTotal}`
                : ""}
              {loadingAction === "perfect" ? ` · 완벽 재시도 ${Math.max(1, perfectGenerateAttempt)}/${PERFECT_FULL_GENERATE_MAX_ATTEMPTS}` : ""}
              {` · 경과 ${fullGenerateElapsedSeconds}초`}
            </p>
            <div className="mt-2 h-2 w-full overflow-hidden rounded bg-emerald-100">
              <div
                className="h-full bg-emerald-600 transition-all duration-200"
                style={{ width: `${fullGenerateAttemptPercent}%` }}
              />
            </div>
            <p className="mt-2 text-[11px]">{fullGenerateProgress.detail}</p>
          </div>
        ) : null}

        {errorInfo ? (
          <div className="mb-3 rounded-lg border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900">
            <p className="font-bold">{errorInfo.title}</p>
            <p className="mt-1">{errorInfo.summary}</p>
            <p className="mt-2 font-semibold">원인</p>
            <ul className="list-disc space-y-1 pl-4">
              {errorInfo.reasons.map((reason, idx) => (
                <li key={`reason-${idx}`}>{reason}</li>
              ))}
            </ul>
            <p className="mt-2 font-semibold">조치</p>
            <ul className="list-disc space-y-1 pl-4">
              {errorInfo.actions.map((action, idx) => (
                <li key={`action-${idx}`}>{action}</li>
              ))}
            </ul>
          </div>
        ) : null}

      </section>

      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <h2 className="mb-2 text-sm font-bold">나이트 스케줄 결과 ({yearMonth.year}-{String(yearMonth.month).padStart(2, "0")})</h2>
        <p className="mb-2 text-xs text-slate-600">표시: N, OF / 배지: R(요청), H/V/무/T/P(고정 이벤트)</p>
        {renderScheduleResultGrid(result, sequenceLockedAssignments)}
      </section>

      <section className="grid gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
          <h2 className="mb-2 text-sm font-bold">위반 / 참고</h2>
          {result?.violations?.length ? (
            <ul className="max-h-[240px] space-y-1 overflow-auto text-xs">
              {result.violations.map((v, idx) => (
                <li key={`${v.rule}-${idx}`} className="rounded border px-2 py-1">
                  <span className="font-bold">{severityLabel(v.severity)}</span> {violationSummaryKo(v, nurseNoById)}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-slate-600">표시할 위반 내역이 없습니다.</p>
          )}
        </div>

        <div className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
          <h2 className="mb-2 text-sm font-bold">진단</h2>
          {result ? (
            <div className="space-y-2 text-xs">
              <div>
                <h3 className="font-semibold">문제점</h3>
                {issues.length ? (
                  <ul className="mt-1 list-disc space-y-1 pl-4">
                    {issues.map((issue, idx) => (
                      <li key={`${issue}-${idx}`}>{issue}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-slate-600">감지된 문제점이 없습니다.</p>
                )}
              </div>
              <div>
                <h3 className="font-semibold">권장 조정</h3>
                {suggestions.length ? (
                  <ul className="mt-1 list-disc space-y-1 pl-4">
                    {suggestions.map((s, idx) => (
                      <li key={`${s}-${idx}`}>{s}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-slate-600">권장 조정 항목이 없습니다.</p>
                )}
              </div>
              <details>
                <summary className="cursor-pointer font-semibold">진단 JSON 보기</summary>
                <pre className="mt-2 overflow-auto rounded bg-slate-100 p-2">{JSON.stringify(result.diagnostics, null, 2)}</pre>
              </details>
            </div>
          ) : (
            <p className="text-xs text-slate-600">스케줄을 생성하면 진단 내용을 확인할 수 있습니다.</p>
          )}
        </div>
      </section>

    </div>
  );
}
