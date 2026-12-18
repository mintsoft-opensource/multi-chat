"use client";

import { useState } from "react";
import clsx from "clsx";
import { Eye, EyeOff, KeyRound, Trash2 } from "lucide-react";
import type { AgentDef, EnvSpec } from "@/lib/agents";
import { useApp } from "@/lib/store";
import { AgentTip, Button, IconButton, fieldClass } from "./ui";

/**
 * 환경 변수 하나(API 키·엔드포인트)의 저장 상태와 입력.
 * 값은 OS 자격 증명 저장소로 바로 가고, 화면에는 끝 4자리 미리보기만 남는다.
 */
export function SecretField({ spec, agents, compact }: { spec: EnvSpec; agents?: AgentDef[]; compact?: boolean }) {
  const status = useApp((s) => s.secrets[spec.name]);
  const { saveSecret, removeSecret } = useApp.getState();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stored = !!status?.stored;
  const open = editing || !stored;

  const save = async () => {
    if (!value.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await saveSecret(spec.name, value);
      setValue("");
      setEditing(false);
      setShow(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await removeSecret(spec.name);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={clsx("space-y-2", !compact && "py-4")}>
      <div className="flex items-start gap-4">
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[13.5px] font-medium text-fg">{spec.label}</span>
            <code className="font-mono text-[12px] text-fg-3">{spec.name}</code>
          </p>
          {spec.hint && <p className="mt-0.5 text-xs leading-5 text-fg-3">{spec.hint}</p>}
        </div>
        {agents && agents.length > 0 && (
          <p
            className="flex max-w-[45%] shrink-0 flex-wrap items-center justify-end gap-x-3 gap-y-0.5 pt-0.5 text-xs text-fg-2"
            title={`이 값을 쓰는 에이전트: ${agents.map((a) => a.name).join(", ")}`}
          >
            {agents.slice(0, 3).map((a) => (
              <span key={a.id} className="flex items-center gap-1.5">
                <AgentTip color={a.color} size={8} />
                {a.name}
              </span>
            ))}
            {agents.length > 3 && <span className="text-fg-3">외 {agents.length - 3}개</span>}
          </p>
        )}
      </div>

      {stored && !editing ? (
        <div className="flex items-center gap-2">
          <span className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md bg-chassis px-2.5 shadow-[inset_0_0_0_1px_var(--color-line-2)]">
            <KeyRound className="size-3.5 shrink-0 text-ok" />
            <span className="truncate font-mono text-[12.5px] text-fg-2">{status?.preview}</span>
            <span className="ml-auto shrink-0 text-xs text-fg-3">저장됨</span>
          </span>
          <Button onClick={() => setEditing(true)}>변경</Button>
          <IconButton label={`${spec.name} 삭제`} className="size-8" onClick={() => void remove()} disabled={busy}>
            <Trash2 />
          </IconButton>
        </div>
      ) : (
        open && (
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <span className="relative min-w-0 flex-1">
              <input
                type={spec.secret && !show ? "password" : "text"}
                value={value}
                autoComplete="off"
                spellCheck={false}
                aria-label={`${spec.label} (${spec.name})`}
                placeholder={
                  status?.system ? "시스템 환경 변수 값을 사용 중입니다. 여기 저장하면 대신 씁니다" : spec.secret ? "키 붙여넣기" : "값 입력"
                }
                onChange={(e) => setValue(e.target.value)}
                className={clsx(fieldClass, "font-mono text-[12.5px] placeholder:font-sans", spec.secret && "pr-9")}
              />
              {spec.secret && (
                <button
                  type="button"
                  aria-label={show ? "가리기" : "보기"}
                  title={show ? "가리기" : "보기"}
                  onClick={() => setShow((v) => !v)}
                  className="absolute top-1/2 right-1 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded text-fg-3 hover:bg-raised hover:text-fg"
                >
                  {show ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>
              )}
            </span>
            {/* 값을 넣어야 저장 버튼이 나타난다 — 빈 칸마다 비활성 버튼이 줄 서지 않게 */}
            {value.trim() && (
              <Button type="submit" variant="primary" disabled={busy}>
                저장
              </Button>
            )}
            {editing && (
              <Button variant="ghost" onClick={() => (setEditing(false), setValue(""))}>
                취소
              </Button>
            )}
          </form>
        )
      )}
      {error && <p className="text-xs text-danger-fg">{error}</p>}
    </div>
  );
}
