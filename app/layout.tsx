import type { Metadata } from "next";
// 한글·영문을 한 서체로 — 시스템 폴백(맑은 고딕 + Segoe UI) 혼용을 막는다. 동적 서브셋이라 쓰는 글자만 받는다.
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Multi Chat",
  description: "여러 AI 코딩 CLI 에 한 번에 질문하기",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ko">
      <body>{children}</body>
    </html>
  );
}
