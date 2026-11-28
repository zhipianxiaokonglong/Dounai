# 检查可执行文件是否与当前 HEAD 匹配，并提示旧包。
#
# 背景（F-05）：仓库里/旁边可能同时存在多个 dounai.exe，接手者容易用错。

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$current = Join-Path $root 'dounai.exe'
$built = Join-Path $root 'apps\desktop\src-tauri\target\release\dounai.exe'
$legacy = Join-Path (Split-Path -Parent $root) 'DounaiUI\dounai.exe'

$headDate = $null
try {
    $headText = git -C $root log -1 --format=%cI
    if ($headText) { $headDate = [DateTimeOffset]::Parse($headText).LocalDateTime }
}
catch {
    Write-Host '无法读取 git HEAD 时间，跳过新旧比较' -ForegroundColor Yellow
}

function Show-Artifact([string]$label, [string]$path) {
    if (-not (Test-Path $path)) {
        Write-Host ("[{0}] 不存在：{1}" -f $label, $path) -ForegroundColor DarkGray
        return $null
    }
    $item = Get-Item $path
    Write-Host ("[{0}] {1}  {2:N2} MB  {3:yyyy-MM-dd HH:mm}" -f `
        $label, $item.FullName, ($item.Length / 1MB), $item.LastWriteTime) -ForegroundColor Green
    return $item
}

$currentItem = Show-Artifact 'deployed' $current
$builtItem = Show-Artifact 'build' $built
$legacyItem = Show-Artifact 'legacy' $legacy

$failures = @()

if ($headDate) {
    foreach ($item in @($currentItem, $builtItem)) {
        if ($item -and $item.LastWriteTime -lt $headDate) {
            $failures += "$($item.FullName) 早于 HEAD（$headDate）"
        }
    }
}

if ($legacyItem -and $currentItem -and $legacyItem.LastWriteTime -lt $currentItem.LastWriteTime) {
    Write-Host '[legacy] 提示：DounaiUI 下是旧包，不要用于验收' -ForegroundColor Yellow
}

$previous = $ErrorActionPreference
$ErrorActionPreference = 'SilentlyContinue'
& git -C $root ls-files --error-unmatch manifest.json *> $null
$manifestTracked = ($LASTEXITCODE -eq 0)
$ErrorActionPreference = $previous

if ($manifestTracked) {
    $failures += 'manifest.json 已被 git 跟踪（应为本机导入清单）'
}

if ($failures.Count -gt 0) {
    Write-Host ''
    Write-Host '产物检查失败：' -ForegroundColor Red
    $failures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
    exit 1
}

Write-Host ''
Write-Host '产物检查通过：当前 exe 不早于 HEAD。' -ForegroundColor Green
