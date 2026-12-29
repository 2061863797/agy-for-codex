<#
.SYNOPSIS
  把本目录注册为本地插件市场，并在 Codex 中安装 agy for Codex 插件。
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
$marketplace = 'agy-for-codex-local'
$plugin = 'agy-for-codex'
$legacyMarketplace = 'antigravity-local'
$legacyPlugin = 'antigravity-mcp'

if (-not (Test-Path -LiteralPath (Join-Path $root 'plugins\agy-for-codex\runtime\dist\index.js'))) {
  throw '安装包不完整：缺少 plugins\agy-for-codex\runtime。请完整解压 ZIP 后在解压目录中运行本脚本。'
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
  if ($DryRun) { Write-Warning '未找到 codex 命令。正式安装前请先安装 Codex CLI。' }
  else { throw '未找到 codex 命令。请先安装 Codex CLI。' }
}

function Invoke-Step([string]$Executable, [string[]]$Arguments) {
  Write-Host ('> ' + $Executable + ' ' + (($Arguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '))
  if ($DryRun) { return }
  & $Executable @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Executable 执行失败（退出码 $LASTEXITCODE）。" }
}

# 同名或旧名市场已注册时不覆盖，避免静默安装旧目录中的旧版本或重复注册相同工具。
function Get-RegisteredMarketplaces {
  if ($DryRun) { return @() }
  $lines = & codex plugin marketplace list
  if ($LASTEXITCODE -ne 0) { throw "codex plugin marketplace list 执行失败（退出码 $LASTEXITCODE）。" }
  return @($lines | ForEach-Object { ($_ -split '\s+')[0] } | Where-Object { $_ })
}

Write-Host "`n== Codex =="
$registered = Get-RegisteredMarketplaces
if ($registered -contains $legacyMarketplace) {
  throw @"
Codex 已注册旧名称插件市场 $legacyMarketplace。为避免与 $plugin 重复注册相同的 antigravity_* 工具，请先结束活动任务并运行：
  codex plugin remove $legacyPlugin@$legacyMarketplace
  codex plugin marketplace remove $legacyMarketplace
然后重新运行本脚本。
"@
}
if ($registered -contains $marketplace) {
  throw @"
Codex 已注册名为 $marketplace 的插件市场（可能指向旧版本目录）。如需升级，请先运行：
  codex plugin remove $plugin@$marketplace
  codex plugin marketplace remove $marketplace
然后重新运行本脚本。
"@
}
Invoke-Step 'codex' @('plugin', 'marketplace', 'add', $root)
Invoke-Step 'codex' @('plugin', 'add', "$plugin@$marketplace")

if ($DryRun) { Write-Host "`n（DryRun：以上命令未执行）" }
else {
  Write-Host "`n安装完成。请重启 Codex 或重新连接 MCP，确认可以看到四个 antigravity 工具。"
  Write-Host '不要移动或删除本目录：Codex 的插件市场登记在这里。'
}
