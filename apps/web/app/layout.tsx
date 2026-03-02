import Link from "next/link";
import type { Metadata } from "next";
import type { ReactNode } from "react";

import "@/app/globals.css";

export const metadata: Metadata = {
  title: "중환자실 나이트 전용 스케줄러 MVP",
  description: "FastAPI + OR-Tools 기반 나이트 전용 간호사 스케줄러 MVP"
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="ko">
      <body>
        <div className="min-h-screen p-4 md:p-6">
          <header className="mb-4 rounded-xl border border-slate-200 bg-white/90 px-4 py-3 shadow-panel">
            <div className="mb-3 flex flex-col gap-2 md:flex-row md:items-end md:justify-between">
              <div>
                <h1 className="text-xl font-bold tracking-tight">중환자실 나이트 전용 스케줄러 MVP</h1>
                <p className="text-sm text-slate-600">FastAPI + OR-Tools + Next.js</p>
              </div>
            </div>
            <nav className="flex flex-wrap gap-2 text-sm font-semibold">
              <Link className="rounded-lg bg-indigo-700 px-3 py-1.5 text-white" href="/staff">
                인원관리
              </Link>
              <Link className="rounded-lg bg-sky-700 px-3 py-1.5 text-white" href="/requests">
                요청 입력
              </Link>
              <Link className="rounded-lg bg-slate-900 px-3 py-1.5 text-white" href="/settings">
                설정
              </Link>
              <Link className="rounded-lg bg-emerald-700 px-3 py-1.5 text-white" href="/schedule">
                스케줄 생성
              </Link>
              <Link className="rounded-lg bg-violet-700 px-3 py-1.5 text-white" href="/night-edit">
                나이트근무 수정
              </Link>
            </nav>
          </header>
          <main>{children}</main>
        </div>
      </body>
    </html>
  );
}

