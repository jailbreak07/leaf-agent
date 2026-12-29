; Each hook runs immediately before Tauri's CheckIfAppIsRunning. Only open
; the resident's event, so first installs and legacy hosts never wait.
!define LEAF_SHUTDOWN_POLL_MS 100
!define LEAF_SHUTDOWN_IDLE_POLLS 85
!define LEAF_SHUTDOWN_BUSY_POLLS 1800
!define LEAF_FILE_UNLOCK_POLLS 100

!macro _LeafPopShutdownRegs
  Pop $8
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro LeafProbeFileWritable FILEPATH LOCKED_VAR
  ${If} ${FileExists} "${FILEPATH}"
    ; Non-destructive exclusive write probe: GENERIC_WRITE (0x40000000), dwShareMode=0,
    ; OPEN_EXISTING (3), FILE_ATTRIBUTE_NORMAL (0x80). Fails while Windows kernel still
    ; holds an active PE image section or open handle on the executable.
    System::Call 'kernel32::CreateFileW(w "${FILEPATH}", i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p.r7 ?e'
    Pop $8
    ${If} $7 P<> -1
    ${AndIf} $7 P<> 0
      System::Call 'kernel32::CloseHandle(p r7)'
    ${ElseIf} $8 == 32
    ${OrIf} $8 == 33
      ; ERROR_SHARING_VIOLATION (32) or ERROR_LOCK_VIOLATION (33)
      StrCpy ${LOCKED_VAR} 1
    ${ElseIf} $8 == 5
      ; ERROR_ACCESS_DENIED (5): treat as transient lock (e.g. STATUS_DELETE_PENDING)
      ; unless FILE_ATTRIBUTE_READONLY (0x01) is set on disk.
      System::Call 'kernel32::GetFileAttributesW(w "${FILEPATH}") i.r7'
      ${If} $7 != -1
        IntOp $7 $7 & 1
        ${If} $7 == 0
          StrCpy ${LOCKED_VAR} 1
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro LeafShutdownBeforeReplace
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  Push $8
  StrCpy $3 0
  StrCpy $4 0
  StrCpy $5 0
  StrCpy $6 0

  ; EVENT_MODIFY_STATE (0x0002), non-inheritable, current logon session only.
  System::Call 'kernel32::OpenEventW(i 0x0002, i 0, w "Local\${BUNDLEID}.UpgradeShutdown") p.r2'
  ${If} $2 P<> 0
    ; Advertise installer liveness so the resident host can automatically cancel
    ; update drain if the installer closes or is aborted before tasks finish.
    System::Call 'kernel32::CreateEventW(p 0, i 1, i 1, w "Local\${BUNDLEID}.UpgradeInstallerActive") p.r5'
    ; SYNCHRONIZE | EVENT_MODIFY_STATE (0x00100002) for host->installer handshake events.
    System::Call 'kernel32::OpenEventW(i 0x00100002, i 0, w "Local\${BUNDLEID}.UpgradeDeferred") p.r3'
    ${If} $3 P<> 0
      System::Call 'kernel32::ResetEvent(p r3)'
    ${EndIf}
    System::Call 'kernel32::OpenEventW(i 0x00100002, i 0, w "Local\${BUNDLEID}.UpgradeCancelled") p.r4'
    ${If} $4 P<> 0
      System::Call 'kernel32::ResetEvent(p r4)'
    ${EndIf}

    System::Call 'kernel32::SetEvent(p r2) i.r1'
    ${If} $1 != 0
      ; Match Tauri's per-user process check. Allow 5 s for both children in
      ; parallel plus 2 s for the native event loop and process exit when idle.
      ; If the host signals UpgradeDeferred (active tasks + QuitGuard / drain),
      ; extend into the generous busy-wait window instead of hard-killing at 7 s.
      StrCpy $1 ${LEAF_SHUTDOWN_IDLE_POLLS}
      ${Do}
        nsis_tauri_utils::FindProcessCurrentUser "${MAINBINARYNAME}.exe"
        Pop $0
        ${If} $0 != 0
          ${ExitDo}
        ${EndIf}

        ; If the user explicitly cancelled in NativeQuitConfirmationDialog, abort
        ; cleanly so Tauri's CheckIfAppIsRunning never force-kills active tasks.
        ${If} $4 P<> 0
          System::Call 'kernel32::WaitForSingleObject(p r4, i 0) i.r0'
          ${If} $0 == 0
            StrCpy $6 2
            ${ExitDo}
          ${EndIf}
        ${EndIf}

        ; If the host deferred shutdown because tasks are running or draining,
        ; switch once to the generous wait window and show clear wait status.
        ${If} $6 == 0
        ${AndIf} $3 P<> 0
          System::Call 'kernel32::WaitForSingleObject(p r3, i 0) i.r0'
          ${If} $0 == 0
            StrCpy $6 1
            StrCpy $1 ${LEAF_SHUTDOWN_BUSY_POLLS}
            DetailPrint "Leaf Agent has active tasks running. Waiting for confirmation or active tasks to finish..."
          ${EndIf}
        ${EndIf}

        Sleep ${LEAF_SHUTDOWN_POLL_MS}
        IntOp $1 $1 - 1

        ${If} $1 <= 0
        ${AndIf} $6 == 1
          ; Busy-wait window elapsed while tasks are still running. Never fall
          ; through into CheckIfAppIsRunning hard-kill in silent mode; in UI mode
          ; allow the user to keep waiting or abort cleanly.
          ${If} ${Silent}
            StrCpy $6 3
            ${ExitDo}
          ${ElseIf} ${Cmd} 'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Leaf Agent still has active tasks running. Click Retry to keep waiting, or Cancel to abort without interrupting running tasks." /SD IDCANCEL IDRETRY'
            StrCpy $1 ${LEAF_SHUTDOWN_BUSY_POLLS}
          ${Else}
            StrCpy $6 3
            ${ExitDo}
          ${EndIf}
        ${EndIf}
      ${LoopWhile} $1 > 0

      ; Reset any unconsumed manual-reset signal so a deferred or newly
      ; launched instance never observes a stale signaled event.
      System::Call 'kernel32::ResetEvent(p r2)'
    ${EndIf}

    ${If} $5 P<> 0
      System::Call 'kernel32::CloseHandle(p r5)'
    ${EndIf}
    ${If} $4 P<> 0
      System::Call 'kernel32::CloseHandle(p r4)'
    ${EndIf}
    ${If} $3 P<> 0
      System::Call 'kernel32::CloseHandle(p r3)'
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r2)'
  ${EndIf}

  ${If} $6 == 2
    !insertmacro _LeafPopShutdownRegs
    Abort "Installation cancelled because Leaf Agent has active tasks running."
  ${ElseIf} $6 == 3
    !insertmacro _LeafPopShutdownRegs
    Abort "Installation deferred because Leaf Agent still has active tasks running."
  ${EndIf}

  ; After leaf-desktop.exe exits, Windows Job Object termination and PE image-section
  ; unmapping for bundled node.exe and leaf-proc.exe complete asynchronously in kernel.
  ; Wait until all packaged binaries under $INSTDIR release their file locks before
  ; NSIS extracts replacements or deletes the installation directory.
  StrCpy $1 ${LEAF_FILE_UNLOCK_POLLS}
  StrCpy $2 0
  ${Do}
    StrCpy $0 0
    StrCpy $3 ""
    !insertmacro LeafProbeFileWritable "$INSTDIR\${MAINBINARYNAME}.exe" $0
    ${If} $0 != 0
    ${AndIf} $3 == ""
      StrCpy $3 "$INSTDIR\${MAINBINARYNAME}.exe"
    ${EndIf}
    !insertmacro LeafProbeFileWritable "$INSTDIR\resources\runtime\node\node.exe" $0
    ${If} $0 != 0
    ${AndIf} $3 == ""
      StrCpy $3 "$INSTDIR\resources\runtime\node\node.exe"
    ${EndIf}
    !insertmacro LeafProbeFileWritable "$INSTDIR\resources\runtime\bin\leaf-proc.exe" $0
    ${If} $0 != 0
    ${AndIf} $3 == ""
      StrCpy $3 "$INSTDIR\resources\runtime\bin\leaf-proc.exe"
    ${EndIf}
    ${If} $0 == 0
      ${ExitDo}
    ${EndIf}
    ${If} $2 == 0
      StrCpy $2 1
      DetailPrint "Waiting for Leaf Agent runtime processes (node.exe / leaf-proc.exe) to release file locks..."
    ${EndIf}
    Sleep ${LEAF_SHUTDOWN_POLL_MS}
    IntOp $1 $1 - 1
    ; Never silently fall through after 10s while $INSTDIR runtime binaries remain locked,
    ; which would overwrite leaf-desktop.exe first and fail mid-extraction on node.exe / leaf-proc.exe.
    ${If} $1 <= 0
    ${AndIf} $0 != 0
      ${If} ${Silent}
        !insertmacro _LeafPopShutdownRegs
        Abort "Installation aborted because Leaf Agent runtime binaries under $INSTDIR are still locked ($3)."
      ${ElseIf} ${Cmd} 'MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Leaf Agent runtime binary is still in use and cannot be replaced yet:$\r$\n$3$\r$\n$\r$\nClose any remaining Leaf Agent processes (or wait for antivirus scanning to finish) and click Retry, or click Cancel to abort cleanly without modifying $INSTDIR." /SD IDCANCEL IDRETRY'
        StrCpy $1 ${LEAF_FILE_UNLOCK_POLLS}
        StrCpy $2 0
      ${Else}
        !insertmacro _LeafPopShutdownRegs
        Abort "Installation aborted because Leaf Agent runtime binaries under $INSTDIR are still locked ($3)."
      ${EndIf}
    ${EndIf}
  ${LoopWhile} $1 > 0

  !insertmacro _LeafPopShutdownRegs
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; A fresh install has no resident executable to replace at this location.
  ${If} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    !insertmacro LeafShutdownBeforeReplace
  ${EndIf}
!macroend

; The upgrade wizard can run the previously installed uninstaller first.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro LeafShutdownBeforeReplace
!macroend

; Register leaf:// deep-link protocol handler in SHCTX (HKCU/HKLM matching installMode).
!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr SHCTX "Software\Classes\leaf" "" "URL:Leaf Agent Protocol"
  WriteRegStr SHCTX "Software\Classes\leaf" "URL Protocol" ""
  WriteRegStr SHCTX "Software\Classes\leaf\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr SHCTX "Software\Classes\leaf\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey SHCTX "Software\Classes\leaf"
!macroend
