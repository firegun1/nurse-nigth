# 중환자실 나이트 전용 스케줄러 MVP

이 프로젝트는 **나이트(N)만 배정**하는 중환자실 간호사 스케줄러 MVP입니다.

- 생성 결과:
  - `N` (나이트 근무)
  - `OF` (나이트 런 종료 후 파생 휴식일)
- 의도적으로 제외:
  - Day/Evening(D/E) 스케줄

## 기술 스택
- 백엔드: FastAPI + OR-Tools CP-SAT
- 프론트엔드: Next.js App Router + TypeScript + Tailwind
- 저장:
  - 프론트엔드: `localStorage`
  - 백엔드: 메모리 처리

## 폴더 구조
```text
apps/
  api/
    main.py
    night_solver.py
    requirements.txt
  web/
    app/
      staff/page.tsx
      settings/page.tsx
      requests/page.tsx
      schedule/page.tsx
```

## 터미널 입력 없이 실행(권장)
프로젝트 루트 `c:\Users\KIM\Desktop\nurse-nigth`에서:

1. `start_mvp.bat` 더블클릭
2. 자동으로 아래가 실행됩니다.
   - 백엔드 서버 창
   - 프론트엔드 서버 창
   - 브라우저 페이지

페이지 주소:
- `http://localhost:3000/staff`
- `http://localhost:3000/settings`
- `http://localhost:3000/requests`
- `http://localhost:3000/schedule`

백엔드 상태 확인:
- `http://localhost:8000/health`

## 수동 실행(원할 때)
### 백엔드
```powershell
cd apps/api
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
.\.venv\Scripts\python -m uvicorn main:app --reload
```

### 프론트엔드
```powershell
cd apps/web
npm install
npm run dev
```

## API 엔드포인트
- `GET /health`
- `GET /api/night/sample`
- `POST /api/night/generate`

## 화면 사용 순서
1. `/staff`
   - 간호사 인원 추가/삭제/수정
   - 팀 선택: 1~8팀, 기타, 관리
   - 인원 프로필: 입사일(선택), 입사연차(자동), 프리셉티 지정
   - 테스트 구성 버튼: 수간호사1/차팅14/액팅24/나이트킵1 (총40)
   - 로컬 저장
2. `/requests`
   - 월간 셀 클릭으로 희망 오프/고정 이벤트 입력
   - 로컬 저장
3. `/settings`
   - 인원/범위/토글 설정
   - 로컬 저장
4. `/schedule`
   - 필요 시 boundary prev3 입력
   - `나이트 스케줄 생성` 클릭
   - 그리드/합계/위반/진단 확인

## 참고
- CORS는 `http://localhost:3000` 허용.
- 해가 불가능(INFEASIBLE)하면 진단 패널에 원인과 완화 제안을 제공합니다.
- `boundaryPrev3`는 `N`만 연속성 계산에 사용하고, 나머지 코드는 비나이트로 처리합니다.
