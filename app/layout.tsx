import type { Metadata } from "next";
// 한글·영문을 한 서체로 — 시스템 폴백(맑은 고딕 + Segoe UI) 혼용을 막는다. 동적 서브셋이라 쓰는 글자만 받는다.
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./globals.css";

export const metadata: Metadata = {
  title: "Multi Chat",
  description: "Ask several AI coding CLIs at once",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // 화면 언어는 앱이 뜬 뒤 설정에 맞춰 바꾼다 (lib/i18n setLocale) — 정적 HTML 의 값과 달라도 경고하지 않게.
    <html lang="ko" suppressHydrationWarning>
      <body>{children}</body>
    </html>
  );
}
