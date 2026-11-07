<#
.SYNOPSIS
  FluxGate L3 测试看门狗：超时后自动关闭 TUN、停止内核与服务、恢复系统代理，不依赖执行测试的 agent 是否在线。

.DESCRIPTION
  L3 测试（TUN、服务安装）会接管全局流量。执行测试的 agent 自己也可能通过代理联网，一旦网络被搞断，
  它就没法执行恢复步骤。所以测试开始前，先以管理员身份把本脚本作为独立进程启动；
  测试顺利结束时创建 disarm 文件解除，否则到点自动恢复。

  启动（管理员 PowerShell 7）：
    Start-Process pwsh -Verb RunAs -WindowStyle Minimized -ArgumentList @(
      '-NoProfile', '-File', "$PWD\scripts\l3-watchdog.ps1", '-TimeoutMinutes', '20')

  控制文件都在 $env:TEMP\fluxgate-l3\ 下：
    disarm      创建后看门狗直接退出，不做任何恢复（测试已正常收尾时用）
    restore-now 创建后立即执行恢复（不必等到超时）
    watchdog.log 每一步动作的记录
    proxy-backup.reg 启动时导出的系统代理注册表

  恢复动作只针对 FluxGate 自己的服务名和安装路径，绝不碰 FlClash 等其他程序。
#>
param(
  [int]$TimeoutMinutes = 20,
  [string]$InstallDir = (Join-Path $env:ProgramFiles 'FluxGate')
)

$ErrorActionPreference = 'Continue'
$work = Join-Path $env:TEMP 'fluxgate-l3'
New-Item -ItemType Directory -Force -Path $work | Out-Null
$log = Join-Path $work 'watchdog.log'
$backup = Join-Path $work 'proxy-backup.reg'
$disarm = Join-Path $work 'disarm'
$restoreNow = Join-Path $work 'restore-now'
Remove-Item -Force -ErrorAction SilentlyContinue $disarm, $restoreNow

function Write-Log([string]$msg) {
  $line = '{0:yyyy-MM-dd HH:mm:ss} {1}' -f (Get-Date), $msg
  Add-Content -Path $log -Value $line -Encoding utf8
  Write-Host $line
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
  [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Log '错误：必须以管理员身份运行（停止服务需要管理员权限）'
  exit 1
}

# 1. 启动时备份系统代理（整个 Internet Settings 键，含 Connections\DefaultConnectionSettings 二进制值）
$regKey = 'HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
reg.exe export $regKey $backup /y | Out-Null
if ($LASTEXITCODE -ne 0) {
  Write-Log "错误：导出系统代理注册表失败（$LASTEXITCODE），为安全起见不继续"
  exit 1
}
Write-Log "已备份系统代理注册表 -> $backup；超时 $TimeoutMinutes 分钟；安装目录 $InstallDir"

# 让已运行的程序重新读取代理设置（等价于 App 里的 INTERNET_OPTION_SETTINGS_CHANGED / REFRESH）
Add-Type -Namespace FluxGateL3 -Name WinInet -MemberDefinition @'
[DllImport("wininet.dll", SetLastError = true)]
public static extern bool InternetSetOption(System.IntPtr hInternet, int dwOption, System.IntPtr lpBuffer, int dwBufferLength);
'@

function Invoke-Restore([string]$reason) {
  Write-Log "开始恢复（原因：$reason）"

  # 2. 停止服务：内核在服务的 Job 对象里，会随服务一起结束，TUN 网卡随之移除
  $svc = Get-Service -Name 'fluxgate-svc' -ErrorAction SilentlyContinue
  if ($svc) {
    if ($svc.Status -ne 'Stopped') {
      sc.exe stop fluxgate-svc | Out-Null
      for ($i = 0; $i -lt 30 -and (Get-Service fluxgate-svc).Status -ne 'Stopped'; $i++) { Start-Sleep -Milliseconds 500 }
    }
    Write-Log "fluxgate-svc 状态：$((Get-Service fluxgate-svc).Status)"
  } else {
    Write-Log 'fluxgate-svc 未安装，跳过'
  }

  # 3. 只按 FluxGate 的精确路径结束进程：App 会在服务消失后重新启用系统代理，必须先停掉它
  $targets = @(
    (Join-Path $InstallDir 'FluxGate.exe'),
    (Join-Path $InstallDir 'fluxgate-svc.exe'),
    (Join-Path $InstallDir 'resources\mihomo.exe')
  )
  Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and ($targets -contains $_.ExecutablePath) } | ForEach-Object {
    Write-Log "结束进程 $($_.ProcessId) $($_.ExecutablePath)"
    taskkill.exe /PID $_.ProcessId /T /F | Out-Null
  }

  # 4. 恢复系统代理注册表并通知 WinINet
  reg.exe import $backup 2>&1 | Out-Null
  Write-Log "导入系统代理备份，退出码 $LASTEXITCODE"
  [FluxGateL3.WinInet]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0) | Out-Null  # SETTINGS_CHANGED
  [FluxGateL3.WinInet]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0) | Out-Null  # REFRESH

  # 5. 记录收尾状态，方便事后核对
  $tun = Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Name -eq 'FluxGate' -or $_.InterfaceDescription -like '*FluxGate*' }
  Write-Log ("FluxGate TUN 网卡残留：{0}" -f ($(if ($tun) { $tun.Name -join ',' } else { '无' })))
  $proxy = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
  Write-Log "当前系统代理：ProxyEnable=$($proxy.ProxyEnable) ProxyServer=$($proxy.ProxyServer)"
  Write-Log '恢复完成'
}

$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
while ((Get-Date) -lt $deadline) {
  if (Test-Path $disarm) {
    Write-Log '收到 disarm，测试已正常收尾，看门狗退出，不做恢复'
    exit 0
  }
  if (Test-Path $restoreNow) {
    Invoke-Restore '收到 restore-now'
    exit 0
  }
  Start-Sleep -Seconds 2
}
Invoke-Restore "超时 $TimeoutMinutes 分钟"
