"use client";

import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import { getDateKeys, getWeekdayKoByDateKey } from "@/lib/date";
import { getHolidayMetaByDateKey } from "@/lib/holiday";
import { applySettingsDefaults, getDayRequest, isDayOnlyNurse, nurseTeamLabel, requestBadge } from "@/lib/sample";
import {
  loadNurses,
  loadOriginalSavedScheduleSnapshot,
  loadRequests,
  loadSavedScheduleSnapshot,
  loadSettings,
  saveSavedScheduleSnapshot
} from "@/lib/storage";
import {
  GenerateResponse,
  NightSettings,
  Nurse,
  PerDayTotal,
  PerNurseTotal,
  RequestsMap,
  SavedScheduleSnapshot
} from "@/lib/types";

type EditableCode = "" | "N" | "OF";
type EditableGrid = Record<string, Record<string, EditableCode>>;

type EditableTotals = {
  perDay: Record<string, PerDayTotal>;
  perNurse: Record<string, PerNurseTotal>;
};

type CellPicker = {
  nurseId: string;
  dayKey: string;
  top: number;
  left: number;
};

function groupLabel(group: Nurse["group"]): string {
  if (group === "CHARTING") return "차팅";
  if (group === "ACTING") return "액팅";
  if (group === "DAY_KEEP") return "주간킵";
  return "나이트킵";
}

function nurseSubtitle(nurse: Nurse): string {
  return `${nurseTeamLabel(nurse.team)} ${groupLabel(nurse.group)}`;
}

function formatNurseNo(index: number): string {
  return String(index + 1).padStart(2, "0");
}

function isOffLikeRequest(requestedOff: boolean, requestCode: string): boolean {
  return requestedOff || requestCode === "OFF" || requestCode === "H";
}

function createEmptyEditableGrid(nurseIds: string[], dateKeys: string[]): EditableGrid {
  const grid: EditableGrid = {};
  for (const nurseId of nurseIds) {
    grid[nurseId] = {};
    for (const dayKey of dateKeys) {
      grid[nurseId][dayKey] = "";
    }
  }
  return grid;
}

function buildEditableGridFromSnapshot(
  snapshot: SavedScheduleSnapshot,
  nurseIds: string[],
  dateKeys: string[]
): EditableGrid {
  const grid = createEmptyEditableGrid(nurseIds, dateKeys);
  for (const nurseId of nurseIds) {
    for (const dayKey of dateKeys) {
      if (snapshot.result.assignments?.[nurseId]?.[dayKey] === "N") {
        grid[nurseId][dayKey] = "N";
      } else if (snapshot.result.derived_rest?.[nurseId]?.[dayKey] === "OF") {
        grid[nurseId][dayKey] = "OF";
      }
    }
  }
  return grid;
}

function gridToAssignments(grid: EditableGrid, nurseIds: string[], dateKeys: string[]): Record<string, Record<string, string>> {
  const assignments: Record<string, Record<string, string>> = {};
  for (const nurseId of nurseIds) {
    assignments[nurseId] = {};
    for (const dayKey of dateKeys) {
      assignments[nurseId][dayKey] = grid[nurseId]?.[dayKey] === "N" ? "N" : "";
    }
  }
  return assignments;
}

function gridToDerivedRest(grid: EditableGrid, nurseIds: string[], dateKeys: string[]): Record<string, Record<string, string>> {
  const derivedRest: Record<string, Record<string, string>> = {};
  for (const nurseId of nurseIds) {
    derivedRest[nurseId] = {};
    for (const dayKey of dateKeys) {
      derivedRest[nurseId][dayKey] = grid[nurseId]?.[dayKey] === "OF" ? "OF" : "";
    }
  }
  return derivedRest;
}

function buildLockedAssignmentsFromAssignments(
  assignments: Record<string, Record<string, string>>,
  nurseIds: string[],
  dateKeys: string[]
): Record<string, Record<string, string>> {
  const locked: Record<string, Record<string, string>> = {};
  for (const nurseId of nurseIds) {
    const row: Record<string, string> = {};
    for (const dayKey of dateKeys) {
      if (assignments[nurseId]?.[dayKey] === "N") {
        row[dayKey] = "N";
      }
    }
    locked[nurseId] = row;
  }
  return locked;
}

function computeEditedTotals(
  nurses: Nurse[],
  dateKeys: string[],
  requests: RequestsMap,
  settings: NightSettings,
  editableGrid: EditableGrid
): EditableTotals {
  const dayCount = dateKeys.length;

  const perDay: Record<string, PerDayTotal> = {};
  for (const dayKey of dateKeys) {
    perDay[dayKey] = {
      night_total: 0,
      charting_night_total: 0,
      acting_night_total: 0,
      requested_off_total: 0
    };
  }

  const perNurse: Record<string, PerNurseTotal> = {};

  for (const nurse of nurses) {
    const nurseId = nurse.id;
    const offQuota =
      nurse.group === "NIGHT_KEEP"
        ? Math.max(0, Number(settings.night_keep_off_quota_per_nurse ?? 0))
        : Math.max(0, Number(settings.off_quota_per_nurse ?? 0));

    let requestedOffCount = 0;
    let fixedEventCount = 0;
    let leaveOtherDays = 0;
    let publicDutyDays = 0;
    let educationDays = 0;
    let halfDays = 0;

    for (const dayKey of dateKeys) {
      const req = getDayRequest(requests, nurseId, dayKey);
      const reqCode = String(req.request_code ?? "").trim().toUpperCase();
      if (isOffLikeRequest(Boolean(req.requested_off), reqCode)) {
        requestedOffCount += 1;
      }

      const fixed = String(req.fixed_event ?? "NONE").toUpperCase();
      if (fixed !== "NONE") {
        fixedEventCount += 1;
      }
      if (fixed === "LEAVE_V" || fixed === "LEAVE_MU") leaveOtherDays += 1;
      if (fixed === "PUBLIC_DUTY") publicDutyDays += 1;
      if (fixed === "EDUCATION") educationDays += 1;
      if (fixed === "HALF_DAY") halfDays += 1;
    }

    const remainingWorkDays =
      dayCount - offQuota - leaveOtherDays - publicDutyDays - educationDays - halfDays;

    perNurse[nurseId] = {
      n_count: 0,
      of_reserved_count: 0,
      requested_off_count: requestedOffCount,
      fixed_event_count: fixedEventCount,
      remaining_work_days: Math.max(0, remainingWorkDays)
    };
  }

  for (let dIdx = 0; dIdx < dayCount; dIdx += 1) {
    const dayKey = dateKeys[dIdx];
    for (const nurse of nurses) {
      const nurseId = nurse.id;
      const code = editableGrid[nurseId]?.[dayKey] ?? "";
      if (code === "N") {
        perDay[dayKey].night_total += 1;
        perNurse[nurseId].n_count += 1;
        if (nurse.group === "CHARTING") perDay[dayKey].charting_night_total += 1;
        if (nurse.group === "ACTING") perDay[dayKey].acting_night_total += 1;
      }

      const req = getDayRequest(requests, nurseId, dayKey);
      const reqCode = String(req.request_code ?? "").trim().toUpperCase();
      if (isOffLikeRequest(Boolean(req.requested_off), reqCode)) {
        perDay[dayKey].requested_off_total += 1;
      }
    }
  }

  for (const nurse of nurses) {
    const nurseId = nurse.id;
    let ofReservedCount = 0;
    for (const dayKey of dateKeys) {
      const code = editableGrid[nurseId]?.[dayKey] ?? "";
      const req = getDayRequest(requests, nurseId, dayKey);
      const reqCode = String(req.request_code ?? "").trim().toUpperCase();
      if (code === "OF" || isOffLikeRequest(Boolean(req.requested_off), reqCode)) {
        ofReservedCount += 1;
      }
    }
    perNurse[nurseId].of_reserved_count = ofReservedCount;
  }

  return { perDay, perNurse };
}

export default function NightEditPage() {
  const [savedSchedule, setSavedSchedule] = useState<SavedScheduleSnapshot | null>(null);
  const [originalSchedule, setOriginalSchedule] = useState<SavedScheduleSnapshot | null>(null);
  const [nurses, setNurses] = useState<Nurse[]>([]);
  const [requests, setRequests] = useState<RequestsMap>({});
  const [settings, setSettings] = useState<NightSettings>(applySettingsDefaults(null));
  const [editableGrid, setEditableGrid] = useState<EditableGrid>({});
  const [picker, setPicker] = useState<CellPicker | null>(null);
  const [notice, setNotice] = useState<string>("");
  const [error, setError] = useState<string>("");
  const pickerRef = useRef<HTMLDivElement | null>(null);

  const dateKeys = useMemo(() => {
    if (!savedSchedule) return [];
    return getDateKeys(savedSchedule.year, savedSchedule.month);
  }, [savedSchedule]);

  const loadAll = () => {
    const snapshot = loadSavedScheduleSnapshot();
    const originalSnapshot = loadOriginalSavedScheduleSnapshot() ?? snapshot;
    const loadedNurses = loadNurses() ?? [];
    const loadedRequests = loadRequests() ?? {};
    const loadedSettings = applySettingsDefaults(loadSettings());

    setSavedSchedule(snapshot);
    setOriginalSchedule(originalSnapshot);
    setNurses(loadedNurses);
    setRequests(loadedRequests);
    setSettings(loadedSettings);
    setNotice("");
    setError("");
    setPicker(null);

    if (snapshot) {
      const nurseIds = loadedNurses.map((nurse) => nurse.id);
      const monthDateKeys = getDateKeys(snapshot.year, snapshot.month);
      setEditableGrid(buildEditableGridFromSnapshot(snapshot, nurseIds, monthDateKeys));
    } else {
      setEditableGrid({});
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  useEffect(() => {
    if (!picker) return;
    const closeOnOutside = (event: globalThis.MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setPicker(null);
      }
    };
    const closeOnEsc = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPicker(null);
      }
    };
    window.addEventListener("mousedown", closeOnOutside);
    window.addEventListener("keydown", closeOnEsc);
    return () => {
      window.removeEventListener("mousedown", closeOnOutside);
      window.removeEventListener("keydown", closeOnEsc);
    };
  }, [picker]);

  const dayNumbers = useMemo(() => dateKeys.map((dayKey) => Number(dayKey.slice(8, 10))), [dateKeys]);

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

  const editableTotals = useMemo(() => {
    if (!savedSchedule || nurses.length === 0 || dateKeys.length === 0) {
      return null;
    }
    return computeEditedTotals(nurses, dateKeys, requests, settings, editableGrid);
  }, [savedSchedule, nurses, dateKeys, requests, settings, editableGrid]);

  const NO_COL_WIDTH = 48;
  const NAME_COL_WIDTH = 128;
  const DAY_COL_WIDTH = 48;
  const COUNT_COL_WIDTH = 40;
  const REMAIN_COL_WIDTH = 64;
  const tableTotalWidth = useMemo(
    () => NO_COL_WIDTH + NAME_COL_WIDTH + dateKeys.length * DAY_COL_WIDTH + COUNT_COL_WIDTH * 3 + REMAIN_COL_WIDTH,
    [dateKeys.length]
  );
  const fiveRowDividerClass = (rowIndex: number) =>
    (rowIndex + 1) % 5 === 0 ? "border-b-2 border-b-slate-300" : "";

  const canEditCell = (nurse: Nurse, dayKey: string): boolean => {
    if (!nurse.can_night || isDayOnlyNurse(nurse)) return false;
    const req = getDayRequest(requests, nurse.id, dayKey);
    const reqCode = String(req.request_code ?? "").trim().toUpperCase();
    if (String(req.fixed_event ?? "NONE").toUpperCase() !== "NONE") return false;
    if (isOffLikeRequest(Boolean(req.requested_off), reqCode)) return false;
    return true;
  };

  const openPicker = (event: ReactMouseEvent<HTMLTableCellElement>, nurse: Nurse, dayKey: string) => {
    if (!canEditCell(nurse, dayKey)) {
      setPicker(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const popupWidth = 128;
    const popupHeight = 128;
    const nextLeft = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
    const nextTop = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - popupHeight - 8));
    setPicker({ nurseId: nurse.id, dayKey, left: nextLeft, top: nextTop });
  };

  const applyCellCode = (nurseId: string, dayKey: string, code: EditableCode) => {
    setEditableGrid((prev) => {
      const row = { ...(prev[nurseId] ?? {}) };
      row[dayKey] = code;
      return { ...prev, [nurseId]: row };
    });
    setPicker(null);
  };

  const saveEdits = () => {
    if (!savedSchedule || !editableTotals) {
      setError("저장할 근무 데이터가 없습니다.");
      setNotice("");
      return;
    }

    const nurseIds = nurses.map((nurse) => nurse.id);
    const assignments = gridToAssignments(editableGrid, nurseIds, dateKeys);
    const derivedRest = gridToDerivedRest(editableGrid, nurseIds, dateKeys);

    const updatedResult: GenerateResponse = {
      ...savedSchedule.result,
      assignments,
      derived_rest: derivedRest,
      totals: editableTotals,
      violations: [],
      diagnostics: {
        ...savedSchedule.result.diagnostics,
        manual_edit: true,
        manual_edit_updated_at: new Date().toISOString()
      }
    };

    const updatedSnapshot: SavedScheduleSnapshot = {
      ...savedSchedule,
      result: updatedResult,
      lockedAssignments: buildLockedAssignmentsFromAssignments(assignments, nurseIds, dateKeys),
      savedAt: new Date().toISOString()
    };

    saveSavedScheduleSnapshot(updatedSnapshot);
    setSavedSchedule(updatedSnapshot);
    setNotice("수정 저장 완료. 합계/카운터도 수정값으로 반영되었습니다.");
    setError("");
  };

  const reloadOriginalData = () => {
    const baseSnapshot = originalSchedule ?? loadOriginalSavedScheduleSnapshot() ?? loadSavedScheduleSnapshot();
    if (!baseSnapshot) {
      setError("원본 근무 데이터가 없습니다.");
      setNotice("");
      return;
    }
    const nurseIds = nurses.map((nurse) => nurse.id);
    const monthDateKeys = getDateKeys(baseSnapshot.year, baseSnapshot.month);
    setSavedSchedule(baseSnapshot);
    setEditableGrid(buildEditableGridFromSnapshot(baseSnapshot, nurseIds, monthDateKeys));
    setPicker(null);
    setNotice("원본 데이터로 다시 불러왔습니다.");
    setError("");
  };

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold">나이트근무 수정</h2>
          <div className="flex items-center gap-2">
            <button
              className="rounded bg-indigo-700 px-3 py-1.5 text-xs font-semibold text-white disabled:bg-slate-400"
              onClick={saveEdits}
              type="button"
              disabled={!savedSchedule || !editableTotals}
            >
              수정 저장
            </button>
            <button
              className="rounded bg-slate-700 px-3 py-1.5 text-xs font-semibold text-white"
              onClick={reloadOriginalData}
              type="button"
            >
              다시 불러오기
            </button>
          </div>
        </div>
        {savedSchedule ? (
          <p className="text-xs text-slate-600">
            저장 기준: {savedSchedule.year}-{String(savedSchedule.month).padStart(2, "0")} /{" "}
            {new Date(savedSchedule.savedAt).toLocaleString("ko-KR")}
          </p>
        ) : (
          <p className="text-xs text-slate-600">저장된 근무가 없습니다. 스케줄 생성 화면에서 먼저 근무 저장을 눌러주세요.</p>
        )}
        <p className="mt-1 text-xs text-slate-600">셀 클릭 시 (빈칸 / N / OF) 목록이 열립니다.</p>
        {notice ? <p className="mt-2 text-xs font-semibold text-emerald-700">{notice}</p> : null}
        {error ? <p className="mt-2 text-xs font-semibold text-rose-700">{error}</p> : null}
      </section>

      {savedSchedule && editableTotals ? (
        <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
          <h2 className="mb-2 text-sm font-bold">
            나이트 스케줄 결과 ({savedSchedule.year}-{String(savedSchedule.month).padStart(2, "0")})
          </h2>
          <p className="mb-2 text-xs text-slate-600">표시: N, OF / 배지: R(요청), H/V/무/T/P(고정 이벤트)</p>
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
              </colgroup>
              <thead className="sticky top-0">
                <tr>
                  <th
                    className="sticky left-0 z-30 border bg-slate-100 px-2 py-1 text-center"
                    style={{ width: NO_COL_WIDTH }}
                    rowSpan={2}
                  >
                    NO.
                  </th>
                  <th
                    className="sticky z-30 border bg-slate-100 px-2 py-1"
                    style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}
                    rowSpan={2}
                  >
                    간호사
                  </th>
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
                  <th className="border bg-slate-100 px-1 py-1" style={{ width: COUNT_COL_WIDTH }} rowSpan={2}>
                    N
                  </th>
                  <th className="border bg-slate-100 px-1 py-1" style={{ width: COUNT_COL_WIDTH }} rowSpan={2}>
                    OF
                  </th>
                  <th className="border bg-slate-100 px-1 py-1" style={{ width: COUNT_COL_WIDTH }} rowSpan={2}>
                    R
                  </th>
                  <th className="border bg-slate-100 px-1 py-1" style={{ width: REMAIN_COL_WIDTH }} rowSpan={2}>
                    잔여 근무일
                  </th>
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
                  const nurseTotal = editableTotals.perNurse?.[nurse.id];
                  const displayNCount = dateKeys.reduce(
                    (acc, dayKey) => acc + (editableGrid[nurse.id]?.[dayKey] === "N" ? 1 : 0),
                    0
                  );

                  return (
                    <tr key={nurse.id} className="h-9">
                      <td
                        className={`sticky left-0 z-20 border bg-white px-2 py-0.5 text-center font-semibold ${rowDividerClass}`}
                        style={{ width: NO_COL_WIDTH }}
                      >
                        {formatNurseNo(index)}
                      </td>
                      <td
                        className={`sticky z-20 border bg-white px-2 py-0.5 leading-tight overflow-hidden ${rowDividerClass}`}
                        style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}
                      >
                        {nurse.name}
                        <div className="truncate whitespace-nowrap text-[10px] leading-tight text-slate-500">{nurseSubtitle(nurse)}</div>
                      </td>
                      {dateKeys.map((dayKey, idx) => {
                        const code = editableGrid[nurse.id]?.[dayKey] ?? "";
                        const req = getDayRequest(requests, nurse.id, dayKey);
                        const holidayMeta = holidayMetaByDateKey[dayKey];
                        const requestCode = requestBadge(req);
                        const editable = canEditCell(nurse, dayKey);
                        const cellClass =
                          code === "N"
                            ? "bg-emerald-700 text-white"
                            : code === "OF"
                              ? "bg-sky-100 text-sky-900"
                              : holidayMeta.isHoliday
                                ? "bg-rose-100 text-slate-900"
                                : "bg-white text-slate-900";
                        const interactiveClass = editable ? "cursor-pointer hover:ring-2 hover:ring-indigo-300" : "cursor-not-allowed";
                        const title = editable ? "클릭해서 (빈칸/N/OF) 선택" : "편집 불가 셀";

                        return (
                          <td
                            key={`${nurse.id}-${dayKey}`}
                            className={`h-9 border px-0 py-0 text-center align-middle ${cellClass} ${interactiveClass} ${rowDividerClass}`}
                            style={{ width: DAY_COL_WIDTH }}
                            title={title}
                            onClick={(event) => openPicker(event, nurse, dayKey)}
                          >
                            <div className="flex h-9 flex-col items-center justify-center overflow-hidden">
                              <div className="h-4 w-full text-center text-[11px] font-bold leading-4">{code}</div>
                              <div className="h-3 w-full truncate whitespace-nowrap text-center text-[9px] leading-3">{requestCode}</div>
                            </div>
                          </td>
                        );
                      })}
                      <td className={`border px-1 py-1 text-right ${rowDividerClass}`} style={{ width: COUNT_COL_WIDTH }}>
                        {displayNCount}
                      </td>
                      <td className={`border px-1 py-1 text-right ${rowDividerClass}`} style={{ width: COUNT_COL_WIDTH }}>
                        {nurseTotal?.of_reserved_count ?? 0}
                      </td>
                      <td className={`border px-1 py-1 text-right ${rowDividerClass}`} style={{ width: COUNT_COL_WIDTH }}>
                        {nurseTotal?.requested_off_count ?? 0}
                      </td>
                      <td className={`border px-1 py-1 text-right font-semibold ${rowDividerClass}`} style={{ width: REMAIN_COL_WIDTH }}>
                        {nurseTotal?.remaining_work_days ?? 0}
                      </td>
                    </tr>
                  );
                })}
                <tr className="bg-slate-100 font-semibold">
                  <td
                    className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center"
                    style={{ width: NO_COL_WIDTH }}
                  >
                    -
                  </td>
                  <td
                    className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap"
                    style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}
                  >
                    일자별 나이트 총원
                  </td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`night-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {editableTotals.perDay[dayKey]?.night_total ?? 0}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={4} />
                </tr>
                <tr className="bg-slate-100 font-semibold">
                  <td
                    className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center"
                    style={{ width: NO_COL_WIDTH }}
                  >
                    -
                  </td>
                  <td
                    className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap"
                    style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}
                  >
                    차팅 나이트 인원
                  </td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`chart-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {editableTotals.perDay[dayKey]?.charting_night_total ?? 0}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={4} />
                </tr>
                <tr className="bg-slate-100 font-semibold">
                  <td
                    className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center"
                    style={{ width: NO_COL_WIDTH }}
                  >
                    -
                  </td>
                  <td
                    className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap"
                    style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}
                  >
                    액팅 나이트 인원
                  </td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`acting-${dayKey}`}
                        className={`border px-1 py-1 text-center ${holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"}`}
                        style={{ width: DAY_COL_WIDTH }}
                        title={holidayMeta.label || undefined}
                      >
                        {editableTotals.perDay[dayKey]?.acting_night_total ?? 0}
                      </td>
                    );
                  })}
                  <td className="border px-2 py-1" colSpan={4} />
                </tr>
                <tr className="bg-slate-100 font-semibold">
                  <td
                    className="sticky left-0 z-20 border bg-slate-100 px-2 py-1 text-center"
                    style={{ width: NO_COL_WIDTH }}
                  >
                    -
                  </td>
                  <td
                    className="sticky z-20 border bg-slate-100 px-2 py-1 truncate whitespace-nowrap"
                    style={{ width: NAME_COL_WIDTH, left: NO_COL_WIDTH }}
                  >
                    일자별 OFF 요청 수
                  </td>
                  {dateKeys.map((dayKey) => {
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    const offLikeRequestTotal = nurses.reduce((acc, nurse) => {
                      const req = getDayRequest(requests, nurse.id, dayKey);
                      const reqCode = String(req.request_code ?? "").trim().toUpperCase();
                      return acc + (isOffLikeRequest(Boolean(req.requested_off), reqCode) ? 1 : 0);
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
                  <td className="border px-2 py-1" colSpan={4} />
                </tr>
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {picker ? (
        <div
          ref={pickerRef}
          className="fixed z-50 w-32 rounded-lg border border-slate-300 bg-white p-1 shadow-lg"
          style={{ top: picker.top, left: picker.left }}
        >
          <button
            type="button"
            className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-slate-100"
            onClick={() => applyCellCode(picker.nurseId, picker.dayKey, "")}
          >
            (빈칸)
          </button>
          <button
            type="button"
            className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-emerald-100"
            onClick={() => applyCellCode(picker.nurseId, picker.dayKey, "N")}
          >
            N
          </button>
          <button
            type="button"
            className="block w-full rounded px-2 py-1 text-left text-xs hover:bg-sky-100"
            onClick={() => applyCellCode(picker.nurseId, picker.dayKey, "OF")}
          >
            OF
          </button>
        </div>
      ) : null}
    </div>
  );
}
