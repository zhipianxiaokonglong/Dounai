# 检查三个上游是否只监听回环地址。
#
# 这不是替代认证/隔离，只是防止「本机单用户」被误改成「局域网可访问」。

$ErrorActionPreference = 'Stop'
$ports = 8101, 8102, 8103
$failures = @()

foreach ($port in $ports) {
    $listeners = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
    if (-not $listeners) {
        Write-Host ("[{0}] 未监听（未启动或端口不同）" -f $port) -ForegroundColor DarkGray
        continue
    }
    foreach ($listener in $listeners) {
        $address = $listener.LocalAddress
        $loopback = $address -in @('127.0.0.1', '::1', '0:0:0:0:0:0:0:1')
        if (-not $loopback) {
            $failures += "[$port] 监听在 $address，不是回环地址"
            Write-Host ("[{0}] 警告：监听 {1}" -f $port, $address) -ForegroundColor Red
        }
        else {
            Write-Host ("[{0}] OK：{1}" -f $port, $address) -ForegroundColor Green
        }
    }
}

# Tauri 侧代理必须继续拒绝非回环目标。
$proxy = Join-Path $PSScriptRoot '..\apps\desktop\src-tauri\src\proxy.rs'
if (Test-Path $proxy) {
    $text = Get-Content $proxy -Raw
    if ($text -match 'is_loopback') {
        Write-Host '[proxy] OK：存在回环校验' -ForegroundColor Green
    }
    else {
        $failures += '[proxy] 未找到 is_loopback 校验'
    }
}

if ($failures.Count -gt 0) {
    Write-Host ''
    Write-Host '安全检查失败：' -ForegroundColor Red
    $failures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
    exit 1
}

Write-Host ''
Write-Host '安全检查通过：上游仅监听回环。' -ForegroundColor Green
