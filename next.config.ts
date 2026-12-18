import type { NextConfig } from "next";

// Tauri 는 정적 파일(out/)을 싣는다 → 서버 기능 없는 static export.
const nextConfig: NextConfig = {
  output: "export",
  images: { unoptimized: true },
  devIndicators: false,
  reactStrictMode: true,
};

export default nextConfig;
