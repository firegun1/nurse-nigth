from __future__ import annotations

from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from night_solver import build_sample_payload, generate_night_schedule


class GenerateNightRequest(BaseModel):
    year: int = Field(..., ge=2000, le=2100)
    month: int = Field(..., ge=1, le=12)
    settings: Dict[str, Any]
    nurses: List[Dict[str, Any]]
    requests: Dict[str, Dict[str, Dict[str, Any]]] = Field(default_factory=dict)
    boundaryPrev3: Optional[Dict[str, List[str]]] = None
    boundaryPrevLastNightByNurse: Optional[Dict[str, int]] = None
    holidayDates: Optional[List[str]] = None
    lockedAssignments: Optional[Dict[str, Dict[str, str]]] = None
    stageTeamCode: Optional[str] = None
    stageDailyTargetByDate: Optional[Dict[str, int]] = None
    stageDailyHardTargetByDate: Optional[Dict[str, int]] = None
    stageDailyHardMinByDate: Optional[Dict[str, int]] = None
    stageDailyHardMaxByDate: Optional[Dict[str, int]] = None
    stageDailyTargetWeight: Optional[int] = None


app = FastAPI(title="중환자실 나이트 전용 스케줄러 MVP", version="0.1.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/health")
def health() -> Dict[str, str]:
    return {"status": "정상"}


@app.get("/api/night/sample")
def sample() -> Dict[str, Any]:
    return build_sample_payload()


@app.post("/api/night/generate")
def generate(payload: GenerateNightRequest) -> Dict[str, Any]:
    try:
        return generate_night_schedule(payload.model_dump())
    except Exception as exc:  # pragma: no cover - explicit error response for MVP
        raise HTTPException(status_code=400, detail=f"스케줄 생성 실패: {exc}") from exc
