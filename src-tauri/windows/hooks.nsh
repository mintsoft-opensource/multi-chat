; Multi Chat 설치 프로그램 훅 (tauri.conf.json 의 bundle.windows.nsis.installerHooks).
;
; 제거 프로그램의 "앱 데이터 삭제"는 `RmDir /r` 로 앱 데이터를 지운다. NSIS 의 RmDir /r 은 junction 을 따라 들어가
; 그 너머의 내용까지 지운다 (NSIS 3.11·3.13 실측). 에이전트 작업 폴더(`<LOCALAPPDATA>\<bundle id>\worktrees`) 안에
; 원래 폴더의 node_modules 를 가리키는 연결이 남아 있으면 사용자 프로젝트의 node_modules 가 비워진다. 앱은 정상으로
; 끝날 때 연결을 끊지만(workspace::unlink_on_exit), 강제로 끝났으면(제거 프로그램의 RestartManager 강제 종료 포함)
; 남아 있을 수 있다.
;
; 그래서 템플릿의 앱 데이터 삭제를 이 훅이 대신한다 — 지우지 못하면 아무것도 지우지 않는다 (fail-closed):
; - PREUNINSTALL (앱이 돌고 있는지 보기 전): 아무것도 지우지 않는다. 체크 상태만 옮겨 두고 템플릿의 변수를 0 으로
;   돌려 템플릿 자신의 앱 데이터 삭제가 돌지 않게 한다. "앱이 실행 중" 대화에서 취소해도 잃는 것이 없다.
; - POSTUNINSTALL (앱을 닫고 앱 파일을 지운 뒤): `worktrees` 를 cmd 의 `rd /s /q` 로 지운다 — rd 는 junction 을
;   따라가지 않고 연결만 지운다 (실측). rd 의 종료 코드는 연결을 못 지워도 0 이라 (실측) 쓰지 않고, 남았는지로 본다.
;   남았으면 앱 데이터를 지우지 않고 알린다. 다 지워졌을 때만 템플릿과 같은 것을 같은 순서·같은 셸 문맥으로 지운다.
; Tauri CLI 를 올릴 때는 생성되는 installer.nsi 의 "Delete app data if the checkbox is selected" 블록이 아래와 같은지
; 다시 본다 (target/release/nsis/x64/installer.nsi).

Var MultiChatDeleteAppData

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $MultiChatDeleteAppData $DeleteAppDataCheckboxState
  StrCpy $DeleteAppDataCheckboxState 0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $MultiChatDeleteAppData = 1
  ${AndIf} $UpdateMode <> 1
    Push $0
    Push $1
    Push $2
    ; 템플릿과 같은 곳: `SetShellVarContext current` 의 $LOCALAPPDATA·$APPDATA. 레지스트리(SHCTX)는 지금 문맥으로
    ; 지우므로 경로만 읽고 문맥을 되돌린다.
    StrCpy $2 "current"
    ${If} ${ShellVarContextAll}
      StrCpy $2 "all"
    ${EndIf}
    SetShellVarContext current
    StrCpy $0 "$LOCALAPPDATA\${BUNDLEID}"
    StrCpy $1 "$APPDATA\${BUNDLEID}"
    ${If} $2 == "all"
      SetShellVarContext all
    ${EndIf}

    ${If} ${FileExists} "$0\worktrees\*.*"
      nsExec::Exec '"$SYSDIR\cmd.exe" /d /c rd /s /q "$0\worktrees"'
      Pop $2 ; 종료 코드는 쓰지 않는다 — 아래에서 남았는지 본다
    ${EndIf}

    ${If} ${FileExists} "$0\worktrees\*.*"
      DetailPrint "Multi Chat: app data was kept because the agent work folders could not be removed safely: $0"
      MessageBox MB_ICONEXCLAMATION|MB_OK "앱 데이터를 지우지 않았습니다. 에이전트 작업 폴더(worktrees)의 연결을 지우지 못했습니다 (다른 프로그램이 쓰는 중일 수 있습니다). 지금 지우면 연결된 원래 폴더의 파일까지 지워질 수 있습니다. 그 프로그램을 닫고 명령 프롬프트에서 아래 명령으로 지우세요 (앱 데이터를 지웁니다. 연결 너머의 원래 폴더는 건드리지 않습니다).$\r$\n$\r$\nApp data was kept: links in the agent work folders (worktrees) could not be removed, maybe because another program is using them, and deleting now could also delete files in the original folders. Close that program, then run these in Command Prompt (they delete the app data; the original folders behind the links are not touched).$\r$\n$\r$\nrd /s /q $\"$0$\"$\r$\nrd /s /q $\"$1$\"" /SD IDOK
      ${If} ${Silent}
        !ifmacrodef WriteErrorToConsole
          !insertmacro WriteErrorToConsole "Multi Chat: app data was kept because the agent work folders could not be removed safely: $0$\n"
        !endif
      ${EndIf}
    ${Else}
      ; 템플릿의 앱 데이터 삭제 블록과 같다.
      DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
      DeleteRegKey /ifempty SHCTX "${MANUKEY}"
      DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
      DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
      DeleteRegKey /ifempty HKCU "${MANUKEY}"
      SetShellVarContext current
      RmDir /r "$1"
      RmDir /r "$0"
    ${EndIf}
    Pop $2
    Pop $1
    Pop $0
  ${EndIf}
!macroend
