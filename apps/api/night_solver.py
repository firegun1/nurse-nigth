from __future__ import annotations

import calendar
import math
import random
import re
from copy import deepcopy
from datetime import date, datetime
from typing import Any, Dict, List, Tuple

from ortools.sat.python import cp_model

FIXED_EVENT_NONE = "NONE"
LEAVE_EVENTS = {"LEAVE_H", "LEAVE_V", "LEAVE_MU"}
BLOCKING_EVENTS = LEAVE_EVENTS | {"PUBLIC_DUTY", "EDUCATION", "HALF_DAY"}
GROUP_CHARTING = "CHARTING"
GROUP_ACTING = "ACTING"
GROUP_DAY_KEEP = "DAY_KEEP"
GROUP_NIGHT_KEEP = "NIGHT_KEEP"
TEAM_PRECEPTEE = "PRECEPTEE"
PRECEPT_RELATION_CODES = tuple("ABCDEFGHIJKL")
PRECEPT_RELATION_SET = set(PRECEPT_RELATION_CODES)
TEAM_CORE_CODES = ("TEAM_1", "TEAM_2", "TEAM_3", "TEAM_4")
HEAD_NURSE_ID = "30711"

PIPELINE_PRESETS: Dict[str, Dict[str, float]] = {
    "FAST": {"tries": 20, "gate_p": 0.60, "repair_iters": 10, "penalty_3": 30, "penalty_4": 150},
    "BALANCED": {"tries": 60, "gate_p": 0.75, "repair_iters": 40, "penalty_3": 60, "penalty_4": 300},
    "STRICT": {"tries": 150, "gate_p": 0.85, "repair_iters": 120, "penalty_3": 90, "penalty_4": 600},
}
DEFAULT_PIPELINE_PRESET = "BALANCED"


def normalize_float(
    value: Any, default_value: float, min_value: float = 0.0, max_value: float | None = None
) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        parsed = default_value
    parsed = max(min_value, parsed)
    if max_value is not None:
        parsed = min(max_value, parsed)
    return parsed


def resolve_pipeline_profile(settings: Dict[str, Any], is_stage_mode: bool = False) -> Dict[str, float]:
    raw_name = str(settings.get("pipeline_preset", DEFAULT_PIPELINE_PRESET)).strip().upper()
    if raw_name not in PIPELINE_PRESETS:
        raw_name = DEFAULT_PIPELINE_PRESET
    base = dict(PIPELINE_PRESETS[raw_name])

    # Allow explicit overrides while preserving preset defaults.
    base["tries"] = float(normalize_int(settings.get("pipeline_tries"), int(base["tries"]), min_value=1))
    base["gate_p"] = normalize_float(settings.get("run3_gate_probability"), float(base["gate_p"]), 0.0, 1.0)
    base["repair_iters"] = float(normalize_int(settings.get("repair_iters"), int(base["repair_iters"]), min_value=0))
    base["penalty_3"] = float(normalize_int(settings.get("penalty_3"), int(base["penalty_3"]), min_value=0))
    base["penalty_4"] = float(normalize_int(settings.get("penalty_4"), int(base["penalty_4"]), min_value=0))

    # Stage generation requests are already iterated by outer loops; keep internal work bounded.
    if is_stage_mode:
        base["tries"] = 1.0
        base["repair_iters"] = min(base["repair_iters"], 20.0)

    return base


def extract_runs_from_row(row: List[int]) -> List[Tuple[int, int]]:
    runs: List[Tuple[int, int]] = []
    run_start = -1
    for d_idx, val in enumerate(row):
        if val == 1 and run_start < 0:
            run_start = d_idx
        if val == 0 and run_start >= 0:
            runs.append((run_start, d_idx - 1))
            run_start = -1
    if run_start >= 0:
        runs.append((run_start, len(row) - 1))
    return runs


def detect_three_plus_segments(
    assignment_binary: List[List[int]],
    nurse_ids: List[str] | None = None,
) -> List[Dict[str, Any]]:
    segments: List[Dict[str, Any]] = []
    for n_idx, row in enumerate(assignment_binary):
        for start_idx, end_idx in extract_runs_from_row(row):
            run_len = end_idx - start_idx + 1
            if run_len < 3:
                continue
            segments.append(
                {
                    "nurse_idx": n_idx,
                    "nurse_id": nurse_ids[n_idx] if nurse_ids and n_idx < len(nurse_ids) else str(n_idx),
                    "start": start_idx,
                    "end": end_idx,
                    "length": run_len,
                }
            )
    return segments


def compute_schedule_score(
    assignment_binary: List[List[int]],
    penalty_3: int,
    penalty_4: int,
    hard_violations: int = 0,
    nurse_ids: List[str] | None = None,
) -> Dict[str, Any]:
    segments = detect_three_plus_segments(assignment_binary, nurse_ids)
    run3_segments = [seg for seg in segments if int(seg["length"]) == 3]
    run4plus_segments = [seg for seg in segments if int(seg["length"]) >= 4]
    run3_count = len(run3_segments)
    run4plus_count = len(run4plus_segments)
    run_penalty = penalty_3 * run3_count + penalty_4 * run4plus_count
    hard_penalty = max(0, hard_violations) * 1_000_000_000
    total_penalty = hard_penalty + run_penalty

    by_nurse: Dict[str, int] = {}
    for seg in segments:
        nurse_key = str(seg["nurse_id"])
        by_nurse[nurse_key] = by_nurse.get(nurse_key, 0) + 1
    top5 = sorted(by_nurse.items(), key=lambda item: (-item[1], item[0]))[:5]

    total_runs = 0
    for row in assignment_binary:
        total_runs += len(extract_runs_from_row(row))
    run3_ratio = (run3_count / total_runs) if total_runs > 0 else 0.0

    return {
        "run3_count": run3_count,
        "run4plus_count": run4plus_count,
        "run3_nurse_count": len(by_nurse),
        "run3_ratio": run3_ratio,
        "top5_nurses": [{"nurse_id": nurse_id, "count": cnt} for nurse_id, cnt in top5],
        "run_penalty": run_penalty,
        "hard_penalty": hard_penalty,
        "total_penalty": total_penalty,
    }


def try_assign_with_gate(
    row: List[int],
    day_idx: int,
    gate_probability: float,
    rng: random.Random,
    alternatives_count: int = 0,
) -> bool:
    if day_idx < 0 or day_idx >= len(row):
        return False
    if row[day_idx] == 1:
        return True

    creates_three_run = False
    for start_idx in range(max(0, day_idx - 2), min(day_idx, len(row) - 3) + 1):
        window = [row[start_idx + o] for o in range(3)]
        window[day_idx - start_idx] = 1
        if window[0] == 1 and window[1] == 1 and window[2] == 1:
            creates_three_run = True
            break
    if not creates_three_run:
        return True
    if alternatives_count <= 0:
        return True
    return rng.random() >= gate_probability


def infer_conflict_reason_from_issue(issue_text: str, team_code: str) -> str:
    text = str(issue_text or "")
    low = text.lower()
    if f"{team_code}에 필수 팀 커버 가능한 인원이 없습니다." in text or f"단계 생성 대상 {team_code}에 가능한 인원이 없습니다." in text:
        return "NO_CANDIDATE_TEAM_MIN"
    if "gap violation" in low or "런간격" in text or "간격 제약" in text:
        return "RUN_GAP"
    if "전날" in text:
        return "PREV_DAY_BAN"
    if "boundary" in low or "경계" in text or "-1" in text or "-2" in text or "-3" in text or "-4" in text or "-5" in text:
        return "BOUNDARY_-1_-5"
    if "night_keep" in low and ("rest" in low or "휴식" in text):
        return "NIGHT_KEEP_REST"
    if "총 가능 인원" in text or "total max" in low or "최소 필요" in text or "하드 타깃" in text or "하드 하한" in text or "하드 상한" in text:
        return "TOTAL_HEADCOUNT"
    return "TOTAL_HEADCOUNT"


def build_team_conflict_signatures(
    stage_team_code: str,
    day_capacity: Dict[str, Dict[str, int]],
    issues: List[str],
) -> List[Dict[str, Any]]:
    if stage_team_code not in TEAM_CORE_CODES:
        return []
    team_suffix = stage_team_code.split("_", 1)[1]
    team_key = f"team_{team_suffix.lower()}_available"
    day_rule_counter: Dict[str, Dict[str, int]] = {day_key: {} for day_key in day_capacity.keys()}
    day_top_rules: Dict[str, List[str]] = {}

    for issue in issues:
        if not isinstance(issue, str):
            continue
        day_keys = re.findall(r"\d{4}-\d{2}-\d{2}", issue)
        if not day_keys:
            continue
        reason = infer_conflict_reason_from_issue(issue, stage_team_code)
        for day_key in day_keys:
            if day_key not in day_rule_counter:
                continue
            bucket = day_rule_counter[day_key]
            bucket[reason] = bucket.get(reason, 0) + 1

    signatures: List[Dict[str, Any]] = []
    for day_key, cap in day_capacity.items():
        candidate_count = normalize_int(cap.get(team_key), 0, min_value=0)
        bucket = day_rule_counter.get(day_key, {})
        if candidate_count <= 0:
            bucket["NO_CANDIDATE_TEAM_MIN"] = bucket.get("NO_CANDIDATE_TEAM_MIN", 0) + 2
        total_available = normalize_int(cap.get("total_available"), 0, min_value=0)
        total_min_required = normalize_int(cap.get("total_min_required"), 0, min_value=0)
        if total_available < total_min_required:
            bucket["TOTAL_HEADCOUNT"] = bucket.get("TOTAL_HEADCOUNT", 0) + 1

        if not bucket:
            continue
        ranked = sorted(bucket.items(), key=lambda item: (-item[1], item[0]))
        primary_reason = ranked[0][0]
        top_rules = [rule for rule, _count in ranked[:3]]
        day_top_rules[day_key] = top_rules
        signatures.append(
            {
                "team": stage_team_code,
                "day": day_key,
                "reason": primary_reason,
                "candidate_count": candidate_count,
                "top_blocking_rules": top_rules,
            }
        )

    signatures.sort(key=lambda item: (item.get("candidate_count", 0), item.get("day", "")))
    return signatures


def normalize_nurse_group(value: Any) -> str:
    raw = str(value).strip().upper()
    if raw in {GROUP_CHARTING, GROUP_ACTING, GROUP_DAY_KEEP, GROUP_NIGHT_KEEP}:
        return raw
    return GROUP_ACTING


def is_day_only_nurse(nurse_id: str, group: str) -> bool:
    return nurse_id == HEAD_NURSE_ID or group == GROUP_DAY_KEEP


def normalize_precept_relation(value: Any) -> str:
    raw = str(value).strip().upper()
    if raw in PRECEPT_RELATION_SET:
        return raw
    return ""


def month_date_keys(year: int, month: int) -> List[str]:
    days = calendar.monthrange(year, month)[1]
    return [date(year, month, d).isoformat() for d in range(1, days + 1)]


def normalize_range(value: Any, default_pair: Tuple[int, int]) -> Tuple[int, int]:
    if not isinstance(value, (list, tuple)) or len(value) != 2:
        return default_pair
    try:
        left = int(value[0])
        right = int(value[1])
    except (TypeError, ValueError):
        return default_pair
    if left > right:
        left, right = right, left
    return left, right


def normalize_int(value: Any, default_value: int, min_value: int = 0) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default_value
    return max(min_value, parsed)


def normalize_bool(value: Any, default_value: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in {"true", "1", "yes", "on"}:
            return True
        if lowered in {"false", "0", "no", "off"}:
            return False
    return default_value


def parse_priority_day_keys(value: Any, date_keys: List[str]) -> Dict[str, int]:
    if not isinstance(value, list):
        return {}
    allowed = set(date_keys)
    parsed: Dict[str, int] = {}
    for raw in value:
        key = str(raw).strip()
        if key in allowed and key not in parsed:
            parsed[key] = len(parsed)
    return parsed


def parse_priority_team_codes(value: Any) -> Dict[str, int]:
    if not isinstance(value, list):
        return {}
    parsed: Dict[str, int] = {}
    for raw in value:
        code = str(raw).strip().upper()
        if code in TEAM_CORE_CODES and code not in parsed:
            parsed[code] = len(parsed)
    return parsed


def parse_boundary_codes(boundary_prev3: Dict[str, List[str]], nurse_ids: List[str]) -> Dict[str, List[int]]:
    parsed: Dict[str, List[int]] = {}
    for nurse_id in nurse_ids:
        raw_codes = boundary_prev3.get(nurse_id, ["", "", ""])
        if not isinstance(raw_codes, list):
            raw_codes = ["", "", ""]
        values: List[int] = []
        for i in range(3):
            code = str(raw_codes[i]).strip().upper() if i < len(raw_codes) else ""
            values.append(1 if code == "N" else 0)
        parsed[nurse_id] = values
    return parsed


def parse_prev_last_night_offsets(
    raw_map: Dict[str, Any], nurse_ids: List[str]
) -> Dict[str, int]:
    parsed: Dict[str, int] = {}
    if not isinstance(raw_map, dict):
        return parsed
    for nurse_id in nurse_ids:
        raw_value = raw_map.get(nurse_id)
        try:
            value = int(raw_value)
        except (TypeError, ValueError):
            continue
        if -5 <= value <= -1:
            parsed[nurse_id] = value
    return parsed


def get_day_request(
    requests: Dict[str, Dict[str, Dict[str, Any]]],
    nurse_id: str,
    day_key: str,
) -> Tuple[int, str, str]:
    nurse_map = requests.get(nurse_id, {})
    day_map = nurse_map.get(day_key, {}) if isinstance(nurse_map, dict) else {}
    requested_off = bool(day_map.get("requested_off", False))
    fixed_event = str(day_map.get("fixed_event", FIXED_EVENT_NONE)).upper()
    request_code = str(day_map.get("request_code", "")).strip().upper()
    if fixed_event not in BLOCKING_EVENTS and fixed_event != FIXED_EVENT_NONE:
        fixed_event = FIXED_EVENT_NONE
    return (1 if requested_off else 0), fixed_event, request_code


def make_empty_grid(nurse_ids: List[str], date_keys: List[str]) -> Dict[str, Dict[str, str]]:
    return {nurse_id: {day_key: "" for day_key in date_keys} for nurse_id in nurse_ids}


def build_sample_payload(year: int | None = None, month: int | None = None) -> Dict[str, Any]:
    today = datetime.today()
    target_year = year or today.year
    target_month = month or today.month
    days = calendar.monthrange(target_year, target_month)[1]

    settings = {
        "total_nurses": 30,
        "charting_count": 12,
        "acting_count": 18,
        "off_quota_per_nurse": 9,
        "night_keep_off_quota_per_nurse": 15,
        "night_keep_work_days_per_nurse": 15,
        "enable_team1_night_work_days": False,
        "team1_night_work_days_min": 6,
        "team1_night_work_days_max": 6,
        "min_nights": 4,
        "max_nights": 7,
        "enable_charting_night_range": True,
        "enable_acting_night_range": True,
        "charting_night_range": [2, 3],
        "acting_night_range": [3, 4],
        "total_night_range": [5, 6],
        "enable_sunday_holiday_night_max": False,
        "sunday_holiday_night_max": 6,
        "enable_team_nursing": False,
        "enable_precept_relation_sync": False,
        "run_distribution_target": {"run1": 0, "run2": 80, "run3": 20, "run4": 0},
        "min_gap_days_between_night_runs": 6,
        "min_rest_days_after_run_end": 1,
        "night_keep_min_rest_days_after_run_end": 2,
        "night_keep_run2_target_pct": 0,
        "night_keep_run2_max_pct": 10,
        "prefer_second_rest_day": True,
        "prefer_second_rest_day_weight": 5,
        "forbid_night_on_requested_off_day": True,
        "forbid_night_before_requested_off": True,
        "forbid_night_before_fixed_event": True,
        "auto_relax_on_infeasible": False,
        "pipeline_preset": "BALANCED",
        "pipeline_tries": 60,
        "pipeline_time_budget_seconds": 24,
        "stage_a_solver_seconds": 3,
        "run3_gate_probability": 0.75,
        "repair_iters": 40,
        "repair_accept_worse_prob": 0.05,
        "penalty_3": 60,
        "penalty_4": 300,
        "enable_local_repair": True,
        "debug_violation_logs": True,
        "run3_target_ratio": 0.1,
        "objective_weights": {"run1": 1000, "dev2": 20, "dev3": 20, "fair": 8},
    }

    nurses: List[Dict[str, Any]] = []
    for idx in range(30):
        nurses.append(
            {
                "id": f"N{idx + 1:02d}",
                "name": f"Nurse{idx + 1:02d}",
                "group": "CHARTING" if idx < 12 else "ACTING",
                "team": TEAM_CORE_CODES[idx % len(TEAM_CORE_CODES)],
                "can_night": True,
            }
        )

    requests: Dict[str, Dict[str, Dict[str, Any]]] = {n["id"]: {} for n in nurses}

    def put_request(nurse_id: str, day: int, requested_off: bool = False, fixed_event: str = FIXED_EVENT_NONE) -> None:
        if day < 1 or day > days:
            return
        key = date(target_year, target_month, day).isoformat()
        current = requests[nurse_id].get(key, {"requested_off": False, "fixed_event": FIXED_EVENT_NONE})
        current["requested_off"] = bool(current["requested_off"]) or requested_off
        if fixed_event != FIXED_EVENT_NONE:
            current["fixed_event"] = fixed_event
        requests[nurse_id][key] = current

    for i, nurse in enumerate(nurses):
        nurse_id = nurse["id"]
        put_request(nurse_id, (i % 7) + 2, requested_off=True)
        if i % 10 == 0:
            put_request(nurse_id, ((i * 2) % days) + 1, fixed_event="EDUCATION")
        if i % 12 == 0:
            put_request(nurse_id, ((i * 3) % days) + 1, fixed_event="HALF_DAY")
        if i % 15 == 0:
            put_request(nurse_id, ((i * 4) % days) + 1, fixed_event="PUBLIC_DUTY")

    return {
        "year": target_year,
        "month": target_month,
        "settings": settings,
        "nurses": nurses,
        "requests": requests,
        "boundaryPrev3": {},
        "boundaryPrevLastNightByNurse": {},
        "holidayDates": [],
    }


def _generate_night_schedule_once(payload: Dict[str, Any]) -> Dict[str, Any]:
    year = normalize_int(payload.get("year"), datetime.today().year, min_value=2000)
    month = normalize_int(payload.get("month"), datetime.today().month, min_value=1)
    if month > 12:
        month = 12

    settings = payload.get("settings", {}) or {}
    nurses: List[Dict[str, Any]] = payload.get("nurses", []) or []
    requests: Dict[str, Dict[str, Dict[str, Any]]] = payload.get("requests", {}) or {}
    boundary_prev3: Dict[str, List[str]] = payload.get("boundaryPrev3", {}) or {}
    boundary_prev_last_night_raw: Dict[str, Any] = payload.get("boundaryPrevLastNightByNurse", {}) or {}
    holiday_dates_raw = payload.get("holidayDates", []) or []
    locked_assignments_raw = payload.get("lockedAssignments", {}) or {}
    stage_team_code_raw = payload.get("stageTeamCode", "")
    stage_daily_target_raw = payload.get("stageDailyTargetByDate", {}) or {}
    stage_daily_hard_target_raw = payload.get("stageDailyHardTargetByDate", {}) or {}
    stage_daily_hard_min_raw = payload.get("stageDailyHardMinByDate", {}) or {}
    stage_daily_hard_max_raw = payload.get("stageDailyHardMaxByDate", {}) or {}
    stage_daily_target_weight = normalize_int(payload.get("stageDailyTargetWeight"), 300, min_value=0)
    stage_require_daily_coverage = False
    stage_team_code = str(stage_team_code_raw).strip().upper()
    if stage_team_code not in TEAM_CORE_CODES:
        stage_team_code = ""
    elif normalize_bool(settings.get("stage_require_daily_coverage"), False):
        stage_require_daily_coverage = True
    if not isinstance(stage_daily_target_raw, dict):
        stage_daily_target_raw = {}
    if not isinstance(stage_daily_hard_target_raw, dict):
        stage_daily_hard_target_raw = {}
    if not isinstance(stage_daily_hard_min_raw, dict):
        stage_daily_hard_min_raw = {}
    if not isinstance(stage_daily_hard_max_raw, dict):
        stage_daily_hard_max_raw = {}
    holiday_dates = {
        str(value)
        for value in holiday_dates_raw
        if isinstance(value, str) and len(str(value)) == 10
    }

    date_keys = month_date_keys(year, month)
    day_count = len(date_keys)
    nurse_count = len(nurses)
    nurse_ids = [str(n.get("id", f"N{idx + 1:02d}")) for idx, n in enumerate(nurses)]
    stage_daily_target_by_idx: Dict[int, int] = {}
    stage_daily_hard_target_by_idx: Dict[int, int] = {}
    stage_daily_hard_min_by_idx: Dict[int, int] = {}
    stage_daily_hard_max_by_idx: Dict[int, int] = {}
    for d_idx, day_key in enumerate(date_keys):
        if day_key not in stage_daily_target_raw:
            pass
        else:
            try:
                target_val = int(stage_daily_target_raw.get(day_key))
            except (TypeError, ValueError):
                target_val = -1
            if target_val >= 0:
                stage_daily_target_by_idx[d_idx] = max(0, min(nurse_count, target_val))
        if day_key not in stage_daily_hard_target_raw:
            pass
        else:
            try:
                hard_target_val = int(stage_daily_hard_target_raw.get(day_key))
            except (TypeError, ValueError):
                hard_target_val = -1
            if hard_target_val >= 0:
                stage_daily_hard_target_by_idx[d_idx] = max(0, min(nurse_count, hard_target_val))
        if day_key not in stage_daily_hard_min_raw:
            pass
        else:
            try:
                hard_min_val = int(stage_daily_hard_min_raw.get(day_key))
            except (TypeError, ValueError):
                hard_min_val = -1
            if hard_min_val >= 0:
                stage_daily_hard_min_by_idx[d_idx] = max(0, min(nurse_count, hard_min_val))
        if day_key not in stage_daily_hard_max_raw:
            continue
        try:
            hard_max_val = int(stage_daily_hard_max_raw.get(day_key))
        except (TypeError, ValueError):
            continue
        stage_daily_hard_max_by_idx[d_idx] = max(0, min(nurse_count, hard_max_val))

    if nurse_count == 0:

        return {
            "status": "INFEASIBLE",
            "assignments": {},
            "derived_rest": {},
            "totals": {"perDay": {}, "perNurse": {}},
            "violations": [
                {
                    "severity": "ERROR",
                    "nurseId": "",
                    "date": "",
                    "rule": "INPUT",
                    "message": "간호사 정보가 없습니다.",
                }
            ],
            "diagnostics": {
                "issues": ["최소 1명 이상의 간호사가 필요합니다."],
                "suggestions": ["간호사 목록을 입력한 뒤 다시 시도해 주세요."],
            },
        }

    nurse_groups = [normalize_nurse_group(n.get("group", GROUP_ACTING)) for n in nurses]
    nurse_teams = [str(n.get("team", "ETC")).strip().upper() for n in nurses]
    nurse_is_preceptee = [team == TEAM_PRECEPTEE for team in nurse_teams]
    counted_night_indices = [idx for idx in range(nurse_count) if not nurse_is_preceptee[idx]]
    counted_night_count = len(counted_night_indices)
    charting_indices = [idx for idx, group in enumerate(nurse_groups) if group == GROUP_CHARTING]
    acting_indices = [idx for idx, group in enumerate(nurse_groups) if group == GROUP_ACTING]
    day_keep_indices = [idx for idx, group in enumerate(nurse_groups) if group == GROUP_DAY_KEEP]
    night_keep_indices = [idx for idx, group in enumerate(nurse_groups) if group == GROUP_NIGHT_KEEP]
    counted_charting_indices = [idx for idx in charting_indices if not nurse_is_preceptee[idx]]
    counted_acting_indices = [idx for idx in acting_indices if not nurse_is_preceptee[idx]]
    counted_night_keep_indices = [idx for idx in night_keep_indices if not nurse_is_preceptee[idx]]
    core_team_indices: Dict[str, List[int]] = {
        team_code: [idx for idx, team in enumerate(nurse_teams) if team == team_code]
        for team_code in TEAM_CORE_CODES
    }
    for d_idx in range(day_count):
        if d_idx in stage_daily_hard_target_by_idx:
            stage_daily_hard_target_by_idx[d_idx] = max(
                0, min(counted_night_count, stage_daily_hard_target_by_idx[d_idx])
            )
        if d_idx in stage_daily_hard_min_by_idx:
            stage_daily_hard_min_by_idx[d_idx] = max(
                0, min(counted_night_count, stage_daily_hard_min_by_idx[d_idx])
            )
        if d_idx in stage_daily_hard_max_by_idx:
            stage_daily_hard_max_by_idx[d_idx] = max(
                0, min(counted_night_count, stage_daily_hard_max_by_idx[d_idx])
            )
    locked_assignments: Dict[str, Dict[str, Any]] = (
        locked_assignments_raw if isinstance(locked_assignments_raw, dict) else {}
    )
    locked_night_values: List[List[int]] = [[-1 for _ in range(day_count)] for _ in range(nurse_count)]
    locked_night_counts = [0 for _ in range(nurse_count)]
    locked_day_counts = [0 for _ in range(nurse_count)]
    for n_idx, nurse_id in enumerate(nurse_ids):
        nurse_locked = locked_assignments.get(nurse_id, {})
        if not isinstance(nurse_locked, dict):
            continue
        for d_idx, day_key in enumerate(date_keys):
            if day_key not in nurse_locked:
                continue
            code = str(nurse_locked.get(day_key, "")).strip().upper()
            locked_value = 1 if code == "N" else 0
            locked_night_values[n_idx][d_idx] = locked_value
            locked_day_counts[n_idx] += 1
            if locked_value == 1:
                locked_night_counts[n_idx] += 1
    locked_has_full_row_raw = [locked_day_counts[n_idx] == day_count for n_idx in range(nurse_count)]

    stage_soft_lock_enabled = normalize_bool(settings.get("stage_soft_lock_enabled"), bool(stage_team_code))
    default_soft_lock_penalty = 50000 if stage_team_code == "TEAM_4" else 30000
    stage_soft_lock_penalty = normalize_int(
        settings.get("stage_soft_lock_penalty"), default_soft_lock_penalty, min_value=0
    )
    default_soft_lock_max_changes = 2 if stage_team_code == "TEAM_4" else 1
    stage_soft_lock_max_changes = normalize_int(
        settings.get("stage_soft_lock_max_changes"), default_soft_lock_max_changes, min_value=0
    )
    stage_soft_lock_count_delta = normalize_int(
        settings.get("stage_soft_lock_count_delta"), 1, min_value=0
    )
    stage_soft_lock_team_codes_raw = settings.get("stage_soft_lock_team_codes")
    stage_soft_lock_team_codes: set[str] = set()
    if stage_soft_lock_enabled and stage_team_code in TEAM_CORE_CODES:
        stage_idx = TEAM_CORE_CODES.index(stage_team_code)
        default_soft_lock_teams = set(TEAM_CORE_CODES[:stage_idx])
        if isinstance(stage_soft_lock_team_codes_raw, list):
            parsed_codes = {
                str(code).strip().upper()
                for code in stage_soft_lock_team_codes_raw
                if isinstance(code, str)
            }
            stage_soft_lock_team_codes = {
                code for code in parsed_codes if code in TEAM_CORE_CODES and code in default_soft_lock_teams
            }
        else:
            stage_soft_lock_team_codes = default_soft_lock_teams

    soft_lock_cell: List[List[bool]] = [[False for _ in range(day_count)] for _ in range(nurse_count)]
    soft_lock_nurse_indices: set[int] = set()
    if stage_soft_lock_enabled and stage_soft_lock_team_codes:
        for n_idx in range(nurse_count):
            if nurse_teams[n_idx] not in stage_soft_lock_team_codes:
                continue
            if locked_day_counts[n_idx] <= 0:
                continue
            for d_idx in range(day_count):
                if locked_night_values[n_idx][d_idx] == -1:
                    continue
                soft_lock_cell[n_idx][d_idx] = True
            if any(soft_lock_cell[n_idx]):
                soft_lock_nurse_indices.add(n_idx)

    # Nurses covered by soft-lock are no longer treated as fully hard-locked rows.
    locked_has_full_row = [
        locked_has_full_row_raw[n_idx] and n_idx not in soft_lock_nurse_indices
        for n_idx in range(nurse_count)
    ]

    off_quota = normalize_int(settings.get("off_quota_per_nurse"), 9)
    night_keep_work_days = normalize_int(settings.get("night_keep_work_days_per_nurse"), 15)
    enable_team1_night_work_days = normalize_bool(settings.get("enable_team1_night_work_days"), False)
    team1_night_work_days_legacy = normalize_int(settings.get("team1_night_work_days"), 6, min_value=0)
    team1_night_work_days_min = normalize_int(
        settings.get("team1_night_work_days_min"),
        team1_night_work_days_legacy,
        min_value=0,
    )
    team1_night_work_days_max = normalize_int(
        settings.get("team1_night_work_days_max"),
        team1_night_work_days_legacy,
        min_value=0,
    )
    if team1_night_work_days_min > team1_night_work_days_max:
        team1_night_work_days_min, team1_night_work_days_max = (
            team1_night_work_days_max,
            team1_night_work_days_min,
        )
    if night_keep_work_days > day_count:
        night_keep_work_days = day_count
    night_keep_off_quota = max(0, day_count - night_keep_work_days)
    if team1_night_work_days_min > day_count:
        team1_night_work_days_min = day_count
    if team1_night_work_days_max > day_count:
        team1_night_work_days_max = day_count
    min_nights_default = normalize_int(settings.get("min_nights"), 8)
    max_nights_default = normalize_int(settings.get("max_nights"), 10)
    if min_nights_default > max_nights_default:
        min_nights_default, max_nights_default = max_nights_default, min_nights_default

    charting_min, charting_max = normalize_range(settings.get("charting_night_range"), (2, 3))
    acting_min, acting_max = normalize_range(settings.get("acting_night_range"), (3, 4))
    total_min, total_max = normalize_range(settings.get("total_night_range"), (5, 6))
    enable_charting_night_range = normalize_bool(settings.get("enable_charting_night_range"), True)
    enable_acting_night_range = normalize_bool(settings.get("enable_acting_night_range"), True)
    enable_sunday_holiday_night_max = normalize_bool(settings.get("enable_sunday_holiday_night_max"), False)
    sunday_holiday_night_max = normalize_int(settings.get("sunday_holiday_night_max"), total_max)
    enable_team_nursing = normalize_bool(settings.get("enable_team_nursing"), False)
    enable_precept_relation_sync = normalize_bool(settings.get("enable_precept_relation_sync"), False)

    gap_days = normalize_int(settings.get("min_gap_days_between_night_runs"), 6, min_value=1)
    exempt_night_keep_from_run_gap = normalize_bool(settings.get("exempt_night_keep_from_run_gap"), False)
    rest_min_days = normalize_int(settings.get("min_rest_days_after_run_end"), 1, min_value=1)

    prefer_second_rest = normalize_bool(settings.get("prefer_second_rest_day"), True)
    prefer_second_rest_weight = normalize_int(settings.get("prefer_second_rest_day_weight"), 5, min_value=0)

    # Same-day OFF/requested shift/fixed events are always blocked regardless of UI setting.
    forbid_on_requested_off = True
    forbid_before_requested_off = normalize_bool(settings.get("forbid_night_before_requested_off"), True)
    forbid_before_fixed_event = normalize_bool(settings.get("forbid_night_before_fixed_event"), True)

    objective_weights = settings.get("objective_weights", {}) or {}
    weight_run1 = normalize_int(objective_weights.get("run1"), 1000, min_value=0)
    weight_dev2 = normalize_int(objective_weights.get("dev2"), 20, min_value=0)
    weight_dev3 = normalize_int(objective_weights.get("dev3"), 20, min_value=0)
    weight_fair = normalize_int(objective_weights.get("fair"), 8, min_value=0)
    weight_night_keep_run2_pref = normalize_int(objective_weights.get("night_keep_run2_pref"), 5000, min_value=0)
    weight_exact6_pattern = normalize_int(objective_weights.get("exact6_pattern"), 800, min_value=0)
    use_most_constrained_first = normalize_bool(settings.get("use_most_constrained_first"), True)
    use_shuffled_heuristic = normalize_bool(settings.get("use_shuffled_heuristic"), True)
    solver_random_seed = normalize_int(settings.get("solver_random_seed"), 0, min_value=0)
    conflict_day_priority_rank = parse_priority_day_keys(settings.get("conflict_day_priority"), date_keys)
    conflict_team_priority_rank = parse_priority_team_codes(settings.get("conflict_team_priority"))
    stage_remaining_team_rank = parse_priority_team_codes(settings.get("stage_remaining_team_codes"))
    stage_remaining_team_codes: List[str] = []
    if stage_team_code in TEAM_CORE_CODES:
        if stage_remaining_team_rank:
            stage_remaining_team_codes = [
                code for code in stage_remaining_team_rank.keys() if code != stage_team_code
            ]
        else:
            stage_idx_default = TEAM_CORE_CODES.index(stage_team_code)
            stage_remaining_team_codes = list(TEAM_CORE_CODES[stage_idx_default + 1 :])
    stage_remaining_team_min_per_day = normalize_int(
        settings.get("stage_remaining_team_min_per_day"), 1, min_value=0
    )
    pipeline_profile = resolve_pipeline_profile(settings, is_stage_mode=bool(stage_team_code))
    run3_gate_probability = normalize_float(
        settings.get("run3_gate_probability"), pipeline_profile["gate_p"], min_value=0.0, max_value=1.0
    )
    repair_iters = normalize_int(settings.get("repair_iters"), int(pipeline_profile["repair_iters"]), min_value=0)
    penalty_3 = normalize_int(settings.get("penalty_3"), int(pipeline_profile["penalty_3"]), min_value=0)
    penalty_4 = normalize_int(settings.get("penalty_4"), int(pipeline_profile["penalty_4"]), min_value=0)
    debug_violation_logs = normalize_bool(settings.get("debug_violation_logs"), True)
    repair_accept_worse_prob = normalize_float(
        settings.get("repair_accept_worse_prob"), 0.05, min_value=0.0, max_value=1.0
    )
    enable_feasibility_precheck = normalize_bool(settings.get("enable_feasibility_precheck"), True)
    enable_team4_reserve_skeleton = normalize_bool(settings.get("enable_team4_reserve_skeleton"), True)

    run_target = settings.get("run_distribution_target", {}) or {}
    target_run1_pct = min(100, normalize_int(run_target.get("run1"), 0, min_value=0))
    target_run2_pct = min(100, normalize_int(run_target.get("run2"), 80, min_value=0))
    target_run3_pct = min(100, normalize_int(run_target.get("run3"), 20, min_value=0))
    target_run4_pct = min(100, normalize_int(run_target.get("run4"), 0, min_value=0))
    strict_even_odd_run_pattern = target_run2_pct >= 100 and target_run3_pct == 0
    # Run-distribution ratios are treated as SOFT targets (never hard-fixed by percentage values),
    # except run1 which is hard-forbidden by default.
    strict_even_odd_run_pattern_hard = False
    enforce_exact6_run2x3_hard = False
    enforce_run1_zero_hard = normalize_bool(settings.get("enforce_run1_zero_hard"), True)
    # Model hard-rule: 4+ consecutive nights are forbidden.
    enforce_run4_zero_hard = True
    if strict_even_odd_run_pattern:
        # Keep as very strong soft objective to reduce failures while preserving feasibility.
        weight_run1 = max(weight_run1, 12000)
        weight_dev2 = max(weight_dev2, 1800)
        weight_dev3 = max(weight_dev3, 1800)
    # Keep exact6 preference soft but very strong when run2=100 intent is enabled.
    weight_exact6_pattern_effective = max(weight_exact6_pattern, 12000) if strict_even_odd_run_pattern else 0
    night_keep_run2_max_pct = min(100, normalize_int(settings.get("night_keep_run2_max_pct"), 10, min_value=0))
    target_night_keep_run2_pct = min(
        night_keep_run2_max_pct,
        min(100, normalize_int(settings.get("night_keep_run2_target_pct"), 0, min_value=0)),
    )
    night_keep_min_rest_days = max(
        2, normalize_int(settings.get("night_keep_min_rest_days_after_run_end"), 2, min_value=1)
    )

    day_is_sunday_or_holiday: List[bool] = []
    day_total_upper_bounds: List[int] = []
    day_total_required_bounds: List[int] = []
    day_total_required_slack: List[int] = []
    for day_key in date_keys:
        is_sunday = date.fromisoformat(day_key).weekday() == 6
        is_holiday = day_key in holiday_dates
        is_special = is_sunday or is_holiday
        day_is_sunday_or_holiday.append(is_special)
        if enable_sunday_holiday_night_max and is_special:
            special_total = sunday_holiday_night_max
            day_total_upper_bounds.append(special_total)
            day_total_required_bounds.append(max(total_min, special_total))
        else:
            day_total_upper_bounds.append(total_max)
            day_total_required_bounds.append(total_min)

    requested_off: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]
    fixed_event: List[List[str]] = [[FIXED_EVENT_NONE for _ in range(day_count)] for _ in range(nurse_count)]
    same_day_block: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]
    fixed_block: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]
    requested_night: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]
    requested_day_evening_shift: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]

    requested_off_counts = [0 for _ in range(nurse_count)]
    requested_night_counts = [0 for _ in range(nurse_count)]
    fixed_event_counts = [0 for _ in range(nurse_count)]
    leave_h_days = [0 for _ in range(nurse_count)]
    leave_other_days = [0 for _ in range(nurse_count)]
    na_days = [0 for _ in range(nurse_count)]
    public_duty_days = [0 for _ in range(nurse_count)]
    education_days = [0 for _ in range(nurse_count)]
    half_days = [0 for _ in range(nurse_count)]

    for n_idx, nurse_id in enumerate(nurse_ids):
        for d_idx, day_key in enumerate(date_keys):
            req_off, fixed, request_code = get_day_request(requests, nurse_id, day_key)
            requested_off[n_idx][d_idx] = req_off
            fixed_event[n_idx][d_idx] = fixed
            has_request_code = 1 if request_code else 0
            is_night_request = request_code == "N"
            if (
                is_night_request
                and not req_off
                and fixed == FIXED_EVENT_NONE
                and bool(nurses[n_idx].get("can_night", True))
                and not is_day_only_nurse(nurse_id, nurse_groups[n_idx])
            ):
                requested_night[n_idx][d_idx] = 1
                requested_night_counts[n_idx] += 1
            if request_code in {"D", "E"}:
                requested_day_evening_shift[n_idx][d_idx] = 1
            if req_off or fixed != FIXED_EVENT_NONE or (has_request_code and not is_night_request):
                same_day_block[n_idx][d_idx] = 1
            if req_off:
                requested_off_counts[n_idx] += 1
            if request_code == "NA":
                na_days[n_idx] += 1
            if fixed != FIXED_EVENT_NONE:
                fixed_event_counts[n_idx] += 1
                fixed_block[n_idx][d_idx] = 1
                if fixed == "LEAVE_H":
                    leave_h_days[n_idx] += 1
                elif fixed in {"LEAVE_V", "LEAVE_MU"}:
                    leave_other_days[n_idx] += 1
                elif fixed == "PUBLIC_DUTY":
                    public_duty_days[n_idx] += 1
                elif fixed == "EDUCATION":
                    education_days[n_idx] += 1
                elif fixed == "HALF_DAY":
                    half_days[n_idx] += 1

    parsed_boundary = parse_boundary_codes(boundary_prev3, nurse_ids)
    parsed_prev_last_night_offsets = parse_prev_last_night_offsets(
        boundary_prev_last_night_raw, nurse_ids
    )

    def nurse_night_range(index: int) -> Tuple[int, int]:
        nurse = nurses[index]
        if locked_has_full_row[index]:
            return locked_night_counts[index], locked_night_counts[index]
        if index in soft_lock_nurse_indices:
            soft_base = locked_night_counts[index]
            # Keep prior-team workload close to pre-assigned values while allowing
            # a small adjustment window when stage search is stuck.
            lower = max(0, soft_base - stage_soft_lock_count_delta)
            upper = min(day_count, soft_base + stage_soft_lock_count_delta)
            if lower > upper:
                lower, upper = upper, lower
            return lower, upper
        if not bool(nurse.get("can_night", True)):
            return 0, 0
        if is_day_only_nurse(nurse_ids[index], nurse_groups[index]):
            return 0, 0
        if nurse_groups[index] == GROUP_NIGHT_KEEP:
            return night_keep_work_days, night_keep_work_days
        nurse_min_val = nurse.get("min_nights")
        nurse_max_val = nurse.get("max_nights")
        has_personal_range = nurse_min_val is not None or nurse_max_val is not None
        if has_personal_range:
            min_n = normalize_int(nurse_min_val, min_nights_default) if nurse_min_val is not None else min_nights_default
            max_n = normalize_int(nurse_max_val, max_nights_default) if nurse_max_val is not None else max_nights_default
            if min_n > max_n:
                min_n, max_n = max_n, min_n
            return min_n, max_n
        if enable_team1_night_work_days and nurse_teams[index] == "TEAM_1":
            return team1_night_work_days_min, team1_night_work_days_max
        min_n = normalize_int(nurse_min_val, min_nights_default) if nurse_min_val is not None else min_nights_default
        max_n = normalize_int(nurse_max_val, max_nights_default) if nurse_max_val is not None else max_nights_default
        if min_n > max_n:
            min_n, max_n = max_n, min_n
        return min_n, max_n

    effective_min_nights = [0 for _ in range(nurse_count)]
    effective_max_nights = [0 for _ in range(nurse_count)]
    for n_idx in range(nurse_count):
        n_min, n_max = nurse_night_range(n_idx)
        effective_min_nights[n_idx] = n_min
        effective_max_nights[n_idx] = n_max

    precept_relation_by_index = [normalize_precept_relation(nurse.get("preceptee_id")) for nurse in nurses]
    precept_relation_groups: Dict[str, List[int]] = {}
    precept_ghost_pairs: List[Tuple[int, int, str]] = []
    precept_ghost_unresolved_relations: List[str] = []
    if enable_precept_relation_sync:
        for n_idx, relation in enumerate(precept_relation_by_index):
            if not relation:
                continue
            if effective_max_nights[n_idx] <= 0:
                continue
            precept_relation_groups.setdefault(relation, []).append(n_idx)
        precept_relation_groups = {
            relation: indices for relation, indices in precept_relation_groups.items() if len(indices) >= 2
        }
        for relation, indices in precept_relation_groups.items():
            mentor_candidates = [idx for idx in indices if nurse_teams[idx] != TEAM_PRECEPTEE]
            ghost_candidates = [idx for idx in indices if nurse_teams[idx] == TEAM_PRECEPTEE]
            if not ghost_candidates:
                continue
            if not mentor_candidates:
                precept_ghost_unresolved_relations.append(relation)
                continue
            mentor_idx = sorted(mentor_candidates, key=lambda idx: nurse_ids[idx])[0]
            for ghost_idx in ghost_candidates:
                precept_ghost_pairs.append((mentor_idx, ghost_idx, relation))

    def can_work_night(index: int, d_idx: int) -> bool:
        soft_locked = soft_lock_cell[index][d_idx]
        if locked_night_values[index][d_idx] == 1 and not soft_locked:
            return True
        if requested_night[index][d_idx] == 1:
            return True
        if locked_night_values[index][d_idx] == 0 and not soft_locked:
            return False
        nurse = nurses[index]
        if is_day_only_nurse(nurse_ids[index], nurse_groups[index]):
            return False
        if not bool(nurse.get("can_night", True)) and index not in soft_lock_nurse_indices:
            return False
        if same_day_block[index][d_idx]:
            return False
        if forbid_before_requested_off and d_idx + 1 < day_count and requested_off[index][d_idx + 1]:
            return False
        if forbid_before_fixed_event and d_idx + 1 < day_count and fixed_block[index][d_idx + 1]:
            return False
        return True

    day_capacity: Dict[str, Dict[str, int]] = {}
    day_capacity_issues: List[str] = []
    for d_idx, day_key in enumerate(date_keys):
        chart_avail = sum(1 for n_idx in counted_charting_indices if can_work_night(n_idx, d_idx))
        acting_avail = sum(1 for n_idx in counted_acting_indices if can_work_night(n_idx, d_idx))
        night_keep_avail = sum(1 for n_idx in counted_night_keep_indices if can_work_night(n_idx, d_idx))
        total_avail = chart_avail + acting_avail + night_keep_avail
        locked_night_count = sum(
            1 for n_idx in counted_night_indices if locked_night_values[n_idx][d_idx] == 1
        )
        unlocked_night_capacity = sum(
            1
            for n_idx in counted_night_indices
            if locked_night_values[n_idx][d_idx] == -1 and can_work_night(n_idx, d_idx)
        )
        day_total_max = day_total_upper_bounds[d_idx]
        day_total_required = day_total_required_bounds[d_idx]
        day_total_required_slack.append(max(0, total_avail - day_total_required))
        team_availability = {
            team_code: sum(1 for n_idx in core_team_indices[team_code] if can_work_night(n_idx, d_idx))
            for team_code in TEAM_CORE_CODES
        }
        day_capacity[day_key] = {
            "charting_available": chart_avail,
            "acting_available": acting_avail,
            "night_keep_available": night_keep_avail,
            "total_available": total_avail,
            "charting_range_enabled": 1 if enable_charting_night_range else 0,
            "acting_range_enabled": 1 if enable_acting_night_range else 0,
            "charting_min_required": charting_min if enable_charting_night_range else 0,
            "acting_min_required": acting_min if enable_acting_night_range else 0,
            "total_min_required": day_total_required,
            "total_max_allowed": day_total_max,
            "locked_night_count": locked_night_count,
            "unlocked_night_capacity": unlocked_night_capacity,
            "is_sunday_or_holiday": 1 if day_is_sunday_or_holiday[d_idx] else 0,
            "team_1_available": team_availability["TEAM_1"],
            "team_2_available": team_availability["TEAM_2"],
            "team_3_available": team_availability["TEAM_3"],
            "team_4_available": team_availability["TEAM_4"],
        }
        if enable_charting_night_range and chart_avail < charting_min:
            day_capacity_issues.append(
                f"{day_key}: 차팅 가능 인원 {chart_avail}명이 최소 필요 {charting_min}명보다 적습니다."
            )
        if enable_acting_night_range and acting_avail < acting_min:
            day_capacity_issues.append(
                f"{day_key}: 액팅 가능 인원 {acting_avail}명이 최소 필요 {acting_min}명보다 적습니다."
            )
        if total_avail < day_total_required:
            day_capacity_issues.append(
                f"{day_key}: 총 가능 인원 {total_avail}명이 최소 필요 {day_total_required}명보다 적습니다."
            )

        if day_total_max < day_total_required:
            day_capacity_issues.append(
                f"{day_key}: total max {day_total_max}가 최소 필요 {day_total_required}보다 작습니다."
            )
        if enable_team_nursing:
            if day_total_max < len(TEAM_CORE_CODES):
                day_capacity_issues.append(
                    f"{day_key}: total max {day_total_max}가 팀 커버 최소 {len(TEAM_CORE_CODES)}보다 작습니다."
                )
            for team_code in TEAM_CORE_CODES:
                if team_availability[team_code] < 1:
                    day_capacity_issues.append(
                        f"{day_key}: {team_code}에 필수 팀 커버 가능한 인원이 없습니다."
                    )
        if stage_team_code and stage_require_daily_coverage and team_availability.get(stage_team_code, 0) < 1:
            day_capacity_issues.append(
                f"{day_key}: 단계 생성 대상 {stage_team_code}에 가능한 인원이 없습니다."
            )
        stage_hard_target = stage_daily_hard_target_by_idx.get(d_idx)
        if stage_hard_target is not None:
            if locked_night_count > stage_hard_target:
                day_capacity_issues.append(
                    f"{day_key}: 고정 나이트 {locked_night_count}명이 단계 하드 타깃 {stage_hard_target}명을 초과합니다."
                )
            if locked_night_count + unlocked_night_capacity < stage_hard_target:
                day_capacity_issues.append(
                    f"{day_key}: 최대 가능 총원 {locked_night_count + unlocked_night_capacity}명이 "
                    f"단계 하드 타깃 {stage_hard_target}명보다 작습니다."
                )
        stage_hard_min = stage_daily_hard_min_by_idx.get(d_idx)
        if stage_hard_min is not None and locked_night_count + unlocked_night_capacity < stage_hard_min:
            day_capacity_issues.append(
                f"{day_key}: 최대 가능 총원 {locked_night_count + unlocked_night_capacity}명이 "
                f"단계 하드 하한 {stage_hard_min}명보다 작습니다."
            )
        stage_hard_max = stage_daily_hard_max_by_idx.get(d_idx)
        if stage_hard_max is not None and locked_night_count > stage_hard_max:
            day_capacity_issues.append(
                f"{day_key}: 고정 나이트 {locked_night_count}명이 단계 하드 상한 {stage_hard_max}명을 초과합니다."
            )

    stage_team_max_share_by_idx: Dict[int, int] = {}
    stage_team_share_guard_meta: Dict[str, Dict[str, int]] = {}
    stage_share_guard_issues: List[str] = []
    if stage_team_code and stage_require_daily_coverage and stage_remaining_team_codes:
        remaining_team_count = len(stage_remaining_team_codes)
        reserved_slots_per_day = remaining_team_count * stage_remaining_team_min_per_day
        stage_indices = core_team_indices.get(stage_team_code, [])
        for d_idx, day_key in enumerate(date_keys):
            day_required = day_total_required_bounds[d_idx]
            if d_idx in stage_daily_target_by_idx:
                day_required = max(day_required, stage_daily_target_by_idx[d_idx])
            if d_idx in stage_daily_hard_min_by_idx:
                day_required = max(day_required, stage_daily_hard_min_by_idx[d_idx])
            if d_idx in stage_daily_hard_target_by_idx:
                day_required = stage_daily_hard_target_by_idx[d_idx]

            fixed_other_locked = sum(
                1
                for n_idx in counted_night_indices
                if nurse_teams[n_idx] != stage_team_code
                and locked_night_values[n_idx][d_idx] == 1
                and not soft_lock_cell[n_idx][d_idx]
            )
            max_share_raw = day_required - reserved_slots_per_day - fixed_other_locked
            max_share = max(0, min(counted_night_count, max_share_raw))
            stage_team_max_share_by_idx[d_idx] = max_share
            stage_team_share_guard_meta[day_key] = {
                "required_total": day_required,
                "remaining_team_count": remaining_team_count,
                "reserved_slots": reserved_slots_per_day,
                "fixed_other_locked": fixed_other_locked,
                "max_stage_share": max_share,
            }
            day_capacity[day_key]["stage_required_total_for_share"] = day_required
            day_capacity[day_key]["stage_remaining_reserved_slots"] = reserved_slots_per_day
            day_capacity[day_key]["stage_max_share"] = max_share
            if stage_indices and max_share < 1:
                stage_share_guard_issues.append(
                    f"{day_key}: 남은팀 보호슬롯({reserved_slots_per_day}) 확보를 위해 "
                    f"{stage_team_code} 배치를 금지해야 하여(최대 0명) 단계 커버(최소 1명)와 충돌합니다."
                )

    nurse_feasibility_issues: List[str] = []
    max_possible_nights: List[int] = []
    for n_idx in range(nurse_count):
        max_possible = sum(1 for d_idx in range(day_count) if can_work_night(n_idx, d_idx))
        max_possible_nights.append(max_possible)
        if (
            nurse_groups[n_idx] == GROUP_NIGHT_KEEP
            and locked_has_full_row[n_idx]
            and locked_night_counts[n_idx] != night_keep_work_days
        ):
            nurse_feasibility_issues.append(
                f"{nurse_ids[n_idx]}: 고정 NIGHT_KEEP 나이트 수({locked_night_counts[n_idx]})가 "
                f"설정 night_keep_work_days_per_nurse({night_keep_work_days})와 다릅니다."
            )
        if effective_min_nights[n_idx] > 0 and max_possible < effective_min_nights[n_idx]:
            nurse_feasibility_issues.append(
                f"{nurse_ids[n_idx]}: 최대 가능 나이트 {max_possible}회 < 최소 필요 {effective_min_nights[n_idx]}회."
            )

    global_min_required = sum(effective_min_nights[n_idx] for n_idx in counted_night_indices)
    global_max_possible = sum(
        max_possible_nights[n_idx]
        for n_idx in counted_night_indices
        if effective_max_nights[n_idx] > 0
    )

    min_total_by_day = sum(day_total_required_bounds)
    max_total_by_day = sum(day_total_upper_bounds)
    max_total_by_nurse = sum(effective_max_nights[n_idx] for n_idx in counted_night_indices)

    if global_min_required > max_total_by_day:
        nurse_feasibility_issues.append(
            f"전체 최소 나이트 필요 합계({global_min_required})가 일자별 최대 허용 합계({max_total_by_day})를 초과합니다."
        )
    if min_total_by_day > max_total_by_nurse:
        nurse_feasibility_issues.append(
            f"일자별 최소 필요 합계({min_total_by_day})가 개인 max_nights 합계({max_total_by_nurse})를 초과합니다."
        )

    charting_max_total = sum(
        effective_max_nights[n_idx]
        for n_idx in counted_charting_indices
        if effective_max_nights[n_idx] > 0
    )
    acting_max_total = sum(
        effective_max_nights[n_idx]
        for n_idx in counted_acting_indices
        if effective_max_nights[n_idx] > 0
    )
    charting_required_min = day_count * charting_min if enable_charting_night_range else 0
    acting_required_min = day_count * acting_min if enable_acting_night_range else 0
    if enable_charting_night_range and charting_required_min > charting_max_total:
        nurse_feasibility_issues.append(
            f"차팅 최소 필요 합계({charting_required_min})가 차팅 max_nights 합계({charting_max_total})를 초과합니다."
        )
    if enable_acting_night_range and acting_required_min > acting_max_total:
        nurse_feasibility_issues.append(
            f"액팅 최소 필요 합계({acting_required_min})가 액팅 max_nights 합계({acting_max_total})를 초과합니다."
        )

    team_nursing_issues: List[str] = []
    if enable_team_nursing:
        if total_max < len(TEAM_CORE_CODES):
            team_nursing_issues.append(
                f"total_night_range 상한 {total_max}가 팀 커버 최소 {len(TEAM_CORE_CODES)}보다 작습니다."
            )
        for team_code in TEAM_CORE_CODES:
            if not core_team_indices[team_code]:
                team_nursing_issues.append(
                    f"{team_code}에 필수 팀 커버를 위한 등록 인원이 없습니다."
                )

    spacing_issues: List[str] = []
    if gap_days > 0:
        max_run_starts = math.ceil(day_count / gap_days)
        upper_bound_by_gap = min(day_count, max_run_starts * 3)
        for n_idx in range(nurse_count):
            if locked_has_full_row[n_idx]:
                continue
            if exempt_night_keep_from_run_gap and nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue
            if effective_min_nights[n_idx] <= 0:
                continue
            if effective_min_nights[n_idx] > upper_bound_by_gap:
                spacing_issues.append(
                    f"{nurse_ids[n_idx]}: min_nights {effective_min_nights[n_idx]}가 간격 제약 상한(약 {upper_bound_by_gap})을 초과합니다."
                )

    night_keep_rule_issues: List[str] = []

    diagnostics_suggestions: List[str] = []
    if day_capacity_issues:
        diagnostics_suggestions.append("일자별 나이트 인원 범위를 완화해 보세요.")
    if nurse_feasibility_issues:
        diagnostics_suggestions.append("개인별 min_nights를 낮추거나 차단 요청을 줄여 보세요.")
    if spacing_issues:
        diagnostics_suggestions.append("min_gap_days_between_night_runs 값을 낮춰 보세요.")
    if stage_share_guard_issues:
        diagnostics_suggestions.append(
            "앞선 팀 단계 배치가 남은 팀 최소 슬롯을 잠식하고 있습니다. 단계별 상한/목표를 낮추거나 팀 순서를 조정해 보세요."
        )
    if forbid_before_requested_off or forbid_before_fixed_event:
        diagnostics_suggestions.append("전날 나이트 금지 제약을 완화하면 해 탐색 가능성이 높아집니다.")
    if enable_sunday_holiday_night_max:
        diagnostics_suggestions.append("sunday_holiday_night_max 값이 일자별 최소/커버 제약과 충돌하는지 확인하세요.")
    if team_nursing_issues:
        diagnostics_suggestions.append("TEAM_1~TEAM_4 커버가 불가능하면 팀 배치를 조정하거나 팀 간호를 비활성화하세요.")
    team1_coverage_issue = any("TEAM_1" in issue for issue in (day_capacity_issues + team_nursing_issues))
    if enable_team_nursing and team1_coverage_issue and not enable_team1_night_work_days:
        diagnostics_suggestions.append("TEAM_1 커버 안정화를 위해 TEAM_1 나이트 근무일 범위(예: 5~6일)를 활성화하세요.")
    if strict_even_odd_run_pattern_hard and (
        day_capacity_issues or nurse_feasibility_issues or team_nursing_issues or spacing_issues
    ):
        diagnostics_suggestions.append(
            "run2=100 엄격 모드가 활성화되어 있습니다. 계속 실패하면 run2/run3 비율을 완화하세요."
        )
    if enable_precept_relation_sync and (day_capacity_issues or nurse_feasibility_issues or team_nursing_issues):
        diagnostics_suggestions.append(
            "프리셉트 고스트 동기화가 활성화되어 있습니다. 실패 시 비활성화하거나 멘토/고스트 매칭을 재조정하세요."
        )
    if enable_precept_relation_sync and precept_ghost_unresolved_relations:
        diagnostics_suggestions.append(
            "일부 PRECEPTEE 관계코드는 멘토(비 PRECEPTEE)가 없어 동기화할 수 없습니다."
        )
    diagnostics_suggestions = list(dict.fromkeys(diagnostics_suggestions))
    exact5_pattern_hard_target_count = 0

    diagnostics: Dict[str, Any] = {
        "per_day_capacity": day_capacity,
        "issues": (
            day_capacity_issues
            + stage_share_guard_issues
            + nurse_feasibility_issues
            + team_nursing_issues
            + spacing_issues
            + night_keep_rule_issues
        ),
        "global": {
            "nurse_count_total": nurse_count,
            "nurse_count_for_daily_totals": counted_night_count,
            "global_min_required_nights": global_min_required,
            "global_max_possible_nights": global_max_possible,
            "min_total_by_day": min_total_by_day,
            "max_total_by_day": max_total_by_day,
            "max_total_by_nurse": max_total_by_nurse,
            "night_keep_count": len(counted_night_keep_indices),
            "preceptee_excluded_from_daily_totals": sum(1 for flag in nurse_is_preceptee if flag),
            "night_keep_off_quota_per_nurse": night_keep_off_quota,
            "night_keep_work_days_per_nurse": night_keep_work_days,
            "night_keep_off_quota_mode": "auto_from_work_days",
            "night_keep_run_length_min": 3 if night_keep_run2_max_pct == 0 else 2,
            "night_keep_run_length_max": 3,
            "night_keep_run2_target_pct": target_night_keep_run2_pct,
            "night_keep_run2_max_pct": night_keep_run2_max_pct,
            "night_keep_run2_pref_weight": weight_night_keep_run2_pref,
            "exact6_pattern_pref_weight": weight_exact6_pattern,
            "strict_even_odd_run_pattern": strict_even_odd_run_pattern,
            "strict_even_odd_run_pattern_hard": strict_even_odd_run_pattern_hard,
            "enforce_exact6_run2x3_hard": enforce_exact6_run2x3_hard,
            "exact5_pattern_hard_targeted_count": exact5_pattern_hard_target_count,
            "enforce_run1_zero_hard": enforce_run1_zero_hard,
            "enforce_run4_zero_hard": enforce_run4_zero_hard,
            "target_run4_pct": target_run4_pct,
            "night_keep_min_rest_days_after_run_end": night_keep_min_rest_days,
            "enable_team1_night_work_days": enable_team1_night_work_days,
            "team1_night_work_days_min": team1_night_work_days_min,
            "team1_night_work_days_max": team1_night_work_days_max,
            "enable_charting_night_range": enable_charting_night_range,
            "enable_acting_night_range": enable_acting_night_range,
            "enable_sunday_holiday_night_max": enable_sunday_holiday_night_max,
            "sunday_holiday_night_max": sunday_holiday_night_max,
            "enable_team_nursing": enable_team_nursing,
            "enable_precept_relation_sync": enable_precept_relation_sync,
            "precept_relation_group_count": len(precept_relation_groups),
            "precept_ghost_pair_count": len(precept_ghost_pairs),
            "precept_ghost_unresolved_relations": precept_ghost_unresolved_relations,
            "stage_team_code": stage_team_code,
            "stage_require_daily_coverage": stage_require_daily_coverage,
            "stage_daily_target_days": len(stage_daily_target_by_idx),
            "stage_daily_hard_target_days": len(stage_daily_hard_target_by_idx),
            "stage_daily_hard_min_days": len(stage_daily_hard_min_by_idx),
            "stage_daily_hard_max_days": len(stage_daily_hard_max_by_idx),
            "stage_daily_target_weight": stage_daily_target_weight,
            "exempt_night_keep_from_run_gap": exempt_night_keep_from_run_gap,
            "use_most_constrained_first": use_most_constrained_first,
            "use_shuffled_heuristic": use_shuffled_heuristic,
            "pipeline_preset": str(settings.get("pipeline_preset", DEFAULT_PIPELINE_PRESET)).strip().upper(),
            "pipeline_tries": int(pipeline_profile["tries"]),
            "run3_gate_probability": run3_gate_probability,
            "repair_iters": repair_iters,
            "penalty_3": penalty_3,
            "penalty_4": penalty_4,
            "debug_violation_logs": debug_violation_logs,
            "enable_feasibility_precheck": enable_feasibility_precheck,
            "enable_team4_reserve_skeleton": enable_team4_reserve_skeleton,
            "stage_soft_lock_enabled": stage_soft_lock_enabled,
            "stage_soft_lock_penalty": stage_soft_lock_penalty,
            "stage_soft_lock_max_changes": stage_soft_lock_max_changes,
            "stage_soft_lock_count_delta": stage_soft_lock_count_delta,
            "stage_soft_lock_team_codes": sorted(stage_soft_lock_team_codes),
            "stage_soft_lock_nurse_count": len(soft_lock_nurse_indices),
            "conflict_day_priority_count": len(conflict_day_priority_rank),
            "conflict_team_priority_count": len(conflict_team_priority_rank),
            "conflict_day_priority": list(conflict_day_priority_rank.keys()),
            "conflict_team_priority": list(conflict_team_priority_rank.keys()),
            "stage_remaining_team_codes": list(stage_remaining_team_codes),
            "stage_remaining_team_min_per_day": stage_remaining_team_min_per_day,
            "stage_share_guard_days": len(stage_team_max_share_by_idx),
            "holiday_dates_count": len(holiday_dates),
            "boundary_prev_last_night_count": len(parsed_prev_last_night_offsets),
            "boundary_prev_last_night_rule": {
                "-1": "month day1/day2 forced OFF",
                "-2": "month day1 forced OFF",
                "-3~-5": "run gap only",
            },
        },
        "stage_team_share_guard": stage_team_share_guard_meta,
        "suggestions": diagnostics_suggestions,
    }
    diagnostics["conflict_signatures"] = build_team_conflict_signatures(
        stage_team_code,
        day_capacity,
        [str(item) for item in diagnostics.get("issues", []) if isinstance(item, str)],
    )

    precheck_fast_fail_reasons: List[str] = []
    if enable_feasibility_precheck:
        if stage_share_guard_issues:
            precheck_fast_fail_reasons.extend(stage_share_guard_issues[:50])
        if stage_team_code == "TEAM_4" and stage_require_daily_coverage:
            for day_key in date_keys:
                team4_available = normalize_int(day_capacity.get(day_key, {}).get("team_4_available"), 0, min_value=0)
                if team4_available <= 0:
                    precheck_fast_fail_reasons.append(
                        f"{day_key}: TEAM_4 후보가 0명으로 최소 1명 하드 제약을 만족할 수 없습니다."
                    )
        for n_idx, nurse_id in enumerate(nurse_ids):
            possible_total = max_possible_nights[n_idx]
            if possible_total < effective_min_nights[n_idx]:
                precheck_fast_fail_reasons.append(
                    f"{nurse_id}: assigned+possible({possible_total}) < min_nights({effective_min_nights[n_idx]})."
                )
        for n_idx, nurse_id in enumerate(nurse_ids):
            if nurse_groups[n_idx] != GROUP_NIGHT_KEEP:
                continue
            if locked_has_full_row[n_idx]:
                continue
            min_run_len = 3 if night_keep_run2_max_pct == 0 else 2
            has_feasible_start = False
            for start_idx in range(0, max(0, day_count - min_run_len + 1)):
                feasible_run = True
                for off in range(min_run_len):
                    d_idx = start_idx + off
                    if not can_work_night(n_idx, d_idx):
                        feasible_run = False
                        break
                if not feasible_run:
                    continue
                end_idx = start_idx + min_run_len - 1
                for rest_offset in range(1, night_keep_min_rest_days + 1):
                    rest_day = end_idx + rest_offset
                    if rest_day >= day_count:
                        continue
                    if locked_night_values[n_idx][rest_day] == 1 or requested_night[n_idx][rest_day] == 1:
                        feasible_run = False
                        break
                if feasible_run:
                    has_feasible_start = True
                    break
            if not has_feasible_start:
                precheck_fast_fail_reasons.append(
                    f"{nurse_id}: NIGHT_KEEP 시작 후 휴식 슬롯을 확보할 수 없어 시작 가능한 런이 없습니다."
                )

    if precheck_fast_fail_reasons:
        merged = list(
            dict.fromkeys(
                [str(item) for item in diagnostics.get("issues", []) if isinstance(item, str)] + precheck_fast_fail_reasons
            )
        )
        diagnostics["issues"] = merged
        diagnostics["solver_status_name"] = "FEASIBILITY_PRECHECK_FAIL"
        diagnostics["feasibility_precheck"] = {
            "enabled": enable_feasibility_precheck,
            "failed": True,
            "reasons": precheck_fast_fail_reasons[:50],
        }
        diagnostics["conflict_signatures"] = build_team_conflict_signatures(stage_team_code, day_capacity, merged)
        precheck_violations = [
            {
                "severity": "ERROR",
                "nurseId": "",
                "date": "",
                "rule": "FEASIBILITY_PRECHECK",
                "message": reason,
            }
            for reason in precheck_fast_fail_reasons[:30]
        ]
        return {
            "status": "INFEASIBLE",
            "assignments": {},
            "derived_rest": {},
            "totals": {"perDay": {}, "perNurse": {}},
            "violations": precheck_violations,
            "diagnostics": diagnostics,
        }

    model = cp_model.CpModel()
    extended_days = day_count + 3

    x_ext: List[List[cp_model.IntVar]] = []
    x_month: List[List[cp_model.IntVar]] = []
    for n_idx, nurse_id in enumerate(nurse_ids):
        prefix = parsed_boundary[nurse_id]
        ext_row: List[cp_model.IntVar] = [
            model.NewConstant(prefix[0]),
            model.NewConstant(prefix[1]),
            model.NewConstant(prefix[2]),
        ]
        month_row: List[cp_model.IntVar] = []
        for d_idx in range(day_count):
            var = model.NewBoolVar(f"xN_{n_idx}_{d_idx}")
            ext_row.append(var)
            month_row.append(var)
        x_ext.append(ext_row)
        x_month.append(month_row)

    # Boundary rest from previous month last-night day:
    # -1 => first 2 days must be OFF, -2 => first 1 day must be OFF.
    for n_idx, nurse_id in enumerate(nurse_ids):
        offset = parsed_prev_last_night_offsets.get(nurse_id)
        if offset == -1:
            if day_count > 0:
                model.Add(x_month[n_idx][0] == 0)
            if day_count > 1:
                model.Add(x_month[n_idx][1] == 0)
        elif offset == -2:
            if day_count > 0:
                model.Add(x_month[n_idx][0] == 0)

    # Boundary-domain reduction:
    # If previous-month last night is known (-1~-5), remove early days that can
    # never be run starts under current gap rule. This prunes impossible branches.
    if gap_days > 0:
        for n_idx, nurse_id in enumerate(nurse_ids):
            offset = parsed_prev_last_night_offsets.get(nurse_id)
            if offset is None:
                continue
            earliest_start_idx = max(0, offset + gap_days + 1)
            for d_idx in range(min(day_count, earliest_start_idx)):
                model.Add(x_month[n_idx][d_idx] == 0)

    # Most-constrained-first + shuffled heuristic:
    # Build a decision order that prioritizes difficult days/nurses.
    if use_most_constrained_first and day_count > 0 and nurse_count > 0:
        def tie_noise(a_idx: int, b_idx: int) -> int:
            if not use_shuffled_heuristic:
                return 0
            seed = solver_random_seed if solver_random_seed > 0 else 1
            mixed = ((a_idx + 1) * 73856093) ^ ((b_idx + 1) * 19349663) ^ (seed * 83492791)
            return mixed & 1023

        if (
            enable_team4_reserve_skeleton
            and stage_team_code == "TEAM_4"
            and stage_require_daily_coverage
            and "TEAM_4" in core_team_indices
        ):
            team4_indices = core_team_indices["TEAM_4"]
            reserve_day_order = list(range(day_count))
            reserve_day_order.sort(
                key=lambda d_idx: (
                    int(day_capacity.get(date_keys[d_idx], {}).get("team_4_available", 0)),
                    int(day_capacity.get(date_keys[d_idx], {}).get("total_available", 0)),
                    tie_noise(-2, d_idx),
                )
            )
            reserve_vars: List[cp_model.IntVar] = []
            for d_idx in reserve_day_order:
                for n_idx in team4_indices:
                    if can_work_night(n_idx, d_idx):
                        reserve_vars.append(x_month[n_idx][d_idx])
            if reserve_vars:
                # TEAM_4 reserve skeleton: fill hardest TEAM_4 days first.
                model.AddDecisionStrategy(reserve_vars, cp_model.CHOOSE_FIRST, cp_model.SELECT_MAX_VALUE)
                diagnostics["team4_reserve_skeleton"] = {
                    "enabled": True,
                    "day_order": [date_keys[d_idx] for d_idx in reserve_day_order],
                }

        triple_risk_score = [0 for _ in range(nurse_count)]
        if day_count >= 3:
            for n_idx in range(nurse_count):
                if locked_has_full_row[n_idx]:
                    continue
                if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                    continue
                risk = 0
                for d_idx in range(2, day_count):
                    if not can_work_night(n_idx, d_idx):
                        continue
                    if not can_work_night(n_idx, d_idx - 1):
                        continue
                    if not can_work_night(n_idx, d_idx - 2):
                        continue
                    # Fail-fast preference:
                    # when alternatives are likely available (daily slack), de-prioritize
                    # candidates that can easily create 3rd consecutive nights.
                    if day_total_required_slack[d_idx] >= 1:
                        risk += 1
                triple_risk_score[n_idx] = risk

        day_order = list(range(day_count))
        day_order.sort(
            key=lambda d_idx: (
                (
                    len(date_keys) - conflict_day_priority_rank.get(date_keys[d_idx], len(date_keys))
                    if date_keys[d_idx] in conflict_day_priority_rank
                    else 0
                ),
                1 if day_is_sunday_or_holiday[d_idx] else 0,
                day_total_required_bounds[d_idx],
                max(
                    0,
                    day_total_required_bounds[d_idx]
                    - int(day_capacity.get(date_keys[d_idx], {}).get("total_available", 0)),
                ),
                tie_noise(-1, d_idx),
            ),
            reverse=True,
        )

        nurse_order = list(range(nurse_count))
        nurse_order.sort(
            key=lambda n_idx: (
                day_count - sum(1 for d_idx in range(day_count) if can_work_night(n_idx, d_idx)),
                (
                    len(TEAM_CORE_CODES) - conflict_team_priority_rank.get(nurse_teams[n_idx], len(TEAM_CORE_CODES))
                    if nurse_teams[n_idx] in conflict_team_priority_rank
                    else 0
                ),
                -max(0, effective_max_nights[n_idx] - effective_min_nights[n_idx]),
                effective_min_nights[n_idx],
                -triple_risk_score[n_idx],
                1 if nurse_groups[n_idx] == GROUP_NIGHT_KEEP else 0,
                1 if nurse_teams[n_idx] == "TEAM_1" else 0,
                tie_noise(n_idx, n_idx),
            ),
            reverse=True,
        )

        decision_vars: List[cp_model.IntVar] = []
        for d_idx in day_order:
            for n_idx in nurse_order:
                decision_vars.append(x_month[n_idx][d_idx])
        if decision_vars:
            model.AddDecisionStrategy(decision_vars, cp_model.CHOOSE_FIRST, cp_model.SELECT_MAX_VALUE)

    # A/B) request/fixed blocks + previous-day forbids.
    soft_lock_change_terms: List[cp_model.LinearExpr] = []
    for n_idx in range(nurse_count):
        for d_idx in range(day_count):
            if locked_night_values[n_idx][d_idx] != -1 and not soft_lock_cell[n_idx][d_idx]:
                model.Add(x_month[n_idx][d_idx] == locked_night_values[n_idx][d_idx])
            elif locked_night_values[n_idx][d_idx] != -1 and soft_lock_cell[n_idx][d_idx]:
                locked_value = locked_night_values[n_idx][d_idx]
                if locked_value == 1:
                    soft_lock_change_terms.append(1 - x_month[n_idx][d_idx])
                else:
                    soft_lock_change_terms.append(x_month[n_idx][d_idx])
            if requested_night[n_idx][d_idx]:
                model.Add(x_month[n_idx][d_idx] == 1)
            if same_day_block[n_idx][d_idx]:
                model.Add(x_month[n_idx][d_idx] == 0)
            if forbid_before_requested_off and requested_off[n_idx][d_idx]:
                model.Add(x_ext[n_idx][d_idx + 2] == 0)
            if forbid_before_fixed_event and fixed_block[n_idx][d_idx]:
                model.Add(x_ext[n_idx][d_idx + 2] == 0)

    if soft_lock_change_terms:
        soft_lock_change_total = model.NewIntVar(0, len(soft_lock_change_terms), "soft_lock_change_total")
        model.Add(soft_lock_change_total == sum(soft_lock_change_terms))
        model.Add(soft_lock_change_total <= stage_soft_lock_max_changes)
    else:
        soft_lock_change_total = model.NewConstant(0)

    run3_gate_windows = 0
    if not stage_team_code and run3_gate_probability > 0 and day_count >= 3:
        gate_seed = solver_random_seed if solver_random_seed > 0 else 1
        gate_rng = random.Random((gate_seed * 104729) + (nurse_count * 97) + (day_count * 389))
        precept_ghost_idx_set = {ghost_idx for _mentor_idx, ghost_idx, _rel in precept_ghost_pairs}
        for n_idx, nurse_id in enumerate(nurse_ids):
            if locked_has_full_row[n_idx]:
                continue
            if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue
            if not bool(nurses[n_idx].get("can_night", True)):
                continue
            if is_day_only_nurse(nurse_id, nurse_groups[n_idx]):
                continue
            if n_idx in precept_ghost_idx_set:
                continue
            for d_idx in range(day_count - 2):
                end_day = d_idx + 2
                if day_total_required_slack[end_day] < 1:
                    continue
                if not can_work_night(n_idx, d_idx):
                    continue
                if not can_work_night(n_idx, d_idx + 1):
                    continue
                if not can_work_night(n_idx, end_day):
                    continue
                # Don't gate windows that are already fully forced by lock/request.
                forced_triplet = (
                    locked_night_values[n_idx][d_idx] == 1
                    and locked_night_values[n_idx][d_idx + 1] == 1
                    and locked_night_values[n_idx][end_day] == 1
                ) or (
                    requested_night[n_idx][d_idx] == 1
                    and requested_night[n_idx][d_idx + 1] == 1
                    and requested_night[n_idx][end_day] == 1
                )
                if forced_triplet:
                    continue
                if gate_rng.random() < run3_gate_probability:
                    model.Add(x_month[n_idx][d_idx] + x_month[n_idx][d_idx + 1] + x_month[n_idx][end_day] <= 2)
                    run3_gate_windows += 1

    # A-1) Precept ghost sync:
    # PRECEPTEE nurses follow their mentor's monthly pattern within the same relation code.
    if enable_precept_relation_sync:
        for mentor_idx, ghost_idx, _relation in precept_ghost_pairs:
            for d_idx in range(day_count):
                model.Add(x_month[mentor_idx][d_idx] == x_month[ghost_idx][d_idx])

    # C) per-day staffing ranges.
    charting_day_total_vars: List[cp_model.IntVar] = []
    acting_day_total_vars: List[cp_model.IntVar] = []
    night_keep_day_total_vars: List[cp_model.IntVar] = []
    total_day_total_vars: List[cp_model.IntVar] = []

    for d_idx in range(day_count):
        charting_sum = model.NewIntVar(0, len(counted_charting_indices), f"charting_day_{d_idx}")
        acting_sum = model.NewIntVar(0, len(counted_acting_indices), f"acting_day_{d_idx}")
        night_keep_sum = model.NewIntVar(0, len(counted_night_keep_indices), f"night_keep_day_{d_idx}")
        total_sum = model.NewIntVar(0, counted_night_count, f"total_day_{d_idx}")

        model.Add(charting_sum == sum(x_month[n_idx][d_idx] for n_idx in counted_charting_indices))
        model.Add(acting_sum == sum(x_month[n_idx][d_idx] for n_idx in counted_acting_indices))
        model.Add(night_keep_sum == sum(x_month[n_idx][d_idx] for n_idx in counted_night_keep_indices))
        model.Add(total_sum == sum(x_month[n_idx][d_idx] for n_idx in counted_night_indices))

        if enable_charting_night_range:
            model.Add(charting_sum >= charting_min)
            model.Add(charting_sum <= charting_max)
        if enable_acting_night_range:
            model.Add(acting_sum >= acting_min)
            model.Add(acting_sum <= acting_max)
        model.Add(total_sum >= day_total_required_bounds[d_idx])
        model.Add(total_sum <= day_total_upper_bounds[d_idx])
        if d_idx in stage_daily_hard_target_by_idx:
            model.Add(total_sum == stage_daily_hard_target_by_idx[d_idx])
        if d_idx in stage_daily_hard_min_by_idx:
            model.Add(total_sum >= stage_daily_hard_min_by_idx[d_idx])
        if d_idx in stage_daily_hard_max_by_idx:
            model.Add(total_sum <= stage_daily_hard_max_by_idx[d_idx])
        if enable_sunday_holiday_night_max and day_is_sunday_or_holiday[d_idx]:
            model.Add(total_sum == day_total_upper_bounds[d_idx])
        model.Add(total_sum == charting_sum + acting_sum + night_keep_sum)
        if enable_team_nursing:
            for team_code in TEAM_CORE_CODES:
                team_indices = core_team_indices[team_code]
                if team_indices:
                    model.Add(sum(x_month[n_idx][d_idx] for n_idx in team_indices) >= 1)
                else:
                    model.Add(total_sum <= -1)
        if stage_team_code and stage_require_daily_coverage:
            stage_indices = core_team_indices[stage_team_code]
            if stage_indices:
                model.Add(sum(x_month[n_idx][d_idx] for n_idx in stage_indices) >= 1)
                if d_idx in stage_team_max_share_by_idx:
                    model.Add(sum(x_month[n_idx][d_idx] for n_idx in stage_indices) <= stage_team_max_share_by_idx[d_idx])
            else:
                model.Add(total_sum <= -1)

        charting_day_total_vars.append(charting_sum)
        acting_day_total_vars.append(acting_sum)
        night_keep_day_total_vars.append(night_keep_sum)
        total_day_total_vars.append(total_sum)

    stage_day_deviation_vars: List[cp_model.IntVar] = []
    if stage_daily_target_by_idx and stage_daily_target_weight > 0:
        for d_idx, target_total in stage_daily_target_by_idx.items():
            dev = model.NewIntVar(0, counted_night_count, f"stage_total_dev_{d_idx}")
            model.Add(dev >= total_day_total_vars[d_idx] - target_total)
            model.Add(dev >= target_total - total_day_total_vars[d_idx])
            stage_day_deviation_vars.append(dev)
    if stage_day_deviation_vars:
        stage_total_deviation = model.NewIntVar(
            0, counted_night_count * len(stage_day_deviation_vars), "stage_total_deviation"
        )
        model.Add(stage_total_deviation == sum(stage_day_deviation_vars))
    else:
        stage_total_deviation = model.NewConstant(0)

    # D) per-nurse ranges.
    night_count_vars: List[cp_model.IntVar] = []
    for n_idx in range(nurse_count):
        night_count = model.NewIntVar(0, day_count, f"night_count_{n_idx}")
        model.Add(night_count == sum(x_month[n_idx][d_idx] for d_idx in range(day_count)))
        model.Add(night_count >= effective_min_nights[n_idx])
        model.Add(night_count <= effective_max_nights[n_idx])
        night_count_vars.append(night_count)

    # E) max consecutive nights <= 3, including boundary prefix.
    for n_idx in range(nurse_count):
        if locked_has_full_row[n_idx]:
            continue
        for t_idx in range(extended_days - 3):
            model.Add(sum(x_ext[n_idx][t_idx + o] for o in range(4)) <= 3)

    # F) start/end definitions.
    start_vars: List[List[cp_model.IntVar]] = []
    end_vars: List[List[cp_model.IntVar]] = []
    for n_idx in range(nurse_count):
        start_row: List[cp_model.IntVar] = []
        end_row: List[cp_model.IntVar] = []
        for d_idx in range(day_count):
            cur = x_month[n_idx][d_idx]
            prev = x_ext[n_idx][d_idx + 2]
            next_var = x_month[n_idx][d_idx + 1] if d_idx + 1 < day_count else model.NewConstant(0)

            start_var = model.NewBoolVar(f"start_{n_idx}_{d_idx}")
            model.Add(start_var <= cur)
            model.Add(start_var <= 1 - prev)
            model.Add(start_var >= cur - prev)

            end_var = model.NewBoolVar(f"end_{n_idx}_{d_idx}")
            model.Add(end_var <= cur)
            model.Add(end_var <= 1 - next_var)
            model.Add(end_var >= cur - next_var)

            start_row.append(start_var)
            end_row.append(end_var)
        start_vars.append(start_row)
        end_vars.append(end_row)

    # F-1) NIGHT_KEEP runs must be 2~3 consecutive nights (never 1-night run).
    for n_idx in range(nurse_count):
        if locked_has_full_row[n_idx]:
            continue
        if nurse_groups[n_idx] != GROUP_NIGHT_KEEP:
            continue
        for d_idx in range(day_count):
            if d_idx + 1 < day_count:
                model.Add(start_vars[n_idx][d_idx] <= x_month[n_idx][d_idx + 1])
            else:
                model.Add(start_vars[n_idx][d_idx] == 0)

    # Boundary run-end markers from prev3.
    boundary_end_vars: List[List[Tuple[int, cp_model.IntVar]]] = []
    for n_idx, nurse_id in enumerate(nurse_ids):
        prefix = parsed_boundary[nurse_id]
        end_rows: List[Tuple[int, cp_model.IntVar]] = []
        if prefix[0] == 1 and prefix[1] == 0:
            end_rows.append((-3, model.NewConstant(1)))
        if prefix[1] == 1 and prefix[2] == 0:
            end_rows.append((-2, model.NewConstant(1)))
        if prefix[2] == 1:
            end_prev1 = model.NewBoolVar(f"boundary_end_{n_idx}_m1")
            if day_count > 0:
                model.Add(end_prev1 + x_month[n_idx][0] == 1)
            else:
                model.Add(end_prev1 == 1)
            end_rows.append((-1, end_prev1))
        extra_offset = parsed_prev_last_night_offsets.get(nurse_id)
        if extra_offset is not None and all(end_idx != extra_offset for end_idx, _ in end_rows):
            end_rows.append((extra_offset, model.NewConstant(1)))
        boundary_end_vars.append(end_rows)

    # G) minimum gap days between runs (run end -> next run start).
    # If gap_days = 3, next run must start at least 4 days after previous run end
    # (i.e., at least 3 full off-days between runs).
    if gap_days > 0:
        for n_idx in range(nurse_count):
            if locked_has_full_row[n_idx]:
                continue
            if exempt_night_keep_from_run_gap and nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue
            for end_idx in range(day_count):
                latest_forbidden_start = min(day_count - 1, end_idx + gap_days)
                for next_start in range(end_idx + 1, latest_forbidden_start + 1):
                    model.Add(end_vars[n_idx][end_idx] + start_vars[n_idx][next_start] <= 1)
            for boundary_end_idx, boundary_end_var in boundary_end_vars[n_idx]:
                latest_forbidden_start = min(day_count - 1, boundary_end_idx + gap_days)
                for next_start in range(0, latest_forbidden_start + 1):
                    model.Add(boundary_end_var + start_vars[n_idx][next_start] <= 1)

    # H) minimum rest after run end.
    for n_idx in range(nurse_count):
        if locked_has_full_row[n_idx]:
            continue
        rest_days_for_nurse = (
            night_keep_min_rest_days if nurse_groups[n_idx] == GROUP_NIGHT_KEEP else rest_min_days
        )
        for d_idx in range(day_count):
            for rest_offset in range(1, rest_days_for_nurse + 1):
                if d_idx + rest_offset < day_count:
                    model.Add(x_month[n_idx][d_idx + rest_offset] + end_vars[n_idx][d_idx] <= 1)
        for boundary_end_idx, boundary_end_var in boundary_end_vars[n_idx]:
            for rest_offset in range(1, rest_days_for_nurse + 1):
                rest_day = boundary_end_idx + rest_offset
                if 0 <= rest_day < day_count:
                    model.Add(x_month[n_idx][rest_day] + boundary_end_var <= 1)

    # H-1) D/E request days must not overlap with derived night-rest days.
    # OFF/H requests are allowed to overlap with OF.
    for n_idx in range(nurse_count):
        if locked_has_full_row[n_idx]:
            continue
        rest_days_for_nurse = (
            night_keep_min_rest_days if nurse_groups[n_idx] == GROUP_NIGHT_KEEP else rest_min_days
        )
        for d_idx in range(day_count):
            has_de_overlap = False
            for rest_offset in range(1, rest_days_for_nurse + 1):
                rest_day = d_idx + rest_offset
                if rest_day < day_count and requested_day_evening_shift[n_idx][rest_day] == 1:
                    has_de_overlap = True
                    break
            if has_de_overlap:
                model.Add(end_vars[n_idx][d_idx] == 0)

    # Run length classification.
    run1_vars: List[cp_model.IntVar] = []
    run2_vars: List[cp_model.IntVar] = []
    run3_vars: List[cp_model.IntVar] = []
    run1_by_nurse: List[List[cp_model.IntVar]] = []
    run2_by_nurse: List[List[cp_model.IntVar]] = []
    run3_by_nurse: List[List[cp_model.IntVar]] = []
    second_rest_violation_vars: List[cp_model.IntVar] = []

    for n_idx in range(nurse_count):
        run1_row: List[cp_model.IntVar] = []
        run2_row: List[cp_model.IntVar] = []
        run3_row: List[cp_model.IntVar] = []
        for d_idx in range(day_count):
            start = start_vars[n_idx][d_idx]

            run1 = model.NewBoolVar(f"run1_{n_idx}_{d_idx}")
            if d_idx + 1 >= day_count:
                model.Add(run1 == start)
            else:
                nxt = x_month[n_idx][d_idx + 1]
                model.Add(run1 <= start)
                model.Add(run1 <= 1 - nxt)
                model.Add(run1 >= start - nxt)
            run1_vars.append(run1)
            run1_row.append(run1)

            run2 = model.NewBoolVar(f"run2_{n_idx}_{d_idx}")
            if d_idx + 1 >= day_count:
                model.Add(run2 == 0)
            elif d_idx + 2 >= day_count:
                nxt1 = x_month[n_idx][d_idx + 1]
                model.Add(run2 <= start)
                model.Add(run2 <= nxt1)
                model.Add(run2 >= start + nxt1 - 1)
            else:
                nxt1 = x_month[n_idx][d_idx + 1]
                nxt2 = x_month[n_idx][d_idx + 2]
                model.Add(run2 <= start)
                model.Add(run2 <= nxt1)
                model.Add(run2 <= 1 - nxt2)
                model.Add(run2 >= start + nxt1 + (1 - nxt2) - 2)
            run2_vars.append(run2)
            run2_row.append(run2)

            run3 = model.NewBoolVar(f"run3_{n_idx}_{d_idx}")
            if d_idx + 2 >= day_count:
                model.Add(run3 == 0)
            else:
                nxt1 = x_month[n_idx][d_idx + 1]
                nxt2 = x_month[n_idx][d_idx + 2]
                model.Add(run3 <= start)
                model.Add(run3 <= nxt1)
                model.Add(run3 <= nxt2)
                model.Add(run3 >= start + nxt1 + nxt2 - 2)
            run3_vars.append(run3)
            run3_row.append(run3)

            if prefer_second_rest and d_idx + 2 < day_count:
                second_rest_break = model.NewBoolVar(f"second_rest_break_{n_idx}_{d_idx}")
                model.Add(second_rest_break <= end_vars[n_idx][d_idx])
                model.Add(second_rest_break <= x_month[n_idx][d_idx + 2])
                model.Add(second_rest_break >= end_vars[n_idx][d_idx] + x_month[n_idx][d_idx + 2] - 1)
                second_rest_violation_vars.append(second_rest_break)

        run1_by_nurse.append(run1_row)
        run2_by_nurse.append(run2_row)
        run3_by_nurse.append(run3_row)

    max_runs = nurse_count * day_count
    run1_total = model.NewIntVar(0, max_runs, "run1_total")
    run2_total = model.NewIntVar(0, max_runs, "run2_total")
    run3_total = model.NewIntVar(0, max_runs, "run3_total")
    total_runs = model.NewIntVar(0, max_runs, "total_runs")

    model.Add(run1_total == sum(run1_vars))
    model.Add(run2_total == sum(run2_vars))
    model.Add(run3_total == sum(run3_vars))
    model.Add(total_runs == run1_total + run2_total + run3_total)

    # I-0) For nurses fixed to exactly 5 nights, enforce 3-run x1 + 2-run x1.
    exact5_pattern_hard_target_count = 0
    for n_idx, nurse_id in enumerate(nurse_ids):
        if locked_has_full_row[n_idx]:
            continue
        if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
            continue
        if not bool(nurses[n_idx].get("can_night", True)):
            continue
        if is_day_only_nurse(nurse_id, nurse_groups[n_idx]):
            continue
        if effective_min_nights[n_idx] != 5 or effective_max_nights[n_idx] != 5:
            continue

        run2_sum_5 = model.NewIntVar(0, day_count, f"exact5_run2_sum_{n_idx}")
        run3_sum_5 = model.NewIntVar(0, day_count, f"exact5_run3_sum_{n_idx}")
        model.Add(run2_sum_5 == sum(run2_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
        model.Add(run3_sum_5 == sum(run3_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
        model.Add(run2_sum_5 == 1)
        model.Add(run3_sum_5 == 1)
        exact5_pattern_hard_target_count += 1
    if isinstance(diagnostics.get("global"), dict):
        diagnostics["global"]["exact5_pattern_hard_targeted_count"] = exact5_pattern_hard_target_count

    strict_pattern_nurse_count = 0
    if strict_even_odd_run_pattern_hard:
        for n_idx, nurse_id in enumerate(nurse_ids):
            if locked_has_full_row[n_idx]:
                continue
            if not bool(nurses[n_idx].get("can_night", True)):
                continue
            if is_day_only_nurse(nurse_id, nurse_groups[n_idx]):
                continue
            if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue

            run1_sum = model.NewIntVar(0, day_count, f"strict_run1_sum_{n_idx}")
            run2_sum = model.NewIntVar(0, day_count, f"strict_run2_sum_{n_idx}")
            run3_sum = model.NewIntVar(0, day_count, f"strict_run3_sum_{n_idx}")
            model.Add(run1_sum == sum(run1_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
            model.Add(run2_sum == sum(run2_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
            model.Add(run3_sum == sum(run3_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))

            # Strict mode: no 1-run. Even N => only 2-runs. Odd N => exactly one 3-run + remaining 2-runs.
            model.Add(run1_sum == 0)
            model.Add(run3_sum <= 1)
            odd_night = model.NewIntVar(0, 1, f"strict_odd_night_{n_idx}")
            model.AddModuloEquality(odd_night, night_count_vars[n_idx], 2)
            model.Add(run3_sum == odd_night)
            model.Add(night_count_vars[n_idx] == 2 * run2_sum + 3 * run3_sum)
            strict_pattern_nurse_count += 1

    if enforce_run1_zero_hard:
        for n_idx in range(nurse_count):
            if locked_has_full_row[n_idx]:
                continue
            for d_idx in range(day_count):
                model.Add(run1_by_nurse[n_idx][d_idx] == 0)

    strict_even_odd_soft_target_count = 0
    strict_even_odd_soft_terms: List[cp_model.IntVar] = []
    if strict_even_odd_run_pattern:
        for n_idx, nurse_id in enumerate(nurse_ids):
            if locked_has_full_row[n_idx]:
                continue
            if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue
            if not bool(nurses[n_idx].get("can_night", True)):
                continue
            if is_day_only_nurse(nurse_id, nurse_groups[n_idx]):
                continue

            run3_sum_soft = model.NewIntVar(0, day_count, f"strict_soft_run3_sum_{n_idx}")
            model.Add(run3_sum_soft == sum(run3_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))

            odd_night_soft = model.NewIntVar(0, 1, f"strict_soft_odd_night_{n_idx}")
            model.AddModuloEquality(odd_night_soft, night_count_vars[n_idx], 2)

            # Per-nurse parity preference:
            # even nights -> run3=0, odd nights -> run3=1.
            run3_parity_dev = model.NewIntVar(0, day_count, f"strict_soft_run3_parity_dev_{n_idx}")
            model.Add(run3_parity_dev >= run3_sum_soft - odd_night_soft)
            model.Add(run3_parity_dev >= odd_night_soft - run3_sum_soft)
            strict_even_odd_soft_terms.append(run3_parity_dev)

            # Prefer at most one 3-run per nurse under run2=100 intent.
            run3_over_dev = model.NewIntVar(0, day_count, f"strict_soft_run3_over_dev_{n_idx}")
            model.Add(run3_over_dev >= run3_sum_soft - 1)
            strict_even_odd_soft_terms.append(run3_over_dev)

            strict_even_odd_soft_target_count += 1

    if strict_even_odd_soft_terms:
        strict_even_odd_soft_deviation = model.NewIntVar(
            0, day_count * len(strict_even_odd_soft_terms), "strict_even_odd_soft_deviation"
        )
        model.Add(strict_even_odd_soft_deviation == sum(strict_even_odd_soft_terms))
    else:
        strict_even_odd_soft_deviation = model.NewConstant(0)

    dev3_gcd = math.gcd(100, max(0, target_run3_pct))
    dev3_left = 100 // dev3_gcd
    dev3_right = target_run3_pct // dev3_gcd
    dev3 = model.NewIntVar(0, max_runs * dev3_left, "dev3")
    expr3 = dev3_left * run3_total - dev3_right * total_runs
    model.Add(dev3 >= expr3)
    model.Add(dev3 >= -expr3)

    dev2_gcd = math.gcd(100, max(0, target_run2_pct))
    dev2_left = 100 // dev2_gcd
    dev2_right = target_run2_pct // dev2_gcd
    dev2 = model.NewIntVar(0, max_runs * dev2_left, "dev2")
    expr2 = dev2_left * run2_total - dev2_right * total_runs
    model.Add(dev2 >= expr2)
    model.Add(dev2 >= -expr2)

    if target_run1_pct == 0:
        run1_penalty_var = run1_total
    else:
        dev1_gcd = math.gcd(100, target_run1_pct)
        dev1_left = 100 // dev1_gcd
        dev1_right = target_run1_pct // dev1_gcd
        dev1 = model.NewIntVar(0, max_runs * dev1_left, "dev1")
        expr1 = dev1_left * run1_total - dev1_right * total_runs
        model.Add(dev1 >= expr1)
        model.Add(dev1 >= -expr1)
        run1_penalty_var = dev1

    # I-1) For nurses fixed to exactly 6 nights, strongly prefer 2-night runs x 3.
    # Kept soft (objective) to avoid hard infeasibility spikes in staged generation.
    exact6_run1_multiplier = 2
    exact6_run3_multiplier = 6 if target_run3_pct == 0 else 4
    exact6_run2_dev_multiplier = 1
    exact6_run2x3_target_count = 0
    exact6_run2x3_hard_target_count = 0
    exact6_run1_terms: List[cp_model.IntVar] = []
    exact6_run3_terms: List[cp_model.IntVar] = []
    exact6_run2_dev_terms: List[cp_model.IntVar] = []
    for n_idx, nurse_id in enumerate(nurse_ids):
        if locked_has_full_row[n_idx]:
            continue
        if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
            continue
        if effective_min_nights[n_idx] != 6 or effective_max_nights[n_idx] != 6:
            continue

        run1_sum = model.NewIntVar(0, day_count, f"exact6_run1_sum_{n_idx}")
        run2_sum = model.NewIntVar(0, day_count, f"exact6_run2_sum_{n_idx}")
        run3_sum = model.NewIntVar(0, day_count, f"exact6_run3_sum_{n_idx}")
        model.Add(run1_sum == sum(run1_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
        model.Add(run2_sum == sum(run2_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
        model.Add(run3_sum == sum(run3_by_nurse[n_idx][d_idx] for d_idx in range(day_count)))
        if enforce_exact6_run2x3_hard:
            # Exactly 6 nights => enforce 2-night runs x 3 (ban 1-run and 3-run).
            model.Add(run1_sum == 0)
            model.Add(run3_sum == 0)
            model.Add(run2_sum == 3)
            exact6_run2x3_hard_target_count += 1
        run2_dev = model.NewIntVar(0, day_count, f"exact6_run2_dev_{n_idx}")
        model.Add(run2_dev >= run2_sum - 3)
        model.Add(run2_dev >= 3 - run2_sum)
        exact6_run1_terms.append(run1_sum)
        exact6_run3_terms.append(run3_sum)
        exact6_run2_dev_terms.append(run2_dev)
        exact6_run2x3_target_count += 1

    if exact6_run2x3_target_count > 0:
        exact6_run1_total = model.NewIntVar(0, day_count * exact6_run2x3_target_count, "exact6_run1_total")
        exact6_run3_total = model.NewIntVar(0, day_count * exact6_run2x3_target_count, "exact6_run3_total")
        exact6_run2_dev_total = model.NewIntVar(0, day_count * exact6_run2x3_target_count, "exact6_run2_dev_total")
        exact6_deviation_upper = (
            day_count
            * exact6_run2x3_target_count
            * (exact6_run1_multiplier + exact6_run3_multiplier + exact6_run2_dev_multiplier)
        )
        exact6_pattern_deviation = model.NewIntVar(
            0, exact6_deviation_upper, "exact6_pattern_deviation"
        )
        model.Add(exact6_run1_total == sum(exact6_run1_terms))
        model.Add(exact6_run3_total == sum(exact6_run3_terms))
        model.Add(exact6_run2_dev_total == sum(exact6_run2_dev_terms))
        model.Add(
            exact6_pattern_deviation
            == (exact6_run1_multiplier * exact6_run1_total)
            + (exact6_run3_multiplier * exact6_run3_total)
            + (exact6_run2_dev_multiplier * exact6_run2_dev_total)
        )
    else:
        exact6_run1_total = model.NewConstant(0)
        exact6_run3_total = model.NewConstant(0)
        exact6_run2_dev_total = model.NewConstant(0)
        exact6_pattern_deviation = model.NewConstant(0)

    night_keep_run2_terms = [run2_by_nurse[n_idx][d_idx] for n_idx in night_keep_indices for d_idx in range(day_count)]
    night_keep_run3_terms = [run3_by_nurse[n_idx][d_idx] for n_idx in night_keep_indices for d_idx in range(day_count)]
    if night_keep_run2_terms or night_keep_run3_terms:
        night_keep_max_runs = len(night_keep_run2_terms) + len(night_keep_run3_terms)
        night_keep_run2_total = model.NewIntVar(0, len(night_keep_run2_terms), "night_keep_run2_total")
        night_keep_run3_total = model.NewIntVar(0, len(night_keep_run3_terms), "night_keep_run3_total")
        night_keep_total_runs = model.NewIntVar(0, night_keep_max_runs, "night_keep_total_runs")
        model.Add(night_keep_run2_total == sum(night_keep_run2_terms))
        model.Add(night_keep_run3_total == sum(night_keep_run3_terms))
        model.Add(night_keep_total_runs == night_keep_run2_total + night_keep_run3_total)

        nk_dev_gcd = math.gcd(100, max(0, target_night_keep_run2_pct))
        nk_dev_left = 100 // nk_dev_gcd
        nk_dev_right = target_night_keep_run2_pct // nk_dev_gcd
        night_keep_run2_dev = model.NewIntVar(0, night_keep_max_runs * nk_dev_left, "night_keep_run2_dev")
        nk_expr = nk_dev_left * night_keep_run2_total - nk_dev_right * night_keep_total_runs
        model.Add(night_keep_run2_dev >= nk_expr)
        model.Add(night_keep_run2_dev >= -nk_expr)
        if night_keep_run2_max_pct < 100:
            model.Add(100 * night_keep_run2_total <= night_keep_run2_max_pct * night_keep_total_runs)
    else:
        night_keep_run2_total = model.NewConstant(0)
        night_keep_run3_total = model.NewConstant(0)
        night_keep_total_runs = model.NewConstant(0)
        night_keep_run2_dev = model.NewConstant(0)

    # If user explicitly targets run3=0, prioritize eliminating 3-runs strongly.
    weight_dev3_effective = weight_dev3
    if target_run3_pct == 0:
        weight_dev3_effective = max(weight_dev3, weight_run1)
    weight_strict_even_odd_soft = 0
    if strict_even_odd_run_pattern:
        weight_strict_even_odd_soft = max(6000, weight_run1 + weight_dev2 + weight_dev3)
    staged_run_penalty = penalty_3 * run3_total

    if second_rest_violation_vars:
        second_rest_violations = model.NewIntVar(0, len(second_rest_violation_vars), "second_rest_violations")
        model.Add(second_rest_violations == sum(second_rest_violation_vars))
    else:
        second_rest_violations = model.NewConstant(0)

    fairness_indices = [n_idx for n_idx in range(nurse_count) if effective_max_nights[n_idx] > 0]
    max_night = model.NewIntVar(0, day_count, "max_night")
    min_night = model.NewIntVar(0, day_count, "min_night")
    fairness_spread = model.NewIntVar(0, day_count, "fairness_spread")
    if fairness_indices:
        fairness_vars = [night_count_vars[n_idx] for n_idx in fairness_indices]
        model.AddMaxEquality(max_night, fairness_vars)
        model.AddMinEquality(min_night, fairness_vars)
        model.Add(fairness_spread == max_night - min_night)
    else:
        model.Add(max_night == 0)
        model.Add(min_night == 0)
        model.Add(fairness_spread == 0)

    objective_expr = (
        weight_run1 * run1_penalty_var
        + weight_dev3_effective * dev3
        + weight_dev2 * dev2
        + weight_fair * fairness_spread
        + (weight_exact6_pattern_effective * exact6_pattern_deviation if weight_exact6_pattern_effective > 0 else 0)
        + (weight_strict_even_odd_soft * strict_even_odd_soft_deviation if weight_strict_even_odd_soft > 0 else 0)
        + staged_run_penalty
        + (weight_night_keep_run2_pref * night_keep_run2_total if weight_night_keep_run2_pref > 0 else 0)
        + (prefer_second_rest_weight * second_rest_violations if prefer_second_rest else 0)
        + (stage_daily_target_weight * stage_total_deviation if stage_daily_target_weight > 0 else 0)
        + (stage_soft_lock_penalty * soft_lock_change_total if stage_soft_lock_penalty > 0 else 0)
    )
    model.Minimize(objective_expr)

    solver = cp_model.CpSolver()
    solver_max_time_seconds = max(1.0, float(settings.get("solver_max_time_seconds", 20)))
    solver_workers = normalize_int(settings.get("solver_workers"), 12, min_value=1)
    solver_stop_after_first_solution = normalize_bool(settings.get("solver_stop_after_first_solution"), False)
    solver_randomize_search = normalize_bool(settings.get("solver_randomize_search"), False)
    solver_log_search_progress = normalize_bool(settings.get("solver_log_search_progress"), False)
    solver.parameters.max_time_in_seconds = solver_max_time_seconds
    solver.parameters.num_search_workers = solver_workers
    solver.parameters.stop_after_first_solution = solver_stop_after_first_solution
    if solver_random_seed > 0:
        solver.parameters.random_seed = solver_random_seed
    solver.parameters.randomize_search = solver_randomize_search
    solver.parameters.log_search_progress = solver_log_search_progress
    if use_most_constrained_first and not stage_team_code:
        solver.parameters.search_branching = cp_model.FIXED_SEARCH

    solve_status = solver.Solve(model)
    status_text = "UNKNOWN"
    if solve_status == cp_model.OPTIMAL:
        status_text = "OPTIMAL"
    elif solve_status == cp_model.FEASIBLE:
        status_text = "FEASIBLE"
    elif solve_status == cp_model.INFEASIBLE:
        status_text = "INFEASIBLE"

    assignments = make_empty_grid(nurse_ids, date_keys)
    derived_rest = make_empty_grid(nurse_ids, date_keys)

    per_day_totals: Dict[str, Dict[str, int]] = {
        day_key: {
            "night_total": 0,
            "charting_night_total": 0,
            "acting_night_total": 0,
            "requested_off_total": 0,
        }
        for day_key in date_keys
    }
    per_nurse_totals: Dict[str, Dict[str, int]] = {}
    for n_idx, nurse_id in enumerate(nurse_ids):
        off_quota_for_nurse = night_keep_off_quota if nurse_groups[n_idx] == GROUP_NIGHT_KEEP else off_quota
        remaining_work = (
            day_count
            - off_quota_for_nurse
            - leave_other_days[n_idx]
            - na_days[n_idx]
            - public_duty_days[n_idx]
            - education_days[n_idx]
            - half_days[n_idx]
        )
        per_nurse_totals[nurse_id] = {
            "n_count": 0,
            "of_reserved_count": 0,
            "requested_night_count": requested_night_counts[n_idx],
            "requested_off_count": requested_off_counts[n_idx],
            "fixed_event_count": fixed_event_counts[n_idx],
            "remaining_work_days": remaining_work,
        }
    for d_idx, day_key in enumerate(date_keys):
        per_day_totals[day_key]["requested_off_total"] = sum(requested_off[n_idx][d_idx] for n_idx in range(nurse_count))

    if status_text in {"INFEASIBLE", "UNKNOWN"}:
        solver_status_name = solver.StatusName(solve_status)
        raw_issues = diagnostics.get("issues", [])
        issues = [str(issue) for issue in raw_issues if isinstance(issue, str) and str(issue).strip()]

        inferred_causes: List[str] = []
        if status_text == "UNKNOWN":
            inferred_causes.append(
                "Solver가 시간/탐색 제한으로 조기 종료되었습니다. 단계별 시간 또는 재시도 횟수를 늘려 보세요."
            )
        if not issues:
            inferred_causes.append(
                "사전 용량 점검에서는 단순 수치 충돌이 없지만, 전체 하드 제약을 동시에 만족하는 해를 찾지 못했습니다."
            )
        inferred_causes.append(
            f"Solver 상태: {solver_status_name}. 하드 제약 동시 만족 불가."
        )
        if gap_days >= 3:
            inferred_causes.append(
                f"나이트 런 최소 간격({gap_days}일) 제약이 빽빽한 커버리지와 충돌했을 수 있습니다."
            )
        if forbid_before_requested_off:
            inferred_causes.append("전날 요청 OFF 금지 제약이 활성화되어 있습니다.")
        if forbid_before_fixed_event:
            inferred_causes.append("전날 고정이벤트 금지 제약이 활성화되어 있습니다.")
        if enable_team_nursing:
            inferred_causes.append("팀간호 제약(TEAM_1~TEAM_4 매일 1명 이상)이 활성화되어 있습니다.")
        if enable_precept_relation_sync:
            inferred_causes.append(
                "프리셉트 고스트 동기화가 활성화됨(PRECEPTEE가 관계코드 기준 멘토 패턴을 따름)."
            )
            if precept_ghost_unresolved_relations:
                inferred_causes.append(
                    "일부 PRECEPTEE 관계코드는 멘토가 없어 고스트 동기화를 적용할 수 없습니다."
                )
        if enable_charting_night_range or enable_acting_night_range:
            inferred_causes.append("차팅/액팅 일자별 범위 제약이 활성화되어 있습니다.")
        if strict_even_odd_run_pattern_hard:
            inferred_causes.append(
                "run2=100 엄격 패턴이 활성화됨(짝수 나이트: 모두 2연속, 홀수 나이트: 3연속 1회 + 나머지 2연속)."
            )
        if enforce_run1_zero_hard:
            inferred_causes.append("run1=0% 하드 규칙이 활성화됨(1연속 나이트 금지).")
        if enforce_run4_zero_hard:
            inferred_causes.append("run4=0% 하드 규칙이 활성화됨(4연속 이상 나이트 금지).")
        if stage_daily_hard_target_by_idx:
            inferred_causes.append("단계별 일자 총원 하드 타깃이 활성화되어 있습니다.")
        if stage_daily_hard_min_by_idx:
            inferred_causes.append("단계별 일자 총원 하드 하한이 활성화되어 있습니다.")
        if stage_daily_hard_max_by_idx:
            inferred_causes.append("단계별 일자 총원 하드 상한이 활성화되어 있습니다.")
        has_unlocked_team1_candidate = any(
            nurse_teams[n_idx] == "TEAM_1" and not locked_has_full_row[n_idx] and effective_max_nights[n_idx] > 0
            for n_idx in range(nurse_count)
        )
        if enable_team1_night_work_days and has_unlocked_team1_candidate:
            inferred_causes.append(
                f"1팀 개인 나이트 근무일수 범위가 [{team1_night_work_days_min}, {team1_night_work_days_max}]로 강제됩니다."
            )

        has_unlocked_night_keep = any(
            nurse_groups[n_idx] == GROUP_NIGHT_KEEP and not locked_has_full_row[n_idx] and effective_max_nights[n_idx] > 0
            for n_idx in range(nurse_count)
        )
        if has_unlocked_night_keep:
            if night_keep_run2_max_pct == 0:
                inferred_causes.append(
                    "NIGHT_KEEP 런 길이가 3연속만 허용되도록 제한됨(run2 상한 0%)."
                )
            else:
                inferred_causes.append(
                    f"NIGHT_KEEP 런 길이는 2~3연속으로 제한되며, run2 상한은 {night_keep_run2_max_pct}%입니다."
                )

        merged_issues = list(dict.fromkeys(issues + inferred_causes))
        diagnostics["issues"] = merged_issues
        diagnostics["conflict_signatures"] = build_team_conflict_signatures(stage_team_code, day_capacity, merged_issues)
        diagnostics["solver_status_name"] = solver_status_name
        diagnostics["likely_causes"] = merged_issues[:30]
        diagnostics["infeasible_summary"] = (
            "UNKNOWN: solver가 조기 종료되어 가용 해 존재 여부를 확정하지 못했습니다."
            if status_text == "UNKNOWN"
            else "INFEASIBLE: 모든 하드 제약을 동시에 만족하는 해를 찾지 못했습니다."
        )
        diagnostics["infeasible_context"] = {
            "nurse_count": nurse_count,
            "counted_nurse_count_for_daily_totals": counted_night_count,
            "day_count": day_count,
            "daily_min_total_sum": min_total_by_day,
            "daily_max_total_sum": max_total_by_day,
            "sum_max_nights_by_nurse": max_total_by_nurse,
            "global_min_required_nights": global_min_required,
            "global_max_possible_nights": global_max_possible,
            "requested_off_total": sum(requested_off_counts),
            "fixed_event_total": sum(fixed_event_counts),
            "na_unavailable_total": sum(na_days),
            "settings": {
                "enable_team_nursing": enable_team_nursing,
                "enable_precept_relation_sync": enable_precept_relation_sync,
                "precept_ghost_pair_count": len(precept_ghost_pairs),
                "precept_ghost_unresolved_relations": precept_ghost_unresolved_relations,
                "preceptee_excluded_from_daily_totals": sum(1 for flag in nurse_is_preceptee if flag),
                "enable_charting_night_range": enable_charting_night_range,
                "enable_acting_night_range": enable_acting_night_range,
                "min_gap_days_between_night_runs": gap_days,
                "min_rest_days_after_run_end": rest_min_days,
                "forbid_night_before_requested_off": forbid_before_requested_off,
                "forbid_night_before_fixed_event": forbid_before_fixed_event,
                "enable_team1_night_work_days": enable_team1_night_work_days,
                "team1_night_work_days_min": team1_night_work_days_min,
                "team1_night_work_days_max": team1_night_work_days_max,
                "night_keep_work_days_per_nurse": night_keep_work_days,
                "night_keep_run2_target_pct": target_night_keep_run2_pct,
                "night_keep_run2_max_pct": night_keep_run2_max_pct,
                "night_keep_min_rest_days_after_run_end": night_keep_min_rest_days,
                "strict_even_odd_run_pattern": strict_even_odd_run_pattern,
                "strict_even_odd_run_pattern_hard": strict_even_odd_run_pattern_hard,
                "enforce_run1_zero_hard": enforce_run1_zero_hard,
                "enforce_run4_zero_hard": enforce_run4_zero_hard,
                "target_run4_pct": target_run4_pct,
            },
        }

        violations: List[Dict[str, str]] = []
        for issue in merged_issues[:30]:
            violations.append(
                {
                    "severity": "ERROR",
                    "nurseId": "",
                    "date": "",
                    "rule": "SOLVER_UNKNOWN_HINT" if status_text == "UNKNOWN" else "INFEASIBLE_HINT",
                    "message": issue,
                }
            )

        if not diagnostics["suggestions"]:
            diagnostics["suggestions"] = [
                "일자별 인원 범위를 완화해 보세요.",
                "min_nights를 낮춰 보세요.",
                "run 간격(gap) 일수를 줄여 보세요.",
                "전날 나이트 금지 제약을 완화해 보세요.",
            ]
        if strict_even_odd_run_pattern_hard and isinstance(diagnostics.get("suggestions"), list):
            diagnostics["suggestions"].append(
                "run2=100 엄격 모드는 불가능성을 높일 수 있습니다. run2/run3 비율을 조정해 재시도하세요."
            )
            diagnostics["suggestions"] = list(dict.fromkeys(diagnostics["suggestions"]))

        return {
            "status": status_text,
            "assignments": assignments,
            "derived_rest": derived_rest,
            "totals": {"perDay": per_day_totals, "perNurse": per_nurse_totals},
            "violations": violations,
            "diagnostics": diagnostics,
        }

    assignment_binary: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]
    end_binary: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]
    run1_binary: List[List[int]] = [[0 for _ in range(day_count)] for _ in range(nurse_count)]

    for n_idx, nurse_id in enumerate(nurse_ids):
        for d_idx, day_key in enumerate(date_keys):
            is_night = solver.Value(x_month[n_idx][d_idx])
            assignment_binary[n_idx][d_idx] = is_night
            end_binary[n_idx][d_idx] = 0
            run1_binary[n_idx][d_idx] = 0

    def nurse_rest_days(index: int) -> int:
        return night_keep_min_rest_days if nurse_groups[index] == GROUP_NIGHT_KEEP else rest_min_days

    def build_boundary_run_ends(index: int) -> List[int]:
        nurse_id = nurse_ids[index]
        prefix = parsed_boundary[nurse_id]
        boundary_run_ends: List[int] = []
        if prefix[0] == 1 and prefix[1] == 0:
            boundary_run_ends.append(-3)
        if prefix[1] == 1 and prefix[2] == 0:
            boundary_run_ends.append(-2)
        if prefix[2] == 1 and (day_count == 0 or assignment_binary[index][0] == 0):
            boundary_run_ends.append(-1)
        extra_offset = parsed_prev_last_night_offsets.get(nurse_id)
        if extra_offset is not None and extra_offset not in boundary_run_ends:
            boundary_run_ends.append(extra_offset)
        return boundary_run_ends

    def can_remove_night_local(index: int, day_idx: int) -> bool:
        if day_idx < 0 or day_idx >= day_count:
            return False
        if assignment_binary[index][day_idx] != 1:
            return False
        if locked_night_values[index][day_idx] != -1 and not soft_lock_cell[index][day_idx]:
            return False
        if requested_night[index][day_idx] == 1:
            return False
        return True

    def can_add_night_local(index: int, day_idx: int) -> bool:
        if day_idx < 0 or day_idx >= day_count:
            return False
        if assignment_binary[index][day_idx] != 0:
            return False
        if locked_night_values[index][day_idx] != -1 and not soft_lock_cell[index][day_idx]:
            return False
        if not can_work_night(index, day_idx):
            return False
        return True

    def validate_nurse_row_hard(index: int) -> bool:
        row = assignment_binary[index]
        nurse_id = nurse_ids[index]
        nights = sum(row)
        if nights < effective_min_nights[index] or nights > effective_max_nights[index]:
            return False

        for d_idx in range(day_count):
            if (
                locked_night_values[index][d_idx] != -1
                and not soft_lock_cell[index][d_idx]
                and row[d_idx] != locked_night_values[index][d_idx]
            ):
                return False
            if requested_night[index][d_idx] == 1 and row[d_idx] != 1:
                return False
            if row[d_idx] == 1 and not can_work_night(index, d_idx):
                return False

        # Max consecutive <= 3 (with boundary prefix)
        ext_binary = parsed_boundary[nurse_id] + row
        streak = 0
        for val in ext_binary:
            if val == 1:
                streak += 1
                if streak > 3:
                    return False
            else:
                streak = 0

        runs = extract_runs_from_row(row)
        if enforce_run1_zero_hard:
            if any((end_idx - start_idx + 1) == 1 for start_idx, end_idx in runs):
                return False

        # Gap constraint between runs.
        if gap_days > 0 and not (exempt_night_keep_from_run_gap and nurse_groups[index] == GROUP_NIGHT_KEEP):
            for r_idx in range(len(runs) - 1):
                prev_end = runs[r_idx][1]
                next_start = runs[r_idx + 1][0]
                if next_start - prev_end - 1 < gap_days:
                    return False
            boundary_run_ends = build_boundary_run_ends(index)
            for boundary_end_idx in boundary_run_ends:
                for start_idx, _end_idx in runs:
                    if start_idx <= boundary_end_idx + gap_days:
                        return False
                    break

        # Rest-after-run and D/E overlap hard checks.
        rest_days_for_nurse = nurse_rest_days(index)
        for start_idx, end_idx in runs:
            for rest_offset in range(1, rest_days_for_nurse + 1):
                rest_day = end_idx + rest_offset
                if rest_day < day_count and row[rest_day] == 1:
                    return False
                if rest_day < day_count and requested_day_evening_shift[index][rest_day] == 1:
                    return False
        for boundary_end_idx in build_boundary_run_ends(index):
            for rest_offset in range(1, rest_days_for_nurse + 1):
                rest_day = boundary_end_idx + rest_offset
                if 0 <= rest_day < day_count and row[rest_day] == 1:
                    return False
                if 0 <= rest_day < day_count and requested_day_evening_shift[index][rest_day] == 1:
                    return False

        if nurse_groups[index] == GROUP_NIGHT_KEEP:
            run2_count = 0
            total_run_count = len(runs)
            for start_idx, end_idx in runs:
                run_len = end_idx - start_idx + 1
                if run_len < 2 or run_len > 3:
                    return False
                if run_len == 2:
                    run2_count += 1
            if total_run_count > 0 and (run2_count * 100) > (night_keep_run2_max_pct * total_run_count):
                return False
        elif effective_min_nights[index] == 5 and effective_max_nights[index] == 5:
            run2_count = 0
            run3_count = 0
            for start_idx, end_idx in runs:
                run_len = end_idx - start_idx + 1
                if run_len == 2:
                    run2_count += 1
                elif run_len == 3:
                    run3_count += 1
            if run2_count != 1 or run3_count != 1:
                return False

        return True

    def nurse_local_run_penalty(index: int) -> int:
        penalty = 0
        for start_idx, end_idx in extract_runs_from_row(assignment_binary[index]):
            run_len = end_idx - start_idx + 1
            if run_len == 3:
                penalty += penalty_3
            elif run_len >= 4:
                penalty += penalty_4 + (run_len - 4) * penalty_4
        return penalty

    repair_applied_moves = 0
    repair_attempted_moves = 0
    repair_initial_score = compute_schedule_score(
        assignment_binary, penalty_3=penalty_3, penalty_4=penalty_4, hard_violations=0, nurse_ids=nurse_ids
    )
    repair_enabled = normalize_bool(settings.get("enable_local_repair"), True)
    if repair_enabled and repair_iters > 0 and day_count > 0:
        repair_seed = solver_random_seed if solver_random_seed > 0 else 1
        repair_rng = random.Random((repair_seed * 1_299_721) + (day_count * 37) + nurse_count)
        nurse_night_counts = [sum(assignment_binary[n_idx][d_idx] for d_idx in range(day_count)) for n_idx in range(nurse_count)]
        precept_locked_nurse_idx = set()
        if enable_precept_relation_sync:
            for mentor_idx, ghost_idx, _rel in precept_ghost_pairs:
                precept_locked_nurse_idx.add(mentor_idx)
                precept_locked_nurse_idx.add(ghost_idx)
        pool_by_team_group: Dict[Tuple[str, str], List[int]] = {}
        for n_idx in range(nurse_count):
            pool_key = (nurse_teams[n_idx], nurse_groups[n_idx])
            pool_by_team_group.setdefault(pool_key, []).append(n_idx)

        temperature = max(1.0, float(max(penalty_3, 1)))
        for _iter_idx in range(repair_iters):
            segs = [
                seg
                for seg in detect_three_plus_segments(assignment_binary, nurse_ids)
                if int(seg["length"]) >= 3
                and nurse_groups[int(seg["nurse_idx"])] != GROUP_NIGHT_KEEP
                and int(seg["nurse_idx"]) not in precept_locked_nurse_idx
            ]
            if not segs:
                break
            segs.sort(key=lambda seg: (int(seg["length"]), -int(seg["start"])), reverse=True)
            accepted = False
            for seg in segs[:12]:
                a_idx = int(seg["nurse_idx"])
                start_idx = int(seg["start"])
                end_idx = int(seg["end"])
                if locked_has_full_row[a_idx]:
                    continue
                target_days = [min(end_idx, start_idx + 1), end_idx, start_idx]
                for d_idx in target_days:
                    if not can_remove_night_local(a_idx, d_idx):
                        continue
                    pool_key = (nurse_teams[a_idx], nurse_groups[a_idx])
                    candidate_pool = [idx for idx in pool_by_team_group.get(pool_key, []) if idx != a_idx]
                    if not candidate_pool:
                        continue
                    repair_rng.shuffle(candidate_pool)
                    alternatives_count = sum(
                        1
                        for b_idx in candidate_pool
                        if b_idx not in precept_locked_nurse_idx and can_add_night_local(b_idx, d_idx)
                    )
                    for b_idx in candidate_pool:
                        if b_idx in precept_locked_nurse_idx:
                            continue
                        if not can_add_night_local(b_idx, d_idx):
                            continue
                        if nurse_night_counts[a_idx] - 1 < effective_min_nights[a_idx]:
                            continue
                        if nurse_night_counts[b_idx] + 1 > effective_max_nights[b_idx]:
                            continue
                        if not try_assign_with_gate(
                            assignment_binary[b_idx],
                            d_idx,
                            run3_gate_probability,
                            repair_rng,
                            alternatives_count=alternatives_count,
                        ):
                            continue

                        old_penalty = nurse_local_run_penalty(a_idx) + nurse_local_run_penalty(b_idx)
                        assignment_binary[a_idx][d_idx] = 0
                        assignment_binary[b_idx][d_idx] = 1
                        repair_attempted_moves += 1

                        if not validate_nurse_row_hard(a_idx) or not validate_nurse_row_hard(b_idx):
                            assignment_binary[a_idx][d_idx] = 1
                            assignment_binary[b_idx][d_idx] = 0
                            continue

                        new_penalty = nurse_local_run_penalty(a_idx) + nurse_local_run_penalty(b_idx)
                        delta = new_penalty - old_penalty
                        accept_move = False
                        if delta < 0:
                            accept_move = True
                        elif delta == 0 and repair_rng.random() < 0.03:
                            accept_move = True
                        elif temperature > 0 and repair_rng.random() < repair_accept_worse_prob * math.exp(
                            -float(delta) / temperature
                        ):
                            accept_move = True

                        if accept_move:
                            nurse_night_counts[a_idx] -= 1
                            nurse_night_counts[b_idx] += 1
                            repair_applied_moves += 1
                            accepted = True
                            break

                        assignment_binary[a_idx][d_idx] = 1
                        assignment_binary[b_idx][d_idx] = 0
                    if accepted:
                        break
                if accepted:
                    break
            temperature *= 0.96
            if not accepted:
                continue

    # Rebuild assignment/end/run1 grids from repaired binary result.
    for nurse_id in nurse_ids:
        for day_key in date_keys:
            assignments[nurse_id][day_key] = ""
            derived_rest[nurse_id][day_key] = ""
        per_nurse_totals[nurse_id]["n_count"] = 0
        per_nurse_totals[nurse_id]["of_reserved_count"] = 0

    for n_idx, nurse_id in enumerate(nurse_ids):
        prefix = parsed_boundary[nurse_id]
        prev_in_month = prefix[2]
        for d_idx, day_key in enumerate(date_keys):
            cur = assignment_binary[n_idx][d_idx]
            nxt = assignment_binary[n_idx][d_idx + 1] if d_idx + 1 < day_count else 0
            if cur == 1:
                assignments[nurse_id][day_key] = "N"
                per_nurse_totals[nurse_id]["n_count"] += 1
            end_binary[n_idx][d_idx] = 1 if (cur == 1 and nxt == 0) else 0
            run1_binary[n_idx][d_idx] = 1 if (cur == 1 and nxt == 0 and prev_in_month == 0) else 0
            prev_in_month = cur

    for n_idx, nurse_id in enumerate(nurse_ids):
        rest_days_for_nurse = (
            night_keep_min_rest_days if nurse_groups[n_idx] == GROUP_NIGHT_KEEP else rest_min_days
        )
        for d_idx in range(day_count):
            if end_binary[n_idx][d_idx] != 1:
                continue
            for rest_offset in range(1, rest_days_for_nurse + 1):
                rest_day = d_idx + rest_offset
                if (
                    rest_day < day_count
                    and assignment_binary[n_idx][rest_day] == 0
                    and requested_day_evening_shift[n_idx][rest_day] == 0
                ):
                    derived_rest[nurse_id][date_keys[rest_day]] = "OF"
            if (
                nurse_groups[n_idx] != GROUP_NIGHT_KEEP
                and prefer_second_rest
                and d_idx + 2 < day_count
                and assignment_binary[n_idx][d_idx + 2] == 0
                and requested_day_evening_shift[n_idx][d_idx + 2] == 0
            ):
                if assignments[nurse_id][date_keys[d_idx + 2]] != "N":
                    derived_rest[nurse_id][date_keys[d_idx + 2]] = "OF"

    for n_idx, nurse_id in enumerate(nurse_ids):
        prefix = parsed_boundary[nurse_id]
        rest_days_for_nurse = (
            night_keep_min_rest_days if nurse_groups[n_idx] == GROUP_NIGHT_KEEP else rest_min_days
        )
        boundary_run_ends: List[int] = []
        if prefix[0] == 1 and prefix[1] == 0:
            boundary_run_ends.append(-3)
        if prefix[1] == 1 and prefix[2] == 0:
            boundary_run_ends.append(-2)
        if prefix[2] == 1 and (day_count == 0 or assignment_binary[n_idx][0] == 0):
            boundary_run_ends.append(-1)
        extra_offset = parsed_prev_last_night_offsets.get(nurse_id)
        if extra_offset is not None and extra_offset not in boundary_run_ends:
            boundary_run_ends.append(extra_offset)
        for end_idx in boundary_run_ends:
            for rest_offset in range(1, rest_days_for_nurse + 1):
                rest_day = end_idx + rest_offset
                if (
                    0 <= rest_day < day_count
                    and assignment_binary[n_idx][rest_day] == 0
                    and requested_day_evening_shift[n_idx][rest_day] == 0
                ):
                    derived_rest[nurse_id][date_keys[rest_day]] = "OF"
            second_rest_day = end_idx + 2
            if (
                nurse_groups[n_idx] != GROUP_NIGHT_KEEP
                and prefer_second_rest
                and 0 <= second_rest_day < day_count
                and assignment_binary[n_idx][second_rest_day] == 0
                and requested_day_evening_shift[n_idx][second_rest_day] == 0
            ):
                if assignments[nurse_id][date_keys[second_rest_day]] != "N":
                    derived_rest[nurse_id][date_keys[second_rest_day]] = "OF"

    for n_idx, nurse_id in enumerate(nurse_ids):
        per_nurse_totals[nurse_id]["of_reserved_count"] = sum(
            1
            for d_idx in range(day_count)
            if derived_rest[nurse_id][date_keys[d_idx]] == "OF" or requested_off[n_idx][d_idx] == 1
        )

    for d_idx, day_key in enumerate(date_keys):
        night_total = sum(assignment_binary[n_idx][d_idx] for n_idx in counted_night_indices)
        charting_total = sum(assignment_binary[n_idx][d_idx] for n_idx in counted_charting_indices)
        acting_total = sum(assignment_binary[n_idx][d_idx] for n_idx in counted_acting_indices)
        per_day_totals[day_key]["night_total"] = night_total
        per_day_totals[day_key]["charting_night_total"] = charting_total
        per_day_totals[day_key]["acting_night_total"] = acting_total

    def extract_night_runs(n_idx: int) -> List[Tuple[int, int]]:
        runs: List[Tuple[int, int]] = []
        run_start = -1
        for d_idx in range(day_count):
            is_night = assignment_binary[n_idx][d_idx] == 1
            if is_night and run_start < 0:
                run_start = d_idx
            if not is_night and run_start >= 0:
                runs.append((run_start, d_idx - 1))
                run_start = -1
        if run_start >= 0:
            runs.append((run_start, day_count - 1))
        return runs

    violations = []
    run1_warning_count = 0
    for n_idx, nurse_id in enumerate(nurse_ids):
        if locked_has_full_row[n_idx]:
            continue
        for d_idx, day_key in enumerate(date_keys):
            if run1_binary[n_idx][d_idx] != 1:
                continue
            run1_warning_count += 1
            if not debug_violation_logs:
                continue
            violations.append(
                {
                    "severity": "WARNING",
                    "nurseId": nurse_id,
                    "date": day_key,
                    "rule": "RUN1_SOFT",
                    "message": "1연속 나이트(run1)가 발생했습니다. 목적함수는 2연속/3연속을 선호합니다.",
                }
            )

    exact6_pattern_warnings_count = 0
    strict_even_odd_pattern_warnings_count = 0

    if strict_even_odd_run_pattern:
        for n_idx, nurse_id in enumerate(nurse_ids):
            if nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue
            if not bool(nurses[n_idx].get("can_night", True)):
                continue
            if is_day_only_nurse(nurse_id, nurse_groups[n_idx]):
                continue
            runs = extract_night_runs(n_idx)
            run_lengths = [end_idx - start_idx + 1 for start_idx, end_idx in runs]
            if not run_lengths:
                continue
            total_nights = sum(run_lengths)
            run3_count = sum(1 for length in run_lengths if length == 3)
            has_invalid_length = any(length not in {2, 3} for length in run_lengths)
            expected_run3_count = total_nights % 2
            if (not has_invalid_length) and run3_count == expected_run3_count:
                continue

            strict_even_odd_pattern_warnings_count += 1
            first_run_date = date_keys[runs[0][0]] if runs else ""
            run_lengths_text = ",".join(str(length) for length in run_lengths) if run_lengths else "none"
            expected_text = (
                "모두 2연속" if expected_run3_count == 0 else "3연속 1회 + 나머지 2연속"
            )
            if debug_violation_logs:
                violations.append(
                    {
                        "severity": "WARNING",
                        "nurseId": nurse_id,
                        "date": first_run_date,
                        "rule": "RUN2_STRICT_PATTERN_SOFT",
                        "message": (
                            f"run2=100 개인 패턴 편차(소프트). 기대값: {expected_text}, 실제: [{run_lengths_text}]"
                        ),
                    }
                )

    consecutive_segments = [
        seg
        for seg in detect_three_plus_segments(assignment_binary, nurse_ids)
        if nurse_groups[int(seg["nurse_idx"])] != GROUP_NIGHT_KEEP
    ]
    run3_segments = [seg for seg in consecutive_segments if int(seg["length"]) == 3]
    run4plus_segments = [seg for seg in consecutive_segments if int(seg["length"]) >= 4]
    run3_by_nurse: Dict[str, int] = {}
    for seg in run3_segments:
        run3_by_nurse[str(seg["nurse_id"])] = run3_by_nurse.get(str(seg["nurse_id"]), 0) + 1
    run3_top5 = sorted(run3_by_nurse.items(), key=lambda item: (-item[1], item[0]))[:5]
    if not debug_violation_logs:
        if run1_warning_count > 0:
            violations.append(
                {
                    "severity": "WARNING",
                    "nurseId": "",
                    "date": "",
                    "rule": "RUN1_SOFT_SUMMARY",
                    "message": f"1연속 나이트 발생 요약: 총 {run1_warning_count}건",
                }
            )
        if run3_segments:
            top_text = ", ".join(f"{nurse_id}:{count}" for nurse_id, count in run3_top5) if run3_top5 else "-"
            violations.append(
                {
                    "severity": "WARNING",
                    "nurseId": "",
                    "date": "",
                    "rule": "RUN3_SOFT_SUMMARY",
                    "message": (
                        f"3연속 발생 요약: 총 {len(run3_segments)}건 / 간호사 {len(run3_by_nurse)}명 / TOP5 {top_text}"
                    ),
                }
            )
        if run4plus_segments:
            violations.append(
                {
                    "severity": "ERROR",
                    "nurseId": "",
                    "date": "",
                    "rule": "RUN4_PLUS_SUMMARY",
                    "message": f"4연속 이상 발생: 총 {len(run4plus_segments)}건 (즉시 확인 필요)",
                }
            )

    gap_violations_count = 0
    for n_idx, nurse_id in enumerate(nurse_ids):
        if locked_has_full_row[n_idx]:
            continue
        if exempt_night_keep_from_run_gap and nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
            continue
        runs = extract_night_runs(n_idx)

        for r_idx in range(len(runs) - 1):
            prev_end = runs[r_idx][1]
            next_start = runs[r_idx + 1][0]
            off_days_between = next_start - prev_end - 1
            if off_days_between < gap_days:
                gap_violations_count += 1
                violations.append(
                    {
                        "severity": "ERROR",
                        "nurseId": nurse_id,
                        "date": date_keys[next_start],
                        "rule": "RUN_GAP_HARD",
                        "message": (
                            f"Gap violation: only {off_days_between} off-day(s) between runs "
                            f"(required >= {gap_days})."
                        ),
                    }
                )

    if prefer_second_rest:
        for n_idx, nurse_id in enumerate(nurse_ids):
            for d_idx in range(day_count - 2):
                if end_binary[n_idx][d_idx] == 1 and assignment_binary[n_idx][d_idx + 2] == 1:
                    violations.append(
                        {
                            "severity": "INFO",
                            "nurseId": nurse_id,
                            "date": date_keys[d_idx + 2],
                            "rule": "SECOND_REST_SOFT",
                            "message": "나이트 런 종료 후 둘째 휴식일 선호 조건을 만족하지 못했습니다.",
                        }
                    )

    hard_constraint_violations_count = 0

    for n_idx, nurse_id in enumerate(nurse_ids):
        for d_idx, day_key in enumerate(date_keys):
            locked_value = locked_night_values[n_idx][d_idx]
            if (
                locked_value != -1
                and not soft_lock_cell[n_idx][d_idx]
                and assignment_binary[n_idx][d_idx] != locked_value
            ):
                hard_constraint_violations_count += 1
                violations.append(
                    {
                        "severity": "ERROR",
                        "nurseId": nurse_id,
                        "date": day_key,
                        "rule": "LOCK_HARD",
                        "message": "Locked assignment mismatch detected.",
                    }
                )

    for n_idx, nurse_id in enumerate(nurse_ids):
        if nurse_groups[n_idx] != GROUP_NIGHT_KEEP:
            continue
        runs = extract_night_runs(n_idx)

        run2_count = 0
        total_run_count = len(runs)
        for start_idx, end_idx in runs:
            run_len = end_idx - start_idx + 1
            if run_len == 2:
                run2_count += 1
            for rest_offset in range(1, night_keep_min_rest_days + 1):
                rest_day = end_idx + rest_offset
                if rest_day < day_count and assignment_binary[n_idx][rest_day] == 1:
                    hard_constraint_violations_count += 1
                    violations.append(
                        {
                            "severity": "ERROR",
                            "nurseId": nurse_id,
                            "date": date_keys[rest_day],
                            "rule": "NIGHT_KEEP_REST_HARD",
                            "message": (
                                f"NIGHT_KEEP requires {night_keep_min_rest_days} off-days after each run."
                            ),
                        }
                    )
        if total_run_count > 0 and (run2_count * 100) > (night_keep_run2_max_pct * total_run_count):
            hard_constraint_violations_count += 1
            violations.append(
                {
                    "severity": "ERROR",
                    "nurseId": nurse_id,
                    "date": "",
                    "rule": "NIGHT_KEEP_RUN2_CAP_HARD",
                    "message": (
                        f"NIGHT_KEEP run2 ratio {run2_count}/{total_run_count} exceeds cap {night_keep_run2_max_pct}%."
                    ),
                }
            )

    for d_idx, day_key in enumerate(date_keys):
        charting_total = per_day_totals[day_key]["charting_night_total"]
        acting_total = per_day_totals[day_key]["acting_night_total"]
        total_night = per_day_totals[day_key]["night_total"]
        if enable_charting_night_range and (charting_total < charting_min or charting_total > charting_max):
            hard_constraint_violations_count += 1
            violations.append(
                {
                    "severity": "ERROR",
                    "nurseId": "",
                    "date": day_key,
                    "rule": "CHARTING_RANGE_HARD",
                    "message": f"Charting total {charting_total} is outside [{charting_min}, {charting_max}].",
                }
            )
        if enable_acting_night_range and (acting_total < acting_min or acting_total > acting_max):
            hard_constraint_violations_count += 1
            violations.append(
                {
                    "severity": "ERROR",
                    "nurseId": "",
                    "date": day_key,
                    "rule": "ACTING_RANGE_HARD",
                    "message": f"Acting total {acting_total} is outside [{acting_min}, {acting_max}].",
                }
            )
        day_required = day_total_required_bounds[d_idx]
        day_upper = day_total_upper_bounds[d_idx]
        if total_night < day_required or total_night > day_upper:
            hard_constraint_violations_count += 1
            violations.append(
                {
                    "severity": "ERROR",
                    "nurseId": "",
                    "date": day_key,
                    "rule": "TOTAL_RANGE_HARD",
                    "message": f"Night total {total_night} is outside [{day_required}, {day_upper}].",
                }
            )
        if enable_team_nursing:
            for team_code in TEAM_CORE_CODES:
                team_indices = core_team_indices[team_code]
                if not team_indices:
                    continue
                team_count = sum(assignment_binary[n_idx][d_idx] for n_idx in team_indices)
                if team_count < 1:
                    hard_constraint_violations_count += 1
                    violations.append(
                        {
                            "severity": "ERROR",
                            "nurseId": "",
                            "date": day_key,
                            "rule": "TEAM_COVERAGE_HARD",
                            "message": f"{team_code} has no assigned night nurse.",
                        }
                    )

    # Extra boundary-aware gap validation (prev3 -> month) for visibility.
    boundary_gap_violations = 0
    if gap_days > 0:
        for n_idx, nurse_id in enumerate(nurse_ids):
            if locked_has_full_row[n_idx]:
                continue
            if exempt_night_keep_from_run_gap and nurse_groups[n_idx] == GROUP_NIGHT_KEEP:
                continue
            runs: List[Tuple[int, int]] = []
            run_start = -1
            ext_binary = parsed_boundary[nurse_id] + assignment_binary[n_idx]
            for ext_idx, ext_val in enumerate(ext_binary):
                is_night = ext_val == 1
                if is_night and run_start < 0:
                    run_start = ext_idx
                if not is_night and run_start >= 0:
                    runs.append((run_start, ext_idx - 1))
                    run_start = -1
            if run_start >= 0:
                runs.append((run_start, len(ext_binary) - 1))
            for r_idx in range(len(runs) - 1):
                prev_end = runs[r_idx][1]
                next_start = runs[r_idx + 1][0]
                if prev_end >= 3 or next_start < 3:
                    continue
                off_days_between = next_start - prev_end - 1
                if off_days_between < gap_days:
                    boundary_gap_violations += 1
                    next_month_idx = next_start - 3
                    violation_date = date_keys[next_month_idx] if 0 <= next_month_idx < day_count else ""
                    violations.append(
                        {
                            "severity": "ERROR",
                            "nurseId": nurse_id,
                            "date": violation_date,
                            "rule": "RUN_GAP_HARD",
                            "message": (
                                f"Gap violation: only {off_days_between} off-day(s) between runs "
                                f"(required >= {gap_days}). Previous run ended in boundary(prev3)."
                            ),
                        }
                    )
            extra_offset = parsed_prev_last_night_offsets.get(nurse_id)
            if extra_offset is not None and extra_offset <= -4:
                first_start = -1
                for d_idx in range(day_count):
                    if assignment_binary[n_idx][d_idx] != 1:
                        continue
                    if d_idx == 0 or assignment_binary[n_idx][d_idx - 1] == 0:
                        first_start = d_idx
                        break
                if first_start >= 0:
                    off_days_between = first_start - extra_offset - 1
                    if off_days_between < gap_days:
                        boundary_gap_violations += 1
                        violation_date = date_keys[first_start] if first_start < day_count else ""
                        violations.append(
                            {
                                "severity": "ERROR",
                                "nurseId": nurse_id,
                                "date": violation_date,
                                "rule": "RUN_GAP_HARD",
                                "message": (
                                    f"Gap violation: only {off_days_between} off-day(s) between runs "
                                    f"(required >= {gap_days}). Previous month last-night day is {extra_offset}."
                                ),
                            }
                        )
        gap_violations_count += boundary_gap_violations

    pipeline_score = compute_schedule_score(
        assignment_binary,
        penalty_3=penalty_3,
        penalty_4=penalty_4,
        hard_violations=hard_constraint_violations_count,
        nurse_ids=nurse_ids,
    )

    soft_lock_changed_slots = 0
    soft_lock_changed_by_nurse: Dict[str, int] = {}
    soft_lock_changed_details: List[Dict[str, Any]] = []
    if soft_lock_nurse_indices:
        for n_idx in sorted(soft_lock_nurse_indices):
            nurse_id = nurse_ids[n_idx]
            changed_count = 0
            for d_idx, day_key in enumerate(date_keys):
                if not soft_lock_cell[n_idx][d_idx]:
                    continue
                locked_value = locked_night_values[n_idx][d_idx]
                if locked_value == -1:
                    continue
                current_value = assignment_binary[n_idx][d_idx]
                if current_value == locked_value:
                    continue
                changed_count += 1
                soft_lock_changed_slots += 1
                if len(soft_lock_changed_details) < 40:
                    soft_lock_changed_details.append(
                        {
                            "nurse_id": nurse_id,
                            "date": day_key,
                            "from": "N" if locked_value == 1 else "",
                            "to": "N" if current_value == 1 else "",
                        }
                    )
            if changed_count > 0:
                soft_lock_changed_by_nurse[nurse_id] = changed_count

    if soft_lock_changed_slots > 0:
        violations.append(
            {
                "severity": "INFO",
                "nurseId": "",
                "date": "",
                "rule": "STAGE_SOFT_LOCK",
                "message": (
                    f"단계 Soft-Lock 조정: {soft_lock_changed_slots}칸 변경 "
                    f"(간호사 {len(soft_lock_changed_by_nurse)}명, 상한 {stage_soft_lock_max_changes}칸)"
                ),
            }
        )

    diagnostics.update(
        {
            "solver_status_name": solver.StatusName(solve_status),
            "objective_value": solver.ObjectiveValue(),
            "run_counts": {
                "run1": solver.Value(run1_total),
                "run2": solver.Value(run2_total),
                "run3": solver.Value(run3_total),
                "total_runs": solver.Value(total_runs),
            },
            "run_target_pct": {
                "run1": target_run1_pct,
                "run2": target_run2_pct,
                "run3": target_run3_pct,
                "run4": target_run4_pct,
            },
            "deviation": {"dev2": solver.Value(dev2), "dev3": solver.Value(dev3)},
            "weights_effective": {
                "run1": weight_run1,
                "dev2": weight_dev2,
                "dev3": weight_dev3_effective,
                "fair": weight_fair,
                "exact6_pattern": weight_exact6_pattern_effective,
                "penalty_3": penalty_3,
                "penalty_4": penalty_4,
                "night_keep_run2_pref": weight_night_keep_run2_pref,
            },
            "night_keep_run_pref": {
                "target_run2_pct": target_night_keep_run2_pct,
                "max_run2_pct_hard": night_keep_run2_max_pct,
                "run2": solver.Value(night_keep_run2_total),
                "run3": solver.Value(night_keep_run3_total),
                "total_runs": solver.Value(night_keep_total_runs),
                "deviation": solver.Value(night_keep_run2_dev),
                "hard_rest_days_after_run_end": night_keep_min_rest_days,
            },
            "exact6_run_pattern": {
                "mode": (
                    "hard_even_odd_pattern"
                    if strict_even_odd_run_pattern_hard
                    else ("soft_even_odd_preference" if strict_even_odd_run_pattern else "soft_preference")
                ),
                "targeted_count": exact6_run2x3_target_count,
                "hard_enforced_for_exact6": enforce_exact6_run2x3_hard,
                "hard_targeted_count": exact6_run2x3_hard_target_count,
                "deviation_total": solver.Value(exact6_pattern_deviation),
                "deviation_detail": {
                    "run1_total": solver.Value(exact6_run1_total),
                    "run3_total": solver.Value(exact6_run3_total),
                    "run2_target_abs_total": solver.Value(exact6_run2_dev_total),
                },
                "deviation_coefficients": {
                    "run1": exact6_run1_multiplier,
                    "run3": exact6_run3_multiplier,
                    "run2_target_abs": exact6_run2_dev_multiplier,
                },
                "rule": "for min=max=6 (non-NIGHT_KEEP): prefer run1=0, run3=0, run2=3",
            },
            "strict_even_odd_run_pattern": {
                "enabled": strict_even_odd_run_pattern,
                "hard_enforced": strict_even_odd_run_pattern_hard,
                "run1_zero_hard_enforced": enforce_run1_zero_hard,
                "run4_zero_hard_enforced": enforce_run4_zero_hard,
                "targeted_count": strict_pattern_nurse_count,
                "warning_count": strict_even_odd_pattern_warnings_count,
                "soft_targeted_count": strict_even_odd_soft_target_count,
                "soft_deviation_total": solver.Value(strict_even_odd_soft_deviation),
                "soft_weight": weight_strict_even_odd_soft,
                "rule": "run2=100 & run3=0 => even nights: all 2-runs, odd nights: one 3-run + remaining 2-runs",
            },
            "exact5_run_pattern": {
                "hard_enforced": True,
                "targeted_count": exact5_pattern_hard_target_count,
                "rule": "for min=max=5 (non-NIGHT_KEEP): enforce run2=1 and run3=1",
            },
            "stage_targeting": {
                "enabled": bool(stage_daily_target_by_idx) and stage_daily_target_weight > 0,
                "days": len(stage_daily_target_by_idx),
                "hard_target_days": len(stage_daily_hard_target_by_idx),
                "hard_min_days": len(stage_daily_hard_min_by_idx),
                "hard_max_days": len(stage_daily_hard_max_by_idx),
                "weight": stage_daily_target_weight,
                "total_deviation": solver.Value(stage_total_deviation),
            },
            "fairness": {"max_night": solver.Value(max_night), "min_night": solver.Value(min_night)},
            "run_gap_days_setting": gap_days,
            "run_gap_violations": gap_violations_count,
            "exact6_pattern_warnings": exact6_pattern_warnings_count,
            "hard_constraint_violations": hard_constraint_violations_count,
            "consecutive_summary": {
                "run1_warning_count": run1_warning_count,
                "run3_count": len(run3_segments),
                "run3_nurse_count": len(run3_by_nurse),
                "run3_top5": [{"nurse_id": nurse_id, "count": count} for nurse_id, count in run3_top5],
                "run4plus_count": len(run4plus_segments),
                "debug_mode": debug_violation_logs,
            },
            "repair_summary": {
                "enabled": repair_enabled and repair_iters > 0,
                "iters": repair_iters,
                "attempted_moves": repair_attempted_moves,
                "applied_moves": repair_applied_moves,
                "initial_run_penalty": repair_initial_score.get("run_penalty", 0),
                "final_run_penalty": pipeline_score.get("run_penalty", 0),
            },
            "stage_soft_lock_summary": {
                "enabled": bool(soft_lock_nurse_indices),
                "team_codes": sorted(stage_soft_lock_team_codes),
                "nurse_count": len(soft_lock_nurse_indices),
                "max_changes": stage_soft_lock_max_changes,
                "count_delta": stage_soft_lock_count_delta,
                "penalty": stage_soft_lock_penalty,
                "changes": soft_lock_changed_slots,
                "changed_nurse_count": len(soft_lock_changed_by_nurse),
                "changed_by_nurse_top10": [
                    {"nurse_id": nurse_id, "count": count}
                    for nurse_id, count in sorted(
                        soft_lock_changed_by_nurse.items(), key=lambda item: (-item[1], item[0])
                    )[:10]
                ],
                "sample_changes": soft_lock_changed_details,
            },
            "pipeline_score": pipeline_score,
            "solver_settings": {
                "max_time_seconds": solver_max_time_seconds,
                "workers": solver_workers,
                "stop_after_first_solution": solver_stop_after_first_solution,
                "random_seed": solver_random_seed,
                "randomize_search": solver_randomize_search,
                "log_search_progress": solver_log_search_progress,
                "run3_gate_probability": run3_gate_probability,
                "run3_gate_windows": run3_gate_windows,
                "repair_iters": repair_iters,
            },
        }
    )

    return {
        "status": status_text,
        "assignments": assignments,
        "derived_rest": derived_rest,
        "totals": {"perDay": per_day_totals, "perNurse": per_nurse_totals},
        "violations": violations,
        "diagnostics": diagnostics,
    }


def _result_rank_for_best_of(result: Dict[str, Any]) -> Tuple[int, int, int, float, float]:
    status = str(result.get("status", "INFEASIBLE")).upper()
    status_rank = 3
    if status == "OPTIMAL":
        status_rank = 0
    elif status == "FEASIBLE":
        status_rank = 1
    elif status == "UNKNOWN":
        status_rank = 2

    diagnostics = result.get("diagnostics", {})
    if not isinstance(diagnostics, dict):
        diagnostics = {}
    hard_violations = normalize_int(diagnostics.get("hard_constraint_violations"), 1_000_000, min_value=0)
    pipeline_score = diagnostics.get("pipeline_score", {})
    total_penalty = (
        float(pipeline_score.get("total_penalty", float("inf")))
        if isinstance(pipeline_score, dict)
        else float("inf")
    )
    run3_ratio = (
        float(pipeline_score.get("run3_ratio", 1.0))
        if isinstance(pipeline_score, dict)
        else 1.0
    )
    hard_ok_rank = 0 if hard_violations == 0 else 1
    return (status_rank, hard_ok_rank, hard_violations, total_penalty, run3_ratio)


def _run_best_of_pipeline(payload: Dict[str, Any], tries_override: int | None = None) -> Dict[str, Any]:
    settings = payload.get("settings", {}) or {}
    is_stage_mode = bool(str(payload.get("stageTeamCode", "")).strip())
    profile = resolve_pipeline_profile(settings, is_stage_mode=is_stage_mode)
    tries = normalize_int(tries_override, int(profile["tries"]), min_value=1)

    # Stage A should stay fast across retries.
    solver_seconds_raw = normalize_float(settings.get("solver_max_time_seconds"), 20.0, min_value=1.0, max_value=120.0)
    stage_a_solver_seconds = normalize_float(
        settings.get("stage_a_solver_seconds"),
        3.0 if not is_stage_mode else solver_seconds_raw,
        min_value=1.0,
        max_value=30.0,
    )
    if tries > 1:
        solver_seconds_effective = min(solver_seconds_raw, stage_a_solver_seconds)
    else:
        solver_seconds_effective = solver_seconds_raw
    pipeline_time_budget_seconds = normalize_float(
        settings.get("pipeline_time_budget_seconds"),
        24.0 if not is_stage_mode else 10.0,
        min_value=3.0,
        max_value=300.0,
    )
    max_tries_by_budget = max(1, int(pipeline_time_budget_seconds / max(1.0, solver_seconds_effective)))
    tries = max(1, min(tries, max_tries_by_budget))

    base_seed = normalize_int(settings.get("solver_random_seed"), 0, min_value=0)
    if base_seed <= 0:
        base_seed = int(datetime.now().timestamp()) % 1_000_000_000

    best_result: Dict[str, Any] | None = None
    best_rank: Tuple[int, int, int, float, float] | None = None
    early_stop_ratio = normalize_float(settings.get("run3_target_ratio"), 0.10, min_value=0.0, max_value=1.0)
    if str(settings.get("pipeline_preset", DEFAULT_PIPELINE_PRESET)).strip().upper() == "STRICT":
        early_stop_ratio = min(early_stop_ratio, 0.05)

    for attempt in range(1, tries + 1):
        try_payload = deepcopy(payload)
        try_settings = dict(settings)
        try_settings["solver_max_time_seconds"] = solver_seconds_effective
        try_settings["run3_gate_probability"] = float(profile["gate_p"])
        try_settings["repair_iters"] = int(profile["repair_iters"])
        try_settings["penalty_3"] = int(profile["penalty_3"])
        try_settings["penalty_4"] = int(profile["penalty_4"])
        try_settings["solver_random_seed"] = (base_seed + attempt * 7919) % 1_000_000_000
        try_payload["settings"] = try_settings

        candidate = _generate_night_schedule_once(try_payload)
        rank = _result_rank_for_best_of(candidate)
        if best_result is None or rank < best_rank:
            best_result = candidate
            best_rank = rank

        if rank[0] <= 1 and rank[1] == 0 and rank[4] <= early_stop_ratio:
            break

    if best_result is None:
        best_result = _generate_night_schedule_once(payload)
    diagnostics = best_result.get("diagnostics", {})
    if isinstance(diagnostics, dict):
        diagnostics["pipeline_profile"] = {
            "preset": str(settings.get("pipeline_preset", DEFAULT_PIPELINE_PRESET)).strip().upper(),
            "tries_requested": tries,
            "time_budget_seconds": pipeline_time_budget_seconds,
            "max_tries_by_budget": max_tries_by_budget,
            "solver_seconds_effective": solver_seconds_effective,
            "gate_p": float(profile["gate_p"]),
            "repair_iters": int(profile["repair_iters"]),
            "penalty_3": int(profile["penalty_3"]),
            "penalty_4": int(profile["penalty_4"]),
        }
        best_result["diagnostics"] = diagnostics
    return best_result


def generate_night_schedule(payload: Dict[str, Any]) -> Dict[str, Any]:
    settings = payload.get("settings", {}) or {}
    pipeline_profile = resolve_pipeline_profile(settings, is_stage_mode=bool(str(payload.get("stageTeamCode", "")).strip()))
    tries = normalize_int(settings.get("pipeline_tries"), int(pipeline_profile["tries"]), min_value=1)
    result = _run_best_of_pipeline(payload, tries_override=tries)
    if result.get("status") != "INFEASIBLE":
        return result

    auto_relax_on_infeasible = normalize_bool(settings.get("auto_relax_on_infeasible"), False)
    if not auto_relax_on_infeasible:
        return result

    relax_candidates: List[Tuple[str, Dict[str, Any]]] = []
    min_nights = normalize_int(settings.get("min_nights"), 8, min_value=0)
    for target_min in (4, 3, 2, 1, 0):
        if min_nights > target_min:
            relax_candidates.append((f"reduce_min_nights_to_{target_min}", {"min_nights": target_min}))

    if normalize_bool(settings.get("forbid_night_before_requested_off"), True):
        relax_candidates.append(
            ("disable_forbid_night_before_requested_off", {"forbid_night_before_requested_off": False})
        )
    if normalize_bool(settings.get("forbid_night_before_fixed_event"), True):
        relax_candidates.append(
            ("disable_forbid_night_before_fixed_event", {"forbid_night_before_fixed_event": False})
        )
    if normalize_bool(settings.get("enable_charting_night_range"), True):
        relax_candidates.append(("disable_enable_charting_night_range", {"enable_charting_night_range": False}))
    if normalize_bool(settings.get("enable_acting_night_range"), True):
        relax_candidates.append(("disable_enable_acting_night_range", {"enable_acting_night_range": False}))
    if normalize_bool(settings.get("enable_sunday_holiday_night_max"), False):
        relax_candidates.append(
            ("disable_enable_sunday_holiday_night_max", {"enable_sunday_holiday_night_max": False})
        )

    if not relax_candidates:
        return result

    tried_steps: List[Dict[str, Any]] = []
    current_settings = dict(settings)
    cumulative_overrides: Dict[str, Any] = {}
    relax_tries = max(1, min(tries, 12))
    best_relaxed_result: Dict[str, Any] | None = None
    best_relaxed_rank: Tuple[int, int, int, float, float] | None = None

    for step_name, overrides in relax_candidates:
        try_payload = deepcopy(payload)
        current_settings = {**current_settings, **overrides}
        cumulative_overrides = {**cumulative_overrides, **overrides}
        try_payload["settings"] = current_settings
        candidate = _run_best_of_pipeline(try_payload, tries_override=relax_tries)
        tried_steps.append(
            {
                "step": step_name,
                "overrides": overrides,
                "cumulative_overrides": dict(cumulative_overrides),
                "status": candidate.get("status", "INFEASIBLE"),
            }
        )

        cand_rank = _result_rank_for_best_of(candidate)
        if best_relaxed_result is None or cand_rank < best_relaxed_rank:
            best_relaxed_result = candidate
            best_relaxed_rank = cand_rank

        if candidate.get("status") in {"OPTIMAL", "FEASIBLE"} and cand_rank[1] == 0:
            diagnostics = candidate.get("diagnostics", {})
            if not isinstance(diagnostics, dict):
                diagnostics = {}
            diagnostics["auto_relax"] = {
                "applied": True,
                "steps_tried": tried_steps,
                "applied_step": step_name,
                "applied_overrides": dict(cumulative_overrides),
                "mode": "cumulative",
            }
            candidate["diagnostics"] = diagnostics

            violations = candidate.get("violations")
            if isinstance(violations, list):
                violations.append(
                    {
                        "severity": "INFO",
                        "nurseId": "",
                        "date": "",
                        "rule": "AUTO_RELAX",
                        "message": f"자동 완화 적용: {step_name}",
                    }
                )
            return candidate

    if best_relaxed_result is not None:
        result = best_relaxed_result

    diagnostics = result.get("diagnostics", {})
    if isinstance(diagnostics, dict):
        diagnostics["auto_relax"] = {
            "applied": False,
            "steps_tried": tried_steps,
        }
        suggestions = diagnostics.get("suggestions")
        if isinstance(suggestions, list):
            suggestions.append(
                "자동 완화(토글/min_nights 하향)를 시도했지만 여전히 불가능합니다. 일자별 최소 인원 또는 차단 요청을 줄여 보세요."
            )
            run_target = current_settings.get("run_distribution_target", {}) if isinstance(current_settings, dict) else {}
            run2_target = normalize_int(run_target.get("run2"), 0, min_value=0) if isinstance(run_target, dict) else 0
            run3_target = normalize_int(run_target.get("run3"), 0, min_value=0) if isinstance(run_target, dict) else 0
            if run2_target >= 100 and run3_target == 0:
                suggestions.append(
                    "run2=100%는 매우 강한 소프트 목표로 적용됩니다. 반복 실패 시 run2/run3 비율을 완화해 보세요."
                )
            diagnostics["suggestions"] = list(dict.fromkeys(suggestions))
    result["diagnostics"] = diagnostics
    return result
