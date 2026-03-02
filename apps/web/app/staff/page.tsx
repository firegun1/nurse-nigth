"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import {
  applyAutoDayOnlyRequests,
  applySettingsDefaults,
  createAutoNurses,
  HEAD_NURSE_ID,
  nurseTeamLabel,
  nurseTeamOptions,
  normalizeSpecialNurses
} from "@/lib/sample";
import {
  loadNurses,
  loadRequests,
  loadSettings,
  loadYearMonth,
  saveNurses,
  saveRequests,
  saveSettings
} from "@/lib/storage";
import { NightSettings, Nurse, RequestsMap, YearMonth } from "@/lib/types";

type NurseProfileDraft = {
  id: string;
  name: string;
  group: Nurse["group"];
  team: Nurse["team"];
  canNight: boolean;
  minNights: string;
  maxNights: string;
  hireDate: string;
  precepteeId: string;
};

const PRECEPT_RELATION_OPTIONS = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"] as const;
const PRECEPT_RELATION_SET = new Set<string>(PRECEPT_RELATION_OPTIONS);

function normalizePreceptRelation(value?: string): string | undefined {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (!normalized) {
    return undefined;
  }
  return PRECEPT_RELATION_SET.has(normalized) ? normalized : undefined;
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

function groupBadgeClass(group: Nurse["group"]): string {
  if (group === "CHARTING") {
    return "bg-sky-100 text-sky-800";
  }
  if (group === "ACTING") {
    return "bg-emerald-100 text-emerald-800";
  }
  if (group === "DAY_KEEP") {
    return "bg-slate-200 text-slate-800";
  }
  return "bg-violet-100 text-violet-800";
}

function nextNurseId(nurses: Nurse[]): string {
  let maxNumber = 1;
  for (const nurse of nurses) {
    const match = /^N(\d+)$/i.exec(nurse.id.trim());
    if (!match) {
      continue;
    }
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed)) {
      maxNumber = Math.max(maxNumber, parsed);
    }
  }
  const nextNumber = maxNumber + 1;
  const width = Math.max(2, String(nextNumber).length);
  return `N${String(nextNumber).padStart(width, "0")}`;
}

function parseOptionalInt(value: string): number | undefined {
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

function formatNurseNo(index: number): string {
  return String(index + 1).padStart(2, "0");
}

function careerYearFromHireDate(hireDate?: string): number | null {
  if (!hireDate) {
    return null;
  }
  const date = new Date(`${hireDate}T00:00:00`);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const today = new Date();
  let elapsed = today.getFullYear() - date.getFullYear();
  const beforeAnniversary =
    today.getMonth() < date.getMonth() ||
    (today.getMonth() === date.getMonth() && today.getDate() < date.getDate());
  if (beforeAnniversary) {
    elapsed -= 1;
  }

  return Math.max(1, elapsed + 1);
}

function hireDateForCareerYear(careerYear: number): string {
  const safeCareerYear = Math.max(1, Math.floor(careerYear));
  const today = new Date();
  const year = today.getFullYear() - (safeCareerYear - 1);
  return `${year}-01-01`;
}

function applyTestProfileForRoster(nurses: Nurse[]): Nurse[] {
  let orderIndex = 0;
  let chartingIndex = 0;
  let actingIndex = 0;

  return nurses.map((nurse) => {
    if (nurse.id === HEAD_NURSE_ID) {
      return {
        ...nurse,
        team: "MANAGEMENT",
        hire_date: hireDateForCareerYear(15),
        preceptee_id: undefined
      };
    }

    let team: Nurse["team"] = "TEAM_4";
    if (orderIndex < 6) {
      team = "TEAM_1";
    } else if (orderIndex < 16) {
      team = "TEAM_2";
    } else if (orderIndex < 26) {
      team = "TEAM_3";
    }
    orderIndex += 1;

    if (nurse.group === "CHARTING") {
      const careerYear = 12 - Math.floor(chartingIndex / 2);
      chartingIndex += 1;
      return {
        ...nurse,
        team,
        hire_date: hireDateForCareerYear(Math.max(6, careerYear)),
        preceptee_id: undefined
      };
    }

    if (nurse.group === "ACTING") {
      const careerYear = actingIndex < 20 ? 5 - Math.floor(actingIndex / 5) : 1;
      actingIndex += 1;
      return {
        ...nurse,
        team,
        hire_date: hireDateForCareerYear(Math.max(1, careerYear)),
        preceptee_id: undefined
      };
    }

    return {
      ...nurse,
      team,
      hire_date: hireDateForCareerYear(1),
      preceptee_id: undefined
    };
  });
}

function buildDraft(nurse: Nurse): NurseProfileDraft {
  return {
    id: nurse.id,
    name: nurse.name,
    group: nurse.group,
    team: nurse.team,
    canNight: nurse.can_night,
    minNights: nurse.min_nights === undefined ? "" : String(nurse.min_nights),
    maxNights: nurse.max_nights === undefined ? "" : String(nurse.max_nights),
    hireDate: nurse.hire_date ?? "",
    precepteeId: normalizePreceptRelation(nurse.preceptee_id) ?? ""
  };
}

export default function StaffPage() {
  const router = useRouter();
  const [settings, setSettings] = useState<NightSettings>(applySettingsDefaults(null));
  const [yearMonth, setYearMonth] = useState<YearMonth>({ year: 2026, month: 1 });
  const [nurses, setNurses] = useState<Nurse[]>([]);
  const [requests, setRequests] = useState<RequestsMap>({});
  const [selectedNurseId, setSelectedNurseId] = useState<string | null>(null);
  const [draft, setDraft] = useState<NurseProfileDraft | null>(null);
  const [searchKeyword, setSearchKeyword] = useState<string>("");
  const [notice, setNotice] = useState<string>("");
  const [draggingNurseId, setDraggingNurseId] = useState<string | null>(null);
  const [dragOverNurseId, setDragOverNurseId] = useState<string | null>(null);

  useEffect(() => {
    const loadedYearMonth = loadYearMonth();
    const storedSettings = loadSettings();
    const loadedSettings = applySettingsDefaults(storedSettings);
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
    if (!storedSettings) {
      saveSettings(loadedSettings);
    }
    if (loadedRequests !== baseRequests) {
      saveRequests(loadedRequests);
    }

    setYearMonth(loadedYearMonth);
    setSettings(loadedSettings);
    setNurses(loadedNurses);
    setRequests(loadedRequests);
    setSelectedNurseId(loadedNurses[0]?.id ?? null);
  }, []);

  useEffect(() => {
    if (nurses.length === 0) {
      setSelectedNurseId(null);
      setDraft(null);
      return;
    }

    const targetId = nurses.some((nurse) => nurse.id === selectedNurseId) ? selectedNurseId : nurses[0].id;
    if (targetId !== selectedNurseId) {
      setSelectedNurseId(targetId);
    }
    const selectedNurse = nurses.find((nurse) => nurse.id === targetId);
    setDraft(selectedNurse ? buildDraft(selectedNurse) : null);
  }, [nurses, selectedNurseId]);

  const summary = useMemo(() => {
    return {
      total: nurses.length,
      charting: nurses.filter((nurse) => nurse.group === "CHARTING").length,
      acting: nurses.filter((nurse) => nurse.group === "ACTING").length,
      dayKeep: nurses.filter((nurse) => nurse.group === "DAY_KEEP").length,
      nightKeep: nurses.filter((nurse) => nurse.group === "NIGHT_KEEP").length
    };
  }, [nurses]);

  const nurseNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const nurse of nurses) {
      map.set(nurse.id, nurse.name);
    }
    return map;
  }, [nurses]);

  const nurseIndexById = useMemo(() => {
    const map = new Map<string, number>();
    nurses.forEach((nurse, index) => {
      map.set(nurse.id, index);
    });
    return map;
  }, [nurses]);

  const filteredNurses = useMemo(() => {
    const keyword = searchKeyword.trim().toLowerCase();
    if (!keyword) {
      return nurses;
    }
    return nurses.filter((nurse) => {
      const preceptRelation = normalizePreceptRelation(nurse.preceptee_id) ?? "";
      const legacyLinkedName = nurse.preceptee_id ? nurseNameById.get(nurse.preceptee_id) ?? "" : "";
      return (
        nurse.id.toLowerCase().includes(keyword) ||
        nurse.name.toLowerCase().includes(keyword) ||
        groupLabel(nurse.group).toLowerCase().includes(keyword) ||
        nurseTeamLabel(nurse.team).toLowerCase().includes(keyword) ||
        preceptRelation.toLowerCase().includes(keyword) ||
        legacyLinkedName.toLowerCase().includes(keyword)
      );
    });
  }, [nurses, nurseNameById, searchKeyword]);

  const selectedNurse = useMemo(
    () => nurses.find((nurse) => nurse.id === selectedNurseId) ?? null,
    [nurses, selectedNurseId]
  );

  const persistAll = (nextNurses: Nurse[], nextRequests: RequestsMap, nextSettings: NightSettings) => {
    const normalizedNurses = normalizeSpecialNurses(nextNurses);
    const sanitizedNurses = normalizedNurses.map((nurse) => {
      return {
        ...nurse,
        preceptee_id: normalizePreceptRelation(nurse.preceptee_id)
      };
    });

    const trimmedRequests: RequestsMap = {};
    for (const nurse of sanitizedNurses) {
      if (nextRequests[nurse.id]) {
        trimmedRequests[nurse.id] = nextRequests[nurse.id];
      }
    }
    const normalizedRequests = applyAutoDayOnlyRequests(
      trimmedRequests,
      sanitizedNurses,
      yearMonth.year,
      yearMonth.month
    );
    const finalSettings: NightSettings = {
      ...nextSettings,
      total_nurses: sanitizedNurses.length,
      charting_count: sanitizedNurses.filter((nurse) => nurse.group === "CHARTING").length,
      acting_count: sanitizedNurses.filter((nurse) => nurse.group === "ACTING").length
    };

    saveNurses(sanitizedNurses);
    saveRequests(normalizedRequests);
    saveSettings(finalSettings);

    setNurses(sanitizedNurses);
    setRequests(normalizedRequests);
    setSettings(finalSettings);
  };

  const saveAll = () => {
    persistAll(nurses, requests, settings);
    setNotice("인원관리 변경사항을 저장했습니다.");
  };

  const saveAndNext = () => {
    persistAll(nurses, requests, settings);
    router.push("/requests");
  };

  const addNurse = () => {
    const id = nextNurseId(nurses);
    const suffix = id.replace(/^N/i, "");
    const next = normalizeSpecialNurses([
      ...nurses,
      { id, name: `간호사${suffix}`, group: "ACTING", team: "ETC", can_night: true }
    ]);
    setNurses(next);
    setSelectedNurseId(id);
    setNotice("신규 인원을 추가했습니다. 프로필을 확인 후 저장해 주세요.");
  };

  const resetAutoNurses = () => {
    const autoNurses = normalizeSpecialNurses(
      createAutoNurses(settings.total_nurses, settings.charting_count, settings.acting_count)
    );
    const autoRequests = applyAutoDayOnlyRequests({}, autoNurses, yearMonth.year, yearMonth.month);
    setNurses(autoNurses);
    setRequests(autoRequests);
    setSelectedNurseId(autoNurses[0]?.id ?? null);
    setNotice("현재 설정 기준 자동 구성으로 초기화했습니다. 저장 후 반영됩니다.");
  };

  const applyTestRoster40 = () => {
    const testSettings: NightSettings = {
      ...settings,
      total_nurses: 40,
      charting_count: 14,
      acting_count: 24
    };
    const baseTestNurses = normalizeSpecialNurses(createAutoNurses(40, 14, 24));
    const testNurses = normalizeSpecialNurses(applyTestProfileForRoster(baseTestNurses));
    const testRequests = applyAutoDayOnlyRequests({}, testNurses, yearMonth.year, yearMonth.month);

    setSettings(testSettings);
    setNurses(testNurses);
    setRequests(testRequests);
    setSelectedNurseId(testNurses[0]?.id ?? null);
    setNotice("테스트 구성 적용: 팀(수간 제외 1팀6명/2팀10명/3팀10명/4팀나머지), 입사일/연차 자동 입력");
  };

  const saveProfile = () => {
    if (!selectedNurse || !draft) {
      return;
    }

    const nextId = draft.id.trim();
    if (!nextId) {
      setNotice("사번/ID를 입력해 주세요.");
      return;
    }
    const idChanged = nextId !== selectedNurse.id;
    if (idChanged && nurses.some((nurse) => nurse.id === nextId)) {
      setNotice(`이미 사용 중인 ID입니다: ${nextId}`);
      return;
    }

    const minNights = parseOptionalInt(draft.minNights);
    const maxNights = parseOptionalInt(draft.maxNights);
    let canNight = draft.canNight;
    if (nextId === HEAD_NURSE_ID || draft.group === "DAY_KEEP") {
      canNight = false;
    }
    if (draft.group === "NIGHT_KEEP") {
      canNight = true;
    }

    const precepteeId = normalizePreceptRelation(draft.precepteeId);

    const updated: Nurse = {
      id: nextId,
      name: draft.name.trim() || selectedNurse.name,
      group: draft.group,
      team: nextId === HEAD_NURSE_ID ? "MANAGEMENT" : draft.team,
      can_night: canNight,
      hire_date: draft.hireDate || undefined,
      preceptee_id: precepteeId
    };
    if (minNights !== undefined) {
      updated.min_nights = minNights;
    }
    if (maxNights !== undefined) {
      updated.max_nights = maxNights;
    }

    setNurses((prev) =>
      normalizeSpecialNurses(
        prev.map((nurse) => {
          if (nurse.id === selectedNurse.id) {
            return updated;
          }
          if (idChanged && nurse.preceptee_id === selectedNurse.id) {
            return { ...nurse, preceptee_id: nextId };
          }
          return nurse;
        })
      )
    );
    setRequests((prev) => {
      if (!idChanged) {
        return prev;
      }
      const next = { ...prev };
      if (next[selectedNurse.id]) {
        next[nextId] = next[selectedNurse.id];
        delete next[selectedNurse.id];
      }
      return next;
    });
    setSelectedNurseId(nextId);
    setNotice(
      idChanged
        ? `${selectedNurse.id} → ${nextId}로 프로필을 반영했습니다. 전체 저장으로 확정해 주세요.`
        : `${selectedNurse.id} 프로필 변경을 반영했습니다. 전체 저장으로 확정해 주세요.`
    );
  };

  const resetProfile = () => {
    if (!selectedNurse) {
      return;
    }
    setDraft(buildDraft(selectedNurse));
  };

  const deleteSelected = () => {
    if (!selectedNurse || selectedNurse.id === HEAD_NURSE_ID) {
      return;
    }
    if (!window.confirm(`${selectedNurse.name} (${selectedNurse.id})을 삭제할까요?`)) {
      return;
    }

    const remaining = nurses
      .filter((nurse) => nurse.id !== selectedNurse.id)
      .map((nurse) =>
        nurse.preceptee_id === selectedNurse.id ? { ...nurse, preceptee_id: undefined } : nurse
      );
    const normalizedRemaining = normalizeSpecialNurses(remaining);
    setNurses(normalizedRemaining);
    setRequests((prev) => {
      const next = { ...prev };
      delete next[selectedNurse.id];
      return next;
    });
    setSelectedNurseId(normalizedRemaining[0]?.id ?? null);
    setNotice(`${selectedNurse.id}를 삭제했습니다. 관련 프셉관계도 정리되었습니다.`);
  };

  const moveNurseToTarget = (fromId: string, toId: string) => {
    if (fromId === toId) {
      return;
    }
    setNurses((prev) => {
      const fromIndex = prev.findIndex((nurse) => nurse.id === fromId);
      const toIndex = prev.findIndex((nurse) => nurse.id === toId);
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIndex, 1);
      const adjustedTarget = fromIndex < toIndex ? toIndex - 1 : toIndex;
      next.splice(adjustedTarget, 0, moved);
      return next;
    });
    setNotice("드래그로 인원 순서를 변경했습니다. 전체 저장으로 확정해 주세요.");
  };

  const selectedCareerYear = careerYearFromHireDate(draft?.hireDate);

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
        <div className="mb-3 flex flex-wrap items-end gap-3">
          <button className="rounded bg-indigo-700 px-3 py-2 text-sm font-semibold text-white" onClick={addNurse}>
            인원 추가
          </button>
          <button className="rounded bg-sky-700 px-3 py-2 text-sm font-semibold text-white" onClick={applyTestRoster40}>
            테스트 40명 구성
          </button>
          <button className="rounded bg-amber-700 px-3 py-2 text-sm font-semibold text-white" onClick={resetAutoNurses}>
            자동 구성 초기화
          </button>
          <button className="rounded bg-slate-900 px-3 py-2 text-sm font-semibold text-white" onClick={saveAll}>
            전체 저장
          </button>
          <button className="rounded bg-emerald-700 px-3 py-2 text-sm font-semibold text-white" onClick={saveAndNext}>
            저장 후 요청 입력으로
          </button>
          {notice ? <span className="text-sm text-emerald-700">{notice}</span> : null}
        </div>

        <div className="grid gap-2 text-xs md:grid-cols-5">
          <div className="rounded border bg-slate-50 px-2 py-1">총원: {summary.total}</div>
          <div className="rounded border bg-slate-50 px-2 py-1">차팅: {summary.charting}</div>
          <div className="rounded border bg-slate-50 px-2 py-1">액팅: {summary.acting}</div>
          <div className="rounded border bg-slate-50 px-2 py-1">주간킵: {summary.dayKeep}</div>
          <div className="rounded border bg-slate-50 px-2 py-1">나이트킵: {summary.nightKeep}</div>
        </div>
      </section>

      <section className="grid gap-4 xl:grid-cols-[1.75fr_1fr]">
        <div className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
          <div className="mb-3 flex items-end justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold">인원 목록</h2>
              <p className="text-xs text-slate-600">왼쪽 이동 아이콘을 누른 채 위/아래로 끌어 순서를 바꿀 수 있습니다.</p>
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-slate-600">검색</label>
              <input
                className="w-56 rounded border px-2 py-1 text-xs"
                value={searchKeyword}
                onChange={(e) => setSearchKeyword(e.target.value)}
                placeholder="이름 / ID / 그룹 / 팀 / 프셉관계"
              />
            </div>
          </div>
          <div className="overflow-x-auto rounded border">
            <table className="min-w-full text-xs">
              <thead className="sticky top-0 bg-slate-100">
                <tr>
                  <th className="border px-2 py-1 text-center">이동</th>
                  <th className="border px-2 py-1 text-center">NO.</th>
                  <th className="border px-2 py-1 text-left">ID</th>
                  <th className="border px-2 py-1 text-left">이름</th>
                  <th className="border px-2 py-1">그룹</th>
                  <th className="border px-2 py-1">팀</th>
                  <th className="border px-2 py-1">입사일</th>
                  <th className="border px-2 py-1">입사연차</th>
                  <th className="border px-2 py-1">프셉관계</th>
                  <th className="border px-2 py-1">나이트</th>
                  <th className="border px-2 py-1">관리</th>
                </tr>
              </thead>
              <tbody>
                {filteredNurses.map((nurse, index) => {
                  const isSelected = nurse.id === selectedNurseId;
                  const isDropTarget = dragOverNurseId === nurse.id && draggingNurseId !== nurse.id;
                  const globalIndex = nurseIndexById.get(nurse.id) ?? index;
                  const careerYear = careerYearFromHireDate(nurse.hire_date);
                  const preceptRelationLabel = normalizePreceptRelation(nurse.preceptee_id) ?? "-";
                  return (
                    <tr
                      key={nurse.id}
                      className={`${isDropTarget ? "bg-amber-50" : isSelected ? "bg-indigo-50" : "bg-white"}`}
                      onDragOver={(e) => {
                        if (!draggingNurseId) {
                          return;
                        }
                        e.preventDefault();
                      }}
                      onDragEnter={(e) => {
                        if (!draggingNurseId || draggingNurseId === nurse.id) {
                          return;
                        }
                        e.preventDefault();
                        moveNurseToTarget(draggingNurseId, nurse.id);
                        setDragOverNurseId(nurse.id);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        setDraggingNurseId(null);
                        setDragOverNurseId(null);
                      }}
                    >
                      <td className="border px-1 py-1 text-center">
                        <button
                          className="cursor-grab rounded border px-2 py-1 text-xs leading-4 active:cursor-grabbing"
                          draggable
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", nurse.id);
                            setDraggingNurseId(nurse.id);
                            setDragOverNurseId(nurse.id);
                          }}
                          onDragEnd={() => {
                            setDraggingNurseId(null);
                            setDragOverNurseId(null);
                          }}
                          title="누른 채로 끌어서 이동"
                          type="button"
                        >
                          ↕
                        </button>
                      </td>
                      <td className="border px-2 py-1 text-center font-semibold">{formatNurseNo(globalIndex)}</td>
                      <td className="border px-2 py-1 font-semibold">{nurse.id}</td>
                      <td className="border px-2 py-1">{nurse.name}</td>
                      <td className="border px-2 py-1 text-center">
                        <span className={`rounded px-2 py-0.5 text-[11px] font-semibold ${groupBadgeClass(nurse.group)}`}>
                          {groupLabel(nurse.group)}
                        </span>
                      </td>
                      <td className="border px-2 py-1 text-center">{nurseTeamLabel(nurse.team)}</td>
                      <td className="border px-2 py-1 text-center">{nurse.hire_date ?? "-"}</td>
                      <td className="border px-2 py-1 text-center">{careerYear ? `${careerYear}년차` : "-"}</td>
                      <td className="border px-2 py-1 text-center">{preceptRelationLabel}</td>
                      <td className="border px-2 py-1 text-center">
                        {nurse.can_night ? (
                          <span className="rounded bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                            가능
                          </span>
                        ) : (
                          <span className="rounded bg-slate-200 px-2 py-0.5 text-[11px] font-semibold text-slate-700">
                            불가
                          </span>
                        )}
                      </td>
                      <td className="border px-2 py-1 text-center">
                        <button
                          className={`rounded px-3 py-1 text-[11px] font-semibold text-white ${
                            isSelected ? "bg-indigo-700" : "bg-slate-700"
                          }`}
                          onClick={() => {
                            setSelectedNurseId(nurse.id);
                            setDraft(buildDraft(nurse));
                          }}
                        >
                          수정
                        </button>
                      </td>
                    </tr>
                  );
                })}
                {filteredNurses.length === 0 ? (
                  <tr>
                    <td className="border px-2 py-3 text-center text-slate-500" colSpan={11}>
                      검색 결과가 없습니다.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-white/90 p-4 shadow-panel">
          <h2 className="mb-1 text-sm font-bold">인원 프로필</h2>
          <p className="mb-3 text-xs text-slate-600">선택한 인원의 상세정보를 수정합니다.</p>

          {selectedNurse && draft ? (
            <div className="space-y-3">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs">
                <label className="mb-1 block font-semibold text-slate-700">사번/ID</label>
                <input
                  className="w-full rounded border px-2 py-1 text-sm font-semibold"
                  value={draft.id}
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, id: e.target.value } : prev))}
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-600">이름</label>
                <input
                  className="w-full rounded border px-2 py-1 text-sm"
                  value={draft.name}
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-600">그룹</label>
                <select
                  className="w-full rounded border px-2 py-1 text-sm"
                  value={draft.group}
                  disabled={selectedNurse.id === HEAD_NURSE_ID}
                  onChange={(e) =>
                    setDraft((prev) => {
                      if (!prev) {
                        return prev;
                      }
                      const nextGroup = e.target.value as Nurse["group"];
                      const nextCanNight =
                        selectedNurse.id === HEAD_NURSE_ID
                          ? false
                          : nextGroup === "DAY_KEEP"
                            ? false
                            : nextGroup === "NIGHT_KEEP"
                              ? true
                              : prev.canNight;
                      return { ...prev, group: nextGroup, canNight: nextCanNight };
                    })
                  }
                >
                  <option value="CHARTING">차팅</option>
                  <option value="ACTING">액팅</option>
                  <option value="DAY_KEEP">주간킵(D 전담)</option>
                  <option value="NIGHT_KEEP">나이트킵(N 전담)</option>
                </select>
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-600">팀</label>
                <select
                  className="w-full rounded border px-2 py-1 text-sm"
                  value={draft.team}
                  disabled={selectedNurse.id === HEAD_NURSE_ID}
                  onChange={(e) =>
                    setDraft((prev) => (prev ? { ...prev, team: e.target.value as Nurse["team"] } : prev))
                  }
                >
                  {nurseTeamOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.canNight}
                  disabled={
                    selectedNurse.id === HEAD_NURSE_ID || draft.group === "DAY_KEEP" || draft.group === "NIGHT_KEEP"
                  }
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, canNight: e.target.checked } : prev))}
                />
                나이트 근무 가능
              </label>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-600">입사일 (선택)</label>
                  <input
                    className="w-full rounded border px-2 py-1 text-sm"
                    type="date"
                    value={draft.hireDate}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, hireDate: e.target.value } : prev))}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-600">입사연차 (자동)</label>
                  <div className="rounded border bg-slate-50 px-2 py-2 text-sm font-semibold text-slate-700">
                    {selectedCareerYear ? `${selectedCareerYear}년차` : "-"}
                  </div>
                </div>
              </div>

              <div>
                <label className="mb-1 block text-xs font-semibold text-slate-600">프셉관계</label>
                <select
                  className="w-full rounded border px-2 py-1 text-sm"
                  value={draft.precepteeId}
                  onChange={(e) => setDraft((prev) => (prev ? { ...prev, precepteeId: e.target.value } : prev))}
                >
                  <option value="">지정 안함</option>
                  {PRECEPT_RELATION_OPTIONS.map((relation) => (
                    <option key={relation} value={relation}>
                      {relation}
                    </option>
                  ))}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-600">개인 최소 N (선택)</label>
                  <input
                    className="w-full rounded border px-2 py-1 text-sm"
                    type="number"
                    min={0}
                    value={draft.minNights}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, minNights: e.target.value } : prev))}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs font-semibold text-slate-600">개인 최대 N (선택)</label>
                  <input
                    className="w-full rounded border px-2 py-1 text-sm"
                    type="number"
                    min={0}
                    value={draft.maxNights}
                    onChange={(e) => setDraft((prev) => (prev ? { ...prev, maxNights: e.target.value } : prev))}
                  />
                </div>
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <button className="rounded bg-indigo-700 px-3 py-2 text-xs font-semibold text-white" onClick={saveProfile}>
                  프로필 반영
                </button>
                <button className="rounded bg-slate-700 px-3 py-2 text-xs font-semibold text-white" onClick={resetProfile}>
                  편집 초기화
                </button>
                <button
                  className="rounded bg-rose-700 px-3 py-2 text-xs font-semibold text-white disabled:bg-slate-300"
                  disabled={selectedNurse.id === HEAD_NURSE_ID}
                  onClick={deleteSelected}
                >
                  인원 삭제
                </button>
              </div>
            </div>
          ) : (
            <p className="text-xs text-slate-600">수정할 인원을 선택해 주세요.</p>
          )}
        </div>
      </section>
    </div>
  );
}
