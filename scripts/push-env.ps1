<#
.SYNOPSIS
  把本地 env 文件里的变量批量写入 Railway 服务（替代在面板逐条手填）。

.DESCRIPTION
  设计意图：生产配置的「写入方式」应当可重复、可 review、可再执行，
  而不是一次性手工点击。变量值存放在本地 env 文件（被 .gitignore 的
  `*.env*` 规则覆盖，不会进仓库），由本脚本经 Railway CLI 推送。

  为什么不用面板：
    - 面板是 staged changes，需要人盯着点 Deploy，且没有 diff 可回溯；
    - 逐条保存容易漏项，且 AI_PROVIDER=real 与 API_KEY 分两次写会出现
      「三档全被 filter 过滤」的空窗期。

  为什么不用 railway.toml：
    该文件只承载 build/deploy 段，不含变量；且 Config as Code 已被官方
    弃用（2027-01-01 停止读取），替代品是 .railway/railway.ts。

.PARAMETER EnvFile
  变量来源文件，默认 .env.production（建议 git 忽略）。

.PARAMETER Service
  目标服务名，默认 web。必须显式指定，否则 CLI 会写到当前目录 linked 的服务上。

.PARAMETER Environment
  目标环境名，默认 production。

.PARAMETER SkipDeploys
  只写入变量、不触发部署（变量进入 staged 状态）。

.PARAMETER DryRun
  只解析并打印将要写入的键（敏感键掩码），不调用 CLI。

.EXAMPLE
  ./scripts/push-env.ps1 -DryRun

.EXAMPLE
  ./scripts/push-env.ps1 -SkipDeploys

.NOTES
  前置条件：已执行 `npx @railway/cli login`，且该账号对目标项目有写权限。
#>
[CmdletBinding()]
param(
  [string]$EnvFile = ".env.production",
  [string]$Service = "web",
  [string]$Environment = "production",
  [switch]$SkipDeploys,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

# ── 1. 读取并解析 env 文件 ────────────────────────────────────
if (-not (Test-Path -LiteralPath $EnvFile)) {
  throw "找不到变量文件：$EnvFile`n请先创建该文件（内容格式同 .env.example），或通过 -EnvFile 指定路径。"
}

$values = [ordered]@{}

foreach ($rawLine in Get-Content -LiteralPath $EnvFile -Encoding utf8) {
  $line = $rawLine.Trim()

  # 跳过空行与注释
  if ($line -eq "" -or $line.StartsWith("#")) { continue }

  $eq = $line.IndexOf("=")
  if ($eq -lt 1) {
    Write-Warning "跳过无法解析的行：$line"
    continue
  }

  $key = $line.Substring(0, $eq).Trim()
  $value = $line.Substring($eq + 1).Trim()

  # 去掉成对包裹的引号（Railway 面板显示时也会带引号，但存储值不含引号）
  if ($value.Length -ge 2) {
    $first = $value[0]
    $last = $value[$value.Length - 1]
    if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
      $value = $value.Substring(1, $value.Length - 2)
    }
  }

  # RAILWAY_* 是平台注入的只读变量，覆盖会引发难以排查的问题
  if ($key -like "RAILWAY_*") {
    Write-Warning "跳过平台保留变量：$key"
    continue
  }

  if ($values.Contains($key)) { Write-Warning "重复定义，后者覆盖前者：$key" }
  $values[$key] = $value
}

if ($values.Count -eq 0) { throw "$EnvFile 中没有解析到任何变量。" }

# ── 2. 防呆校验 ──────────────────────────────────────────────
# AI_PROVIDER=real 时，若任一档位的 API_KEY 为空，ai-gateway.ts 的
# buildModelProviders() 会用 filter 把该档位静默剔除；三档全空则等于
# 没有任何可用模型，生产直接从「假文案」变成「全部报错」。
if ($values["AI_PROVIDER"] -eq "real") {
  $slotKeys = @(
    "AI_PRIMARY_API_KEY",
    "AI_2nd_API_KEY",
    "AI_3rd_API_KEY"
  )
  # 每个档位 Key 对应的 provider 变量，用于判断是否可复用 ARENA_API_KEY
  $slotProviders = @{
    "AI_PRIMARY_API_KEY" = "AI_PRIMARY_PROVIDER"
    "AI_2nd_API_KEY"     = "AI_2nd_PROVIDER"
    "AI_3rd_API_KEY"     = "AI_3rd_PROVIDER"
  }
  $emptySlots = @()
  foreach ($slotKey in $slotKeys) {
    $slotValue = $values[$slotKey]
    $providerName = $values[$slotProviders[$slotKey]]
    # Arena 档位的 Key 可以留空，ai-gateway 会回退到 ARENA_API_KEY
    $usesArenaKey = $providerName -eq "arena" -and -not [string]::IsNullOrWhiteSpace($values["ARENA_API_KEY"])
    if ([string]::IsNullOrWhiteSpace($slotValue) -and -not $usesArenaKey) { $emptySlots += $slotKey }
  }
  if ($emptySlots.Count -gt 0) {
    throw "AI_PROVIDER=real 但以下档位的 API_KEY 为空，拒绝执行：$($emptySlots -join ', ')`n这些档位会被静默跳过，请补齐 Key（或先保持 AI_PROVIDER=fake）。"
  }
}

# 同一网关多档共用一把 Key 时，用引用变量避免三处重复维护
if ($values.Contains("OPENROUTER_API_KEY") -and [string]::IsNullOrWhiteSpace($values["OPENROUTER_API_KEY"])) {
  throw "OPENROUTER_API_KEY 存在但为空，请填入真实 Key 或删除该行。"
}

# ── 3. 打印计划 ──────────────────────────────────────────────
$sensitivePattern = "(KEY|TOKEN|SECRET|PASSWORD)"
Write-Host ""
Write-Host "目标：服务 $Service / 环境 $Environment" -ForegroundColor Cyan
Write-Host "来源：$EnvFile（$($values.Count) 个变量）" -ForegroundColor Cyan
Write-Host ""
foreach ($key in $values.Keys) {
  $value = $values[$key]
  # 纯引用变量（${{XXX}}）本身不是密钥，照实打印便于核对引用是否写对
  $isPureReference = $value -match '^\$\{\{[^}]+\}\}$'
  if ($key -match $sensitivePattern -and -not $isPureReference) {
    $masked = if ($value.Length -gt 8) { $value.Substring(0, 4) + "***" + "(len=$($value.Length))" } else { "***(len=$($value.Length))" }
    Write-Host ("  {0,-24} = {1}" -f $key, $masked)
  }
  else {
    Write-Host ("  {0,-24} = {1}" -f $key, $value)
  }
}
Write-Host ""

if ($DryRun) {
  Write-Host "DryRun：未调用 Railway CLI，未写入任何变量。" -ForegroundColor Yellow
  return
}

# ── 4. 调用 Railway CLI 批量写入 ─────────────────────────────
# 一次 variable set 传全部键值，避免逐条写入触发多次重新部署。
$cliArgs = @("@railway/cli", "variable", "set")
foreach ($key in $values.Keys) { $cliArgs += "$key=$($values[$key])" }
$cliArgs += @("--service", $Service, "--environment", $Environment)
if ($SkipDeploys) { $cliArgs += "--skip-deploys" }

Write-Host "执行：npx $($cliArgs -join ' ')" -ForegroundColor DarkGray
& npx --yes @cliArgs
if ($LASTEXITCODE -ne 0) {
  throw "Railway CLI 执行失败（exit=$LASTEXITCODE）。请先确认已登录：npx @railway/cli whoami"
}

if ($SkipDeploys) {
  Write-Host "已写入并进入 staged 状态；需在面板或下次部署时生效。" -ForegroundColor Yellow
}
else {
  Write-Host "已写入并触发部署。" -ForegroundColor Green
}
