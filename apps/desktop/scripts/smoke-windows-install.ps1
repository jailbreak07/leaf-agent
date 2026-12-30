# Run only in the disposable windows-2022 job. Keep process handles open across
# quit so a forced TerminateProcess cannot pass as a graceful child exit.
$ErrorActionPreference = 'Stop'
$check = Join-Path $PSScriptRoot 'smoke-windows-install.mjs'
$version = (Get-Content -LiteralPath (Join-Path $PSScriptRoot '../src-tauri/tauri.conf.json') -Raw | ConvertFrom-Json).version
$out = (Resolve-Path 'leaf-trial-run/desktop-artifacts/windows').Path
$exe = node $check manifest $out
if ($LASTEXITCODE -ne 0) { throw 'Windows installer verification failed' }

$root = Join-Path $env:LOCALAPPDATA 'Leaf Agent'
if (Test-Path -LiteralPath $root) { throw 'Expected a clean Windows runner' }
$installer = Start-Process -FilePath $exe -ArgumentList '/S' -PassThru
if (!$installer.WaitForExit(180000)) {
    $installer.Kill($true)
    throw 'NSIS installation timed out'
}
if ($installer.ExitCode -ne 0) { throw "NSIS exit $($installer.ExitCode)" }
$runtime = Join-Path $root 'resources\runtime'
$node = Join-Path $runtime 'node\node.exe'
$app = Join-Path $root 'leaf-desktop.exe'
$staged = 'apps/desktop/src-tauri/resources/runtime/node/node.exe'
if ((Get-FileHash -LiteralPath $node).Hash -ne (Get-FileHash -LiteralPath $staged).Hash) {
    throw 'Installed Node differs from the verified build input'
}
Get-FileHash -LiteralPath $exe,$app,$node -Algorithm SHA256 | Format-List
& $node $check runtime $runtime
if ($LASTEXITCODE -ne 0) { throw 'Packaged Node or OAR probe failed' }

$data = Join-Path $env:RUNNER_TEMP "叶子 实测 $([guid]::NewGuid())"
$start = [Diagnostics.ProcessStartInfo]::new($app)
$start.UseShellExecute = $false
$start.WorkingDirectory = $env:RUNNER_TEMP
foreach ($key in @($start.Environment.Keys)) {
    if ($key -match '^(LEAF_|NODE_|WEBVIEW2_)') { [void]$start.Environment.Remove($key) }
}
$start.Environment['PATH'] = "$env:SystemRoot\System32;$env:SystemRoot"
$start.Environment['LEAF_DATA_DIR'] = $data
$start.Environment['WEBVIEW2_USER_DATA_FOLDER'] = "$data-webview"
$start.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = '--remote-debugging-port=9222'
$desktop = [Diagnostics.Process]::Start($start)
try {
    $deadline = [DateTime]::UtcNow.AddSeconds(75)
    $base = $null
    do {
        if ($desktop.HasExited) { throw "Premature desktop exit $($desktop.ExitCode)" }
        Start-Sleep -Milliseconds 500
        try {
            $port = if (Test-Path -LiteralPath "$data\desktop-port") {
                [int](Get-Content -LiteralPath "$data\desktop-port" -Raw)
            } else {
                [int]((Get-Content -LiteralPath "$data\run\local-inline.json" -Raw | ConvertFrom-Json).port)
            }
            if ($port -lt 1024 -or $port -gt 65535) { continue }
            $url = "http://127.0.0.1:$port"
            $health = Invoke-RestMethod "$url/healthz" -TimeoutSec 3 -MaximumRedirection 0
            if ($health.ok -is [bool] -and $health.ok -and $health.status -ceq 'ok') { $base = $url }
        } catch { continue }
    } until ($base -or [DateTime]::UtcNow -ge $deadline)
    if (!$base) { throw 'Timed out waiting for local-inline.json/desktop-port and healthy Gateway' }

    if ($health.build -and $health.build -cne "$version+$env:LEAF_DESKTOP_BUILD_SHA") {
        throw 'Gateway did not report the expected build'
    }
    $kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($desktop.Id) AND Name='node.exe'")
    if ($kids.Count -ne 1 -or $kids[0].ExecutablePath -ne $node -or
        $kids[0].CommandLine -notmatch 'desktop-runtime\.mjs"?\s+up\b') {
        throw 'Expected one bundled Node runtime hosting Gateway and desktop IPC'
    }
    $gateway = $kids[0]
    if ($health.pid -and $health.pid -ne $gateway.ProcessId) { throw 'Unrelated Gateway process' }
    $children = foreach ($kid in $kids) {
        $child = [Diagnostics.Process]::GetProcessById($kid.ProcessId)
        [void]$child.Handle
        $child
    }
    Write-Host "Healthy Gateway $base, bundled Node PIDs $($kids.ProcessId)"
    & $node $check console $base "$out\console.png"
    if ($LASTEXITCODE -ne 0) { throw 'Console acceptance failed' }
    foreach ($proc in @($desktop) + $children) {
        if (!$proc.WaitForExit(15000) -or $proc.ExitCode -ne 0) {
            throw "Process $($proc.Id) did not exit cleanly, exit code $($proc.ExitCode)"
        }
        Write-Host "Process $($proc.Id) exited cleanly"
    }
    if (Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object ExecutablePath -eq $node) {
        throw 'A packaged Node process survived quit'
    }
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) {
        throw 'Gateway still listening after quit'
    }
    & $node $check sqlite "$data\state.db"
    if ($LASTEXITCODE -ne 0) { throw 'SQLite reopen failed' }
} finally {
    if (!$desktop.HasExited) { $desktop.Kill($true) }
    # Print only host lifecycle diagnostics, never arbitrary child output.
    Get-Content -LiteralPath "$data\logs\desktop-local-runtime.log" -ErrorAction SilentlyContinue |
        Where-Object { $_ -match '^\[leaf-desktop\] ((runtime|sidecar) Job Object|child )' }
}
