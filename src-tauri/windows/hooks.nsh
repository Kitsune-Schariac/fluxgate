; FluxGate NSIS 安装钩子：安装后注册并启动 fluxgate-svc，卸载前停止并删除服务，卸载后按需删除数据目录（V6 已实测）。
; 安装包是整机安装（perMachine），钩子以管理员权限运行。

!macro NSIS_HOOK_PREINSTALL
  ; 覆盖安装 / 升级：旧服务正在运行时 fluxgate-svc.exe 与 mihomo.exe 被占用，文件无法覆盖，先停掉并删除
  IfFileExists "$INSTDIR\fluxgate-svc.exe" 0 +3
    DetailPrint "停止旧版 FluxGate 服务…"
    nsExec::ExecToLog '"$INSTDIR\fluxgate-svc.exe" uninstall'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  DetailPrint "注册 FluxGate 服务…"
  nsExec::ExecToLog '"$INSTDIR\fluxgate-svc.exe" install'
  Pop $0
  StrCmp $0 "0" +2
    MessageBox MB_ICONEXCLAMATION|MB_OK "FluxGate 服务注册失败（退出码 $0）。FluxGate 仍可使用，但 TUN 模式不可用。可以重新运行安装程序修复。"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  DetailPrint "删除 FluxGate 服务…"
  nsExec::ExecToLog '"$INSTDIR\fluxgate-svc.exe" uninstall'
  Pop $0

  ; Tauri 模板的「删除应用数据」只删 $APPDATA / $LOCALAPPDATA 下的 com.fluxgate.desktop（WebView2 数据），
  ; FluxGate 自己的三个数据目录要在这里补上。只在用户勾选时删除，升级（UpdateMode）时绝不删。
  ; 必须放在 PREUNINSTALL：此时 fluxgate-svc.exe 还没被删，服务也刚停掉，文件不再被占用。
  ; 不用 NSIS 的 RMDir /r：实测它会顺着目录内部的联接继续删，用户可借此让管理员权限的卸载删掉任意文件；
  ; purge-data 用 Rust 的 remove_dir_all，不穿透链接，且只接受最后一级名为 FluxGate 的目录
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    Push $R9
    ; 整机上下文的 $APPDATA 是 C:\ProgramData：服务模式的内核工作目录（含配置与服务日志）
    SetShellVarContext all
    StrCpy $R9 "$APPDATA\FluxGate"
    ; 当前用户：数据库与 App 日志（Roaming）、降级模式的内核工作目录（Local）
    SetShellVarContext current
    DetailPrint "删除 FluxGate 数据目录…"
    nsExec::ExecToLog '"$INSTDIR\fluxgate-svc.exe" purge-data "$R9" "$APPDATA\FluxGate" "$LOCALAPPDATA\FluxGate"'
    Pop $0
    ; 切回整机上下文：后面模板删除开始菜单 / 桌面快捷方式依赖它（perMachine 安装时模板用的是 all）
    SetShellVarContext all
    Pop $R9
  ${EndIf}
!macroend
