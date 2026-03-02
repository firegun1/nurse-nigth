export type NurseGroup = "CHARTING" | "ACTING" | "DAY_KEEP" | "NIGHT_KEEP";
export type NurseTeam =
  | "TEAM_1"
  | "TEAM_2"
  | "TEAM_3"
  | "TEAM_4"
  | "TEAM_5"
  | "TEAM_6"
  | "TEAM_7"
  | "TEAM_8"
  | "PRECEPTEE"
  | "ETC"
  | "MANAGEMENT";

export type CoreTeamCode = "TEAM_1" | "TEAM_2" | "TEAM_3" | "TEAM_4";

export type FixedEvent =
  | "NONE"
  | "LEAVE_H"
  | "LEAVE_V"
  | "LEAVE_MU"
  | "PUBLIC_DUTY"
  | "EDUCATION"
  | "HALF_DAY";

export type RequestCode = "OFF" | "V" | "H" | "D" | "E" | "N" | "MD" | "P" | "EDU" | "DUTY" | "TRAIN" | "NA";

export type DayRequest = {
  requested_off: boolean;
  fixed_event: FixedEvent;
  request_code?: RequestCode | "";
};

export type RequestsMap = Record<string, Record<string, DayRequest>>;

export type Nurse = {
  id: string;
  name: string;
  group: NurseGroup;
  team: NurseTeam;
  can_night: boolean;
  min_nights?: number;
  max_nights?: number;
  hire_date?: string;
  preceptee_id?: string;
};

export type ObjectiveWeights = {
  run1: number;
  dev2: number;
  dev3: number;
  fair: number;
  night_keep_run2_pref?: number;
};

export type RunTarget = {
  run1: number;
  run2: number;
  run3: number;
  run4: number;
};

export type NightSettings = {
  total_nurses: number;
  charting_count: number;
  acting_count: number;
  off_quota_per_nurse: number;
  night_keep_off_quota_per_nurse: number;
  night_keep_work_days_per_nurse: number;
  enable_team1_night_work_days: boolean;
  team1_night_work_days_min: number;
  team1_night_work_days_max: number;
  team1_night_work_days?: number;
  min_day_shifts: number;
  max_day_shifts: number;
  min_evening_shifts: number;
  max_evening_shifts: number;
  min_nights: number;
  max_nights: number;
  enable_charting_night_range: boolean;
  enable_acting_night_range: boolean;
  charting_night_range: [number, number];
  acting_night_range: [number, number];
  total_night_range: [number, number];
  enable_sunday_holiday_night_max: boolean;
  sunday_holiday_night_max: number;
  enable_team_nursing: boolean;
  enable_precept_relation_sync: boolean;
  exempt_night_keep_from_run_gap?: boolean;
  stage_require_daily_coverage?: boolean;
  run_distribution_target: RunTarget;
  min_gap_days_between_night_runs: number;
  min_rest_days_after_run_end: number;
  prefer_second_rest_day: boolean;
  prefer_second_rest_day_weight: number;
  forbid_night_on_requested_off_day: boolean;
  forbid_night_before_requested_off: boolean;
  forbid_night_before_fixed_event: boolean;
  auto_relax_on_infeasible?: boolean;
  solver_max_time_seconds?: number;
  solver_workers?: number;
  solver_stop_after_first_solution?: boolean;
  solver_random_seed?: number;
  solver_randomize_search?: boolean;
  solver_log_search_progress?: boolean;
  pipeline_preset?: "FAST" | "BALANCED" | "STRICT";
  pipeline_tries?: number;
  pipeline_time_budget_seconds?: number;
  stage_a_solver_seconds?: number;
  run3_gate_probability?: number;
  repair_iters?: number;
  repair_accept_worse_prob?: number;
  penalty_3?: number;
  penalty_4?: number;
  debug_violation_logs?: boolean;
  enable_local_repair?: boolean;
  run3_target_ratio?: number;
  use_most_constrained_first?: boolean;
  use_shuffled_heuristic?: boolean;
  stage_remaining_team_codes?: CoreTeamCode[];
  stage_remaining_team_min_per_day?: number;
  conflict_day_priority?: string[];
  conflict_team_priority?: CoreTeamCode[];
  prev_last_night_day_by_nurse?: Record<string, string>;
  day_type_shift_targets?: {
    weekday: { D: number; E: number; N: number };
    weekend: { D: number; E: number; N: number };
  };
  daily_shift_targets_by_date?: Record<string, { D: number; E: number; N: number }>;
  per_nurse_shift_work_targets?: Record<string, { D?: number; E?: number; N?: number }>;
  objective_weights: ObjectiveWeights;
};

export type YearMonth = {
  year: number;
  month: number;
};

export type GeneratePayload = {
  year: number;
  month: number;
  settings: NightSettings;
  nurses: Nurse[];
  requests: RequestsMap;
  boundaryPrev3?: Record<string, string[]>;
  boundaryPrevLastNightByNurse?: Record<string, number>;
  holidayDates?: string[];
  lockedAssignments?: Record<string, Record<string, string>>;
  stageTeamCode?: CoreTeamCode;
  stageDailyTargetByDate?: Record<string, number>;
  stageDailyHardTargetByDate?: Record<string, number>;
  stageDailyHardMinByDate?: Record<string, number>;
  stageDailyHardMaxByDate?: Record<string, number>;
  stageDailyTargetWeight?: number;
};

export type PerDayTotal = {
  night_total: number;
  charting_night_total: number;
  acting_night_total: number;
  requested_off_total: number;
};

export type PerNurseTotal = {
  n_count: number;
  of_reserved_count: number;
  requested_off_count: number;
  fixed_event_count: number;
  remaining_work_days: number;
};

export type Violation = {
  severity: "ERROR" | "WARNING" | "INFO";
  nurseId: string;
  date: string;
  rule: string;
  message: string;
};

export type GenerateResponse = {
  status: "OPTIMAL" | "FEASIBLE" | "INFEASIBLE" | "UNKNOWN";
  assignments: Record<string, Record<string, string>>;
  derived_rest: Record<string, Record<string, string>>;
  totals: {
    perDay: Record<string, PerDayTotal>;
    perNurse: Record<string, PerNurseTotal>;
  };
  violations: Violation[];
  diagnostics: Record<string, unknown>;
};

export type LockedAssignments = Record<string, Record<string, string>>;

export type SavedScheduleSnapshot = {
  year: number;
  month: number;
  result: GenerateResponse;
  lockedAssignments: LockedAssignments;
  savedAt: string;
};
