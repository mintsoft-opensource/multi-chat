"use client";

import dynamic from "next/dynamic";

// 데스크톱 앱이라 SSR 이 필요 없다. localStorage 복원과의 하이드레이션 불일치도 피한다.
const App = dynamic(() => import("@/components/App"), { ssr: false });

export default function Page() {
  return <App />;
}
