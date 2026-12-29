<#
.SYNOPSIS
  把本目录注册为本地插件市场，并在 Codex 中安装 Antigravity MCP 插件。
.PARAMETER DryRun
  只打印将要执行的命令，不做任何修改。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File install.ps1
#>
param(
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$marketplace = 'antigravity-local'
$plugin = 'antigravity-mcp'

if (-not (Test-Path -LiteralPath (Join-Path $root 'plugins\antigravity-mcp\runtime\dist\index.js'))) {
  throw '安装包不完整：缺少 plugins\antigravity-mcp\runtime。请完整解压 ZIP 后在解压目录中运行本脚本。'
}

# 运行环境检查：Node.js 是必需的，agy 缺失只提示（安装插件本身不需要 agy）。
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { throw '未找到 Node.js。请先安装 Node.js 20 或更高版本。' }
$nodeMajor = [int](((& node --version) -replace '^v', '') -split '\.')[0]
if ($nodeMajor -lt 20) { throw "Node.js 版本过低（当前 $(& node --version)），需要 20 或更高版本。" }
$agyFound = $env:AGY_PATH -or (Get-Command agy -ErrorAction SilentlyContinue) -or
  ($env:LOCALAPPDATA -and (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'agy\bin\agy.exe')))
if (-not $agyFound) { Write-Warning '未找到 agy。插件可以安装，但运行任务前需要安装并登录 agy，或设置 AGY_PATH。' }

if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
  throw '未找到 codex 命令。请先安装 Codex CLI。'
}

function Invoke-Step([string]$Executable, [string[]]$Arguments) {
  Write-Host ('> ' + $Executable + ' ' + (($Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '))
  if ($DryRun) { return }
  & $Executable @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Executable 执行失败（退出码 $LASTEXITCODE）。" }
}

# 同名市场已注册时不覆盖，避免静默安装旧目录中的旧版本。
function Test-Registered {
  if ($DryRun) { return $false }
  $lines = & codex plugin marketplace list
  return [bool]($lines | Where-Object { ($_ -split '\s+')[0] -eq $marketplace })
}

Write-Host "`n== Codex =="
if (Test-Registered) {
  throw "Codex 已注册名为 $marketplace 的插件市场（可能指向旧版本目录）。如需升级，先运行：codex plugin marketplace remove $marketplace，然后重新运行本脚本。"
}
Invoke-Step 'codex' @('plugin', 'marketplace', 'add', $root)
Invoke-Step 'codex' @('plugin', 'add', "$plugin@$marketplace")

if ($DryRun) { Write-Host "`n（DryRun：以上命令未执行）" }
else {
  Write-Host "`n安装完成。请重启客户端或重新连接 MCP，确认可以看到四个 antigravity 工具。"
  Write-Host '不要移动或删除本目录：Codex 的插件市场登记在这里。'
}
