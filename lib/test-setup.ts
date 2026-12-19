import { beforeEach } from "vitest";
import { setLocale } from "./i18n";

// 기존 테스트는 한국어 문구를 확인한다. 시스템 언어(CI 는 대개 영어)와 무관하게 테스트마다 한국어로 되돌린다.
setLocale("ko");
beforeEach(() => setLocale("ko"));
