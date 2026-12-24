/**
 * 파일·이미지 첨부 — 전송창(동시 질문)에서만 쓴다. 파일은 백엔드가 앱의 첨부 폴더로 복사해 두고,
 * CLI 에는 그 사본의 절대 경로를 프롬프트 머리말로 알려 준다 (Codex 는 이미지를 --image 로도 넘긴다).
 */
import { t as tr } from "./i18n";
import type { Attachment } from "./tools";

/** 전송창에 한 번에 넣어 둘 수 있는 첨부 수. */
export const MAX_ATTACHMENTS = 10;

/** 프롬프트 앞에 붙이는 첨부 목록 (절대 경로, 한 줄에 하나). 첨부가 없으면 빈 글. */
export function attachmentsPreamble(list: readonly Attachment[] | undefined): string {
  if (!list?.length) return "";
  return `${tr("attach.preamble")}\n${list.map((a) => `- ${a.path}`).join("\n")}\n\n`;
}

/** 첨부 중 이미지의 경로 (이미지를 인자로 받는 CLI 용). */
export const imagePaths = (list: readonly Attachment[] | undefined): string[] =>
  (list ?? []).filter((a) => a.kind === "image").map((a) => a.path);

/** 파일에서 읽은 첨부 목록 — 모양이 맞는 것만 남긴다. 남는 것이 없으면 undefined. */
export function reviveAttachments(raw: unknown): Attachment[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw.filter(
    (a): a is Attachment =>
      !!a && typeof a === "object" && typeof a.path === "string" && typeof a.name === "string",
  );
  return list.length
    ? list.map((a) => ({
        path: a.path,
        name: a.name,
        size: typeof a.size === "number" ? a.size : 0,
        kind: a.kind === "image" ? "image" : "file",
      }))
    : undefined;
}
