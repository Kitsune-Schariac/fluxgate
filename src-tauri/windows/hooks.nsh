; FluxGate NSIS 安装钩子：安装后注册并启动 fluxgate-svc，卸载前停止并删除（V6，L3 由 ZCode 实测）。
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
!macroend
