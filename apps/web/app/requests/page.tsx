"use client";

import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useRouter } from "next/navigation";

import { getDateKeys, getDaysInMonth, getWeekdayKoByDateKey } from "@/lib/date";
import { getHolidayMetaByDateKey } from "@/lib/holiday";
import {
  applyAutoDayOnlyRequests,
  applySettingsDefaults,
  buildSampleRequests,
  createAutoNurses,
  nurseTeamLabel,
  normalizeSpecialNurses,
  requestBadge,
  requestCodeOptions,
  requestCodeToPatch,
  updateDayRequest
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
import { Nurse, RequestCode, RequestsMap, YearMonth } from "@/lib/types";

const PRECEPT_RELATION_OPTIONS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"] as const;
const PRECEPT_RELATION_SET = new Set<string>(PRECEPT_RELATION_OPTIONS);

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

function nurseSubtitle(nurse: Nurse): string {
  return `${nurseTeamLabel(nurse.team)} ${groupLabel(nurse.group)}`;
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

export default function RequestsPage() {
  const router = useRouter();

  const [yearMonth, setYearMonth] = useState<YearMonth>({ year: 2026, month: 1 });
  const [nurses, setNurses] = useState<Nurse[]>([]);
  const [requests, setRequests] = useState<RequestsMap>({});
  const [picker, setPicker] = useState<{ nurseId: string; dayKey: string; top: number; left: number } | null>(null);
  const [notice, setNotice] = useState<string>("");
  const pickerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const ym = loadYearMonth();
    const storedSettings = loadSettings();
    const settings = applySettingsDefaults(storedSettings);
    const parsedTotal = Number(settings.total_nurses);
    const parsedCharting = Number(settings.charting_count);
    const parsedActing = Number(settings.acting_count);
    const safeTotal = Number.isFinite(parsedTotal) && parsedTotal > 0 ? Math.floor(parsedTotal) : 40;
    const safeCharting =
      Number.isFinite(parsedCharting) && parsedCharting >= 0 ? Math.floor(parsedCharting) : 14;
    const safeActing = Number.isFinite(parsedActing) && parsedActing >= 0 ? Math.floor(parsedActing) : 24;

    const storedNurses = loadNurses();
    const baseNurses = storedNurses ?? createAutoNurses(safeTotal, safeCharting, safeActing);
    const loadedNurses = normalizeSpecialNurses(baseNurses);
    const baseRequests = loadRequests() ?? {};
    const loadedRequests = applyAutoDayOnlyRequests(baseRequests, loadedNurses, ym.year, ym.month);

    if (!storedNurses || loadedNurses !== baseNurses) {
      saveNurses(loadedNurses);
    }
    if (!storedSettings) {
      saveSettings(settings);
    }
    if (loadedRequests !== baseRequests) {
      saveRequests(loadedRequests);
    }

    setYearMonth(ym);
    setNurses(loadedNurses);
    setRequests(loadedRequests);
  }, []);

  useEffect(() => {
    if (nurses.length === 0) {
      return;
    }
    setRequests((prev) => applyAutoDayOnlyRequests(prev, nurses, yearMonth.year, yearMonth.month));
  }, [nurses, yearMonth.year, yearMonth.month]);

  const dateKeys = useMemo(
    () => getDateKeys(yearMonth.year, yearMonth.month),
    [yearMonth.year, yearMonth.month]
  );
  const dayNumbers = useMemo(
    () => Array.from({ length: getDaysInMonth(yearMonth.year, yearMonth.month) }, (_, i) => i + 1),
    [yearMonth.year, yearMonth.month]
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
    () =>
      Object.fromEntries(dateKeys.map((dayKey) => [dayKey, getWeekdayKoByDateKey(dayKey)])) as Record<
        string,
        string
      >,
    [dateKeys]
  );
  const yearOptions = useMemo(
    () => Array.from({ length: 11 }, (_, index) => yearMonth.year - 5 + index),
    [yearMonth.year]
  );
  const monthOptions = useMemo(() => Array.from({ length: 12 }, (_, index) => index + 1), []);
  const fiveRowDividerClass = (rowIndex: number) =>
    (rowIndex + 1) % 5 === 0 ? "border-b-2 border-b-slate-300" : "";

  useEffect(() => {
    if (!picker) {
      return;
    }
    const closePicker = (event: globalThis.MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(event.target as Node)) {
        setPicker(null);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPicker(null);
      }
    };
    window.addEventListener("mousedown", closePicker);
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("mousedown", closePicker);
      window.removeEventListener("keydown", closeOnEscape);
    };
  }, [picker]);

  const saveAll = () => {
    saveYearMonth(yearMonth);
    saveRequests(requests);
    setNotice("요청을 로컬 저장소에 저장했습니다.");
  };

  const loadSample = () => {
    if (nurses.length === 0) {
      setNotice("인원관리에서 간호사 목록을 먼저 저장해 주세요.");
      return;
    }
    const sampleRequests = buildSampleRequests(yearMonth.year, yearMonth.month, nurses);
    const merged = applyAutoDayOnlyRequests(sampleRequests, nurses, yearMonth.year, yearMonth.month);
    setRequests(merged);
    setPicker(null);
    setNotice("샘플 요청 데이터를 불러왔습니다.");
  };

  const saveAndNext = () => {
    saveYearMonth(yearMonth);
    saveRequests(requests);
    router.push("/settings");
  };

  const openStaffManager = () => {
    saveYearMonth(yearMonth);
    saveRequests(requests);
    router.push("/staff");
  };

  const openPicker = (event: ReactMouseEvent<HTMLTableCellElement>, nurseId: string, dayKey: string) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const popupWidth = 220;
    const popupHeight = 220;
    const nextLeft = Math.max(8, Math.min(rect.left, window.innerWidth - popupWidth - 8));
    const nextTop = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - popupHeight - 8));
    setPicker({ nurseId, dayKey, left: nextLeft, top: nextTop });
  };

  const applyRequestCode = (nurseId: string, dayKey: string, code: RequestCode | "CLEAR") => {
    if (code === "CLEAR") {
      setRequests((prev) =>
        applyAutoDayOnlyRequests(
          updateDayRequest(prev, nurseId, dayKey, {
            requested_off: false,
            fixed_event: "NONE",
            request_code: ""
          }),
          nurses,
          yearMonth.year,
          yearMonth.month
        )
      );
      setPicker(null);
      return;
    }
    setRequests((prev) =>
      applyAutoDayOnlyRequests(
        updateDayRequest(prev, nurseId, dayKey, requestCodeToPatch(code)),
        nurses,
        yearMonth.year,
        yearMonth.month
      )
    );
    setPicker(null);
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
          <button className="rounded bg-slate-900 px-3 py-2 text-sm font-semibold text-white" onClick={saveAll}>
            요청 저장
          </button>
          <button className="rounded bg-indigo-700 px-3 py-2 text-sm font-semibold text-white" onClick={openStaffManager}>
            인원관리 열기
          </button>
          <button className="rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white" onClick={saveAndNext}>
            저장 후 설정으로
          </button>
          <button className="rounded bg-sky-700 px-3 py-2 text-sm font-semibold text-white" onClick={loadSample}>
            샘플 요청 불러오기
          </button>
          {notice ? <span className="text-sm text-emerald-700">{notice}</span> : null}
        </div>

        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
          <h2 className="mb-1 text-sm font-bold">요청 입력 전용 화면</h2>
          <p className="text-xs text-slate-600">
            간호사 추가/삭제/수정은 <span className="font-semibold">인원관리</span> 화면에서 처리합니다.
          </p>
        </div>
      </section>

      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <h2 className="mb-2 text-sm font-bold">
          월간 요청 그리드 ({yearMonth.year}-{String(yearMonth.month).padStart(2, "0")})
        </h2>
        <p className="mb-2 text-xs text-slate-600">셀 표기: R=희망 오프, H/V/무/공/T/P=고정 이벤트</p>
        <div className="overflow-x-auto rounded border">
          <table className="text-xs">
            <thead className="sticky top-0">
              <tr>
                <th
                  className="sticky left-0 z-30 border bg-slate-100 px-2 py-1 text-center"
                  style={{ width: 48, minWidth: 48, maxWidth: 48 }}
                  rowSpan={2}
                >
                  NO.
                </th>
                <th className="sticky z-30 border bg-slate-100 px-2 py-1" style={{ left: 48 }} rowSpan={2}>
                  간호사
                </th>
                {dateKeys.map((dayKey, idx) => {
                  const holidayMeta = holidayMetaByDateKey[dayKey];
                  return (
                    <th
                      key={dayKey}
                      className={`w-12 min-w-12 max-w-12 border px-1 py-1 text-center ${
                        holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-100"
                      }`}
                      title={holidayMeta.label || undefined}
                    >
                      {dayNumbers[idx]}
                    </th>
                  );
                })}
                <th
                  className="border bg-slate-100 px-2 py-1 text-center"
                  style={{ width: 56, minWidth: 56, maxWidth: 56 }}
                  rowSpan={2}
                >
                  <span className="inline-block leading-tight">
                    프셉
                    <br />
                    관계
                  </span>
                </th>
              </tr>
              <tr>
                {dateKeys.map((dayKey) => {
                  const holidayMeta = holidayMetaByDateKey[dayKey];
                  return (
                    <th
                      key={`weekday-${dayKey}`}
                      className={`w-12 min-w-12 max-w-12 border px-1 py-1 text-center text-[11px] font-medium ${
                        holidayMeta.isHoliday ? "bg-rose-100" : "bg-slate-50"
                      }`}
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
                return (
                <tr key={nurse.id}>
                  <td
                    className={`sticky left-0 z-20 border bg-white px-2 py-1 text-center font-semibold ${rowDividerClass}`}
                    style={{ width: 48, minWidth: 48, maxWidth: 48 }}
                  >
                    {formatNurseNo(index)}
                  </td>
                  <td className={`sticky z-20 border bg-white px-2 py-1 ${rowDividerClass}`} style={{ left: 48 }}>
                    {nurse.name}
                    <div className="text-[10px] text-slate-500">{nurseSubtitle(nurse)}</div>
                  </td>
                  {dateKeys.map((dayKey, idx) => {
                    const req = requests[nurse.id]?.[dayKey] ?? { requested_off: false, fixed_event: "NONE" };
                    const badge = requestBadge(req);
                    const isSelected = picker?.nurseId === nurse.id && picker.dayKey === dayKey;
                    const holidayMeta = holidayMetaByDateKey[dayKey];
                    return (
                      <td
                        key={`${nurse.id}-${idx}`}
                        className={`w-12 min-w-12 max-w-12 border px-1 py-1 text-center ${
                          isSelected
                            ? "bg-amber-100"
                            : holidayMeta.isHoliday
                                ? "bg-rose-100"
                                : "bg-white"
                        } ${rowDividerClass}`}
                        title={holidayMeta.label || undefined}
                        onClick={(event) => openPicker(event, nurse.id, dayKey)}
                      >
                        <div className="truncate whitespace-nowrap text-[11px] font-semibold text-slate-800">{badge}</div>
                      </td>
                    );
                  })}
                  <td
                    className={`border px-2 py-1 text-center font-semibold text-slate-700 ${rowDividerClass}`}
                    style={{ width: 56, minWidth: 56, maxWidth: 56 }}
                  >
                    {preceptRelationLabel(nurse.preceptee_id)}
                  </td>
                </tr>
              )})}
            </tbody>
          </table>
        </div>

        <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
          <h3 className="mb-2 text-sm font-bold">셀 입력 방식</h3>
          <p className="text-xs text-slate-600">
            셀을 클릭하면 OFF/V/H/D/E/N/NA/MD/P/교육/공무/훈련 목록이 열리고, 선택 즉시 해당 셀에 반영됩니다.
          </p>
        </div>
      </section>
      {picker ? (
        <div
          ref={pickerRef}
          className="fixed z-50 w-[220px] rounded-lg border border-slate-300 bg-white p-2 shadow-xl"
          style={{ top: picker.top, left: picker.left }}
        >
          <p className="mb-2 text-[11px] font-semibold text-slate-600">
            {picker.nurseId} / {picker.dayKey}
          </p>
          <div className="grid grid-cols-3 gap-1">
            {requestCodeOptions.map((option) => (
              <button
                key={option.value}
                className="rounded border border-slate-300 bg-slate-50 px-2 py-1 text-xs font-semibold text-slate-800 hover:bg-sky-100"
                onClick={() => applyRequestCode(picker.nurseId, picker.dayKey, option.value)}
              >
                {option.label}
              </button>
            ))}
            <button
              className="col-span-3 mt-1 rounded border border-rose-300 bg-rose-50 px-2 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100"
              onClick={() => applyRequestCode(picker.nurseId, picker.dayKey, "CLEAR")}
            >
              입력 지우기
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
