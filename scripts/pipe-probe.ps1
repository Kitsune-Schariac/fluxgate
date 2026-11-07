<#
.SYNOPSIS
  向 fluxgate-svc 管道发送 JSON 行请求并打印响应。用于验证「非 FluxGate.exe 的进程连接会被拒绝」（L3）。

.EXAMPLE
  # 连 SYSTEM 服务的管道（期望输出 {"kind":"error","message":"调用方未授权"}）
  pwsh -File scripts/pipe-probe.ps1 -Pipe fluxgate-svc -Lines '{"op":"ping"}'
#>
param(
  [Parameter(Mandatory = $true)][string[]]$Lines,
  # 不带 \\.\pipe\ 前缀；留空则连当前用户的降级模式管道
  [string]$Pipe = ''
)
if (-not $Pipe) {
  # 与 svc_proto::user_pipe_name 的编码规则一致
  $name = ''
  foreach ($c in $env:USERNAME.ToCharArray()) {
    if ([char]::IsAsciiLetterOrDigit($c)) { $name += [char]::ToLowerInvariant($c) } else { $name += ('u{0:x}' -f [int]$c) }
  }
  $Pipe = "fluxgate-svc-user-$name"
}
$client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $Pipe, [System.IO.Pipes.PipeDirection]::InOut)
$client.Connect(3000)
$utf8 = New-Object System.Text.UTF8Encoding($false)
$writer = New-Object System.IO.StreamWriter($client, $utf8)
$writer.AutoFlush = $true
$reader = New-Object System.IO.StreamReader($client, $utf8)
try {
  foreach ($l in $Lines) {
    $writer.Write($l + "`n")
    $resp = $reader.ReadLine()
    if ($null -eq $resp) { Write-Output '(服务关闭了连接)'; break }
    Write-Output $resp
  }
} catch {
  # 被拒绝时服务写完错误就断开，后续写入会报 Pipe is broken，属预期
  Write-Output "(连接已断开：$($_.Exception.Message))"
} finally {
  $client.Dispose()
}
