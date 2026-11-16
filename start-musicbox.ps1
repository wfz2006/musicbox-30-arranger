[CmdletBinding()]
param(
    [switch]$NoOpen,
    [switch]$Stop,
    [switch]$Status,
    [switch]$Restart
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = $utf8NoBom
    [Console]::InputEncoding = $utf8NoBom
} catch {
    # Ignore console encoding failures when stdout/stdin are detached.
}

$BindHost = "127.0.0.1"
$Port = 41735
$BaseUrl = "http://${BindHost}:${Port}/"

$RootDir = [System.IO.Path]::GetFullPath($PSScriptRoot)
$PythonExe = Join-Path $RootDir ".venv\Scripts\python.exe"
$DistIndex = Join-Path $RootDir "web\dist\index.html"
$RuntimeDir = Join-Path $RootDir ".musicbox-runtime"
$StateFile = Join-Path $RuntimeDir "server-state.json"
$StdoutLog = Join-Path $RuntimeDir "server-stdout.log"
$StderrLog = Join-Path $RuntimeDir "server-stderr.log"

function Get-ListeningPidsOnEndpoint {
    param(
        [string]$TargetHost = "127.0.0.1",
        [int]$TargetPort = 41735
    )

    $pids = New-Object System.Collections.Generic.HashSet[int]
    $wildcardHosts = @($TargetHost, "0.0.0.0", "::", "::1")

    try {
        $conns = Get-NetTCPConnection -LocalPort $TargetPort -State Listen -ErrorAction SilentlyContinue
        foreach ($c in @($conns)) {
            if ($null -ne $c -and ($wildcardHosts -contains [string]$c.LocalAddress)) {
                [void]$pids.Add([int]$c.OwningProcess)
            }
        }
    } catch {
        # Fallback handled below via netstat.
    }

    if ($pids.Count -eq 0) {
        try {
            $lines = & netstat.exe -ano -p TCP 2>$null
            $escapedHost = [regex]::Escape($TargetHost)
            $pattern = "^\s*TCP\s+(${escapedHost}|0\.0\.0\.0|\[::\]|\[::1\]):${TargetPort}\s+\S+\s+LISTENING\s+(\d+)\s*$"
            foreach ($line in @($lines)) {
                if ($line -match $pattern) {
                    [void]$pids.Add([int]$Matches[2])
                }
            }
        } catch {
            # Ignore fallback failure cleanly.
        }
    }

    return @($pids | Sort-Object)
}

function Get-AllWindowsProcesses {
    try {
        return @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
    } catch {
        return @()
    }
}

function Get-ProcessSnapshot {
    param(
        [int]$ProcessId,
        [array]$AllProcs = @()
    )

    $match = $AllProcs | Where-Object { [int]$_.ProcessId -eq $ProcessId } | Select-Object -First 1
    if ($null -eq $match) {
        $match = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($null -ne $match) {
        $cticks = if ($null -ne $match.CreationDate) { $match.CreationDate.ToUniversalTime().Ticks.ToString() } else { "" }
        return @{
            pid = [int]$match.ProcessId
            parent_pid = [int]$match.ParentProcessId
            name = [string]$match.Name
            creation_ticks = $cticks
            executable_path = [string]$match.ExecutablePath
            command_line = [string]$match.CommandLine
        }
    }
    $gp = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $gp) {
        $stTicks = ""
        try { $stTicks = $gp.StartTime.ToUniversalTime().Ticks.ToString() } catch { $stTicks = "" }
        return @{
            pid = [int]$gp.Id
            parent_pid = 0
            name = [string]$gp.ProcessName
            creation_ticks = $stTicks
            executable_path = ""
            command_line = ""
        }
    }
    return $null
}

function Get-DescendantProcessIds {
    param(
        [int]$RootPid,
        [array]$AllProcs = @()
    )

    if ($AllProcs.Count -eq 0) {
        $AllProcs = Get-AllWindowsProcesses
    }
    $childrenByParent = @{}
    foreach ($p in $AllProcs) {
        $ppid = [int]$p.ParentProcessId
        if (-not $childrenByParent.ContainsKey($ppid)) {
            $childrenByParent[$ppid] = New-Object System.Collections.Generic.List[int]
        }
        $childrenByParent[$ppid].Add([int]$p.ProcessId)
    }

    $visited = New-Object System.Collections.Generic.HashSet[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    $order = New-Object System.Collections.Generic.List[int]
    $queue.Enqueue($RootPid)
    [void]$visited.Add($RootPid)

    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        $order.Add($cur)
        if ($childrenByParent.ContainsKey($cur)) {
            foreach ($childId in $childrenByParent[$cur]) {
                if (-not $visited.Contains($childId)) {
                    [void]$visited.Add($childId)
                    $queue.Enqueue($childId)
                }
            }
        }
    }

    return @($order)
}

function Format-OccupyingPids {
    param([int[]]$Pids)
    $allProcs = Get-AllWindowsProcesses
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($occPid in $Pids) {
        $info = Get-ProcessSnapshot -ProcessId $occPid -AllProcs $allProcs
        if ($null -ne $info -and $info.name) {
            $parts.Add("PID=$occPid ($($info.name))")
        } else {
            $parts.Add("PID=$occPid")
        }
    }
    return ($parts -join ", ")
}

function Invoke-LocalHttpGet {
    param(
        [string]$Uri,
        [int]$TimeoutMs = 1000
    )

    try {
        $req = [System.Net.HttpWebRequest]::Create($Uri)
        $req.Method = "GET"
        $req.Proxy = $null
        $req.Timeout = $TimeoutMs
        $req.ReadWriteTimeout = $TimeoutMs
        $resp = [System.Net.HttpWebResponse]$req.GetResponse()
        try {
            $code = [int]$resp.StatusCode
            $instHeader = [string]$resp.Headers["X-Musicbox-Instance-Id"]
            $stream = $resp.GetResponseStream()
            $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
            $body = $reader.ReadToEnd()
            $reader.Dispose()
            return @{
                ok = $true
                status_code = $code
                instance_id = $instHeader
                body = $body
            }
        } finally {
            $resp.Close()
        }
    } catch {
        return @{
            ok = $false
            status_code = 0
            instance_id = ""
            body = ""
        }
    }
}

function Stop-ProcessIdsSafely {
    param([int[]]$TargetPids)
    # Stop children first (reverse BFS order) so Windows venv wrappers do not orphan python.exe.
    for ($i = $TargetPids.Count - 1; $i -ge 0; $i--) {
        $tid = $TargetPids[$i]
        try {
            $proc = Get-Process -Id $tid -ErrorAction SilentlyContinue
            if ($null -ne $proc -and -not $proc.HasExited) {
                Stop-Process -Id $tid -Force -ErrorAction SilentlyContinue
            }
        } catch {
            # Ignore already-exited PIDs cleanly.
        }
    }
}

function Stop-TrackedService {
    if (-not (Test-Path -LiteralPath $StateFile)) {
        Write-Output "未检测到由本启动脚本开启的运行中工作台服务记录（$StateFile 不存在）；不会按端口终止未知进程。"
        return $false
    }

    $stateRaw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8
    $state = $stateRaw | ConvertFrom-Json
    $allProcs = Get-AllWindowsProcesses

    $verifiedPids = New-Object System.Collections.Generic.List[int]
    foreach ($entry in @($state.process_tree)) {
        $recPid = [int]$entry.pid
        $live = Get-ProcessSnapshot -ProcessId $recPid -AllProcs $allProcs
        if ($null -eq $live) { continue }
        $recTicks = [string]$entry.creation_ticks
        $dateMatches = (-not $recTicks) -or ($live.creation_ticks -eq $recTicks)
        $cmdOk = ($live.command_line -match "musicbox_web") -or ($live.executable_path -eq $PythonExe) -or ($recPid -eq [int]$state.launcher_pid)
        if ($dateMatches -and $cmdOk) {
            # Include any runtime descendants under this verified node.
            foreach ($desc in @(Get-DescendantProcessIds -RootPid $recPid -AllProcs $allProcs)) {
                if (-not $verifiedPids.Contains($desc)) {
                    $verifiedPids.Add($desc)
                }
            }
        }
    }

    if ($verifiedPids.Count -gt 0) {
        Stop-ProcessIdsSafely -TargetPids @($verifiedPids)
        $deadline = (Get-Date).AddSeconds(5)
        while ((Get-Date) -lt $deadline) {
            $alive = @($verifiedPids | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
            if ($alive.Count -eq 0) { break }
            Start-Sleep -Milliseconds 100
        }
        Write-Output ("已停止由本脚本启动的工作台服务（PID: {0}）。" -f ($verifiedPids -join ", "))
    } else {
        Write-Output "此前记录的工作台服务进程已不在运行，已清理陈旧状态文件。"
    }

    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    return $true
}

if ($Status) {
    $listening = @(Get-ListeningPidsOnEndpoint -TargetHost $BindHost -TargetPort $Port)
    $health = Invoke-LocalHttpGet -Uri "${BaseUrl}api/v1/health" -TimeoutMs 800
    if (Test-Path -LiteralPath $StateFile) {
        $st = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $ownedLive = ($listening -contains [int]$st.listener_pid) -and $health.ok -and ($health.instance_id -eq [string]$st.instance_id)
        Write-Output ("状态档案: {0} | 托管监听 PID={1} | 匹配当前健康令牌={2} | 端口监听={3}" -f $st.url, $st.listener_pid, $ownedLive, (Format-OccupyingPids -Pids $listening))
    } elseif ($listening.Count -gt 0) {
        Write-Output ("端口 {0} 当前被外部/未托管进程占用：{1}" -f $BaseUrl, (Format-OccupyingPids -Pids $listening))
    } else {
        Write-Output "工作台服务当前未运行（端口 $Port 空闲）。"
    }
    exit 0
}

if ($Stop) {
    [void](Stop-TrackedService)
    exit 0
}

if ($Restart) {
    if (Test-Path -LiteralPath $StateFile) {
        [void](Stop-TrackedService)
        Start-Sleep -Milliseconds 250
    }
}

# Pre-flight 1: workspace private venv Python
if (-not (Test-Path -LiteralPath $PythonExe)) {
    [Console]::Error.WriteLine("[错误] 未找到工作区私有 Python 环境: $PythonExe")
    [Console]::Error.WriteLine("请先在仓库根目录执行以下命令创建环境并安装依赖：")
    [Console]::Error.WriteLine("  uv venv .venv --python 3.14")
    [Console]::Error.WriteLine("  uv pip install --python .\.venv\Scripts\python.exe -r requirements-web.txt")
    exit 2
}

# Pre-flight 2: production frontend bundle
if (-not (Test-Path -LiteralPath $DistIndex)) {
    [Console]::Error.WriteLine("[错误] 未找到前端生产构建产物: $DistIndex")
    [Console]::Error.WriteLine("请先安装前端依赖并执行生产构建：")
    [Console]::Error.WriteLine("  npm.cmd --prefix web ci")
    [Console]::Error.WriteLine("  npm.cmd --prefix web run build")
    exit 3
}

# Pre-flight 3: verify core Python dependencies installed inside workspace venv
& $PythonExe -B -c "import importlib.util, sys; missing=[m for m in ('fastapi','uvicorn','mido','music21') if importlib.util.find_spec(m) is None]; sys.exit(1 if missing else 0)" 2>$null
if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine("[错误] 私有虚拟环境缺少必要 Python 依赖（fastapi / uvicorn / mido / music21）。")
    [Console]::Error.WriteLine("请运行：")
    [Console]::Error.WriteLine("  uv pip install --python .\.venv\Scripts\python.exe -r requirements-web.txt")
    exit 2
}

# Pre-flight 4: detect pre-existing port occupation BEFORE spawning anything
$preExistingListeners = @(Get-ListeningPidsOnEndpoint -TargetHost $BindHost -TargetPort $Port)
if ($preExistingListeners.Count -gt 0) {
    $occSummary = Format-OccupyingPids -Pids $preExistingListeners
    [Console]::Error.WriteLine("[错误] 本机固定地址 $BaseUrl（端口 $Port）已被其他进程占用：$occSummary")
    [Console]::Error.WriteLine("已保留占用进程，未打开其页面且未更换端口。")
    if (Test-Path -LiteralPath $StateFile) {
        [Console]::Error.WriteLine("若为此前本脚本启动的工作台实例，可先运行 .\start-musicbox.ps1 -Stop 后再启动。")
    } else {
        [Console]::Error.WriteLine("请先关闭上述占用进程后再重新运行 .\start-musicbox.ps1。")
    }
    exit 4
}

# Clean up any stale runtime file left from a crashed prior session (port is already confirmed free).
if (Test-Path -LiteralPath $StateFile) {
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
}
New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
Remove-Item -LiteralPath $StdoutLog -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $StderrLog -Force -ErrorAction SilentlyContinue

$InstanceId = [guid]::NewGuid().ToString("N")
$prevEnv = @{
    MUSICBOX_INSTANCE_ID = $env:MUSICBOX_INSTANCE_ID
    PYTHONUTF8 = $env:PYTHONUTF8
    PYTHONIOENCODING = $env:PYTHONIOENCODING
    MB_ROOT = $env:MB_ROOT
    MB_STDOUT = $env:MB_STDOUT
    MB_STDERR = $env:MB_STDERR
    MB_HOST = $env:MB_HOST
    MB_PORT = $env:MB_PORT
}
$launchedPid = 0
$spawnHelperPy = "import os, subprocess, sys; env = os.environ.copy(); flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS; out_f = open(env['MB_STDOUT'], 'wb'); err_f = open(env['MB_STDERR'], 'wb'); p = subprocess.Popen([sys.executable, '-B', '-m', 'musicbox_web', '--host', env['MB_HOST'], '--port', env['MB_PORT']], cwd=env['MB_ROOT'], stdin=subprocess.DEVNULL, stdout=out_f, stderr=err_f, env=env, creationflags=flags, close_fds=True); out_f.close(); err_f.close(); print(p.pid)"

try {
    $env:MUSICBOX_INSTANCE_ID = $InstanceId
    $env:PYTHONUTF8 = "1"
    $env:PYTHONIOENCODING = "utf-8"
    $env:MB_ROOT = $RootDir
    $env:MB_STDOUT = $StdoutLog
    $env:MB_STDERR = $StderrLog
    $env:MB_HOST = $BindHost
    $env:MB_PORT = "$Port"

    $pidOut = & $PythonExe -B -c $spawnHelperPy 2>&1
    if ($LASTEXITCODE -ne 0) {
        [Console]::Error.WriteLine("[错误] 启动后端进程失败：$($pidOut -join ' ')")
        exit 5
    }
    $launchedPid = [int](($pidOut | Select-Object -Last 1).ToString().Trim())
} finally {
    foreach ($k in $prevEnv.Keys) {
        if ($null -eq $prevEnv[$k]) {
            Remove-Item "Env:$k" -ErrorAction SilentlyContinue
        } else {
            Set-Item "Env:$k" -Value $prevEnv[$k]
        }
    }
}

$deadline = (Get-Date).AddSeconds(25)
$verifiedListenerPid = 0
$verifiedTree = @()
$ready = $false

while ((Get-Date) -lt $deadline) {
    $allProcs = Get-AllWindowsProcesses
    $treeIds = @(Get-DescendantProcessIds -RootPid $launchedPid -AllProcs $allProcs)
    $listeningPids = @(Get-ListeningPidsOnEndpoint -TargetHost $BindHost -TargetPort $Port)
    $ownedListeners = @($listeningPids | Where-Object { $treeIds -contains $_ })

    if ($ownedListeners.Count -gt 0) {
        $health = Invoke-LocalHttpGet -Uri "${BaseUrl}api/v1/health" -TimeoutMs 1000
        if ($health.ok -and $health.status_code -eq 200 -and ($health.instance_id -eq $InstanceId)) {
            $parsedOk = $false
            try {
                $hJson = $health.body | ConvertFrom-Json
                $parsedOk = ($hJson.status -eq "ok")
            } catch {
                $parsedOk = $false
            }
            if ($parsedOk) {
                $rootResp = Invoke-LocalHttpGet -Uri $BaseUrl -TimeoutMs 1500
                if ($rootResp.ok -and $rootResp.status_code -eq 200 -and ($rootResp.body.Length -gt 0)) {
                    $verifiedListenerPid = [int]$ownedListeners[0]
                    $snapshots = New-Object System.Collections.Generic.List[hashtable]
                    foreach ($tid in $treeIds) {
                        $snap = Get-ProcessSnapshot -ProcessId $tid -AllProcs $allProcs
                        if ($null -ne $snap) { $snapshots.Add($snap) }
                    }
                    $verifiedTree = @($snapshots)
                    $ready = $true
                    break
                }
            }
        }
    }

    $wrapperProc = Get-Process -Id $launchedPid -ErrorAction SilentlyContinue
    if ($null -eq $wrapperProc -or $wrapperProc.HasExited) {
        $liveChildren = @($treeIds | Where-Object { $_ -ne $launchedPid -and ($null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue)) })
        if ($liveChildren.Count -eq 0) {
            $postFailListeners = @(Get-ListeningPidsOnEndpoint -TargetHost $BindHost -TargetPort $Port)
            if ($postFailListeners.Count -gt 0) {
                [Console]::Error.WriteLine("[错误] 启动期间端口 $Port 被其他进程抢占（$BaseUrl）：$(Format-OccupyingPids -Pids $postFailListeners)")
                [Console]::Error.WriteLine("已保留占用进程，未打开页面且未换端口。")
                exit 4
            }
            $errText = if (Test-Path -LiteralPath $StderrLog) { (Get-Content -LiteralPath $StderrLog -Raw -Encoding UTF8).Trim() } else { "" }
            [Console]::Error.WriteLine("[错误] 后端服务启动后提前退出（PID $launchedPid）。")
            if ($errText) {
                [Console]::Error.WriteLine($errText)
            }
            exit 5
        }
    } elseif ($listeningPids.Count -gt 0 -and $ownedListeners.Count -eq 0) {
        # Another process captured the port concurrently; stop only our launched tree and leave foreign process intact.
        Stop-ProcessIdsSafely -TargetPids $treeIds
        [Console]::Error.WriteLine("[错误] $BaseUrl 端口被外部进程占用：$(Format-OccupyingPids -Pids $listeningPids)")
        [Console]::Error.WriteLine("本脚本已停止自身未完成进程并保留外部进程。")
        exit 4
    }

    Start-Sleep -Milliseconds 100
}

if (-not $ready) {
    $allProcs = Get-AllWindowsProcesses
    $treeIds = @(Get-DescendantProcessIds -RootPid $launchedPid -AllProcs $allProcs)
    Stop-ProcessIdsSafely -TargetPids $treeIds
    [Console]::Error.WriteLine("[错误] 等待 $BaseUrl 健康检查或进程归属校验超时（25s），已停止本脚本启动的进程。")
    if (Test-Path -LiteralPath $StderrLog) {
        [Console]::Error.WriteLine((Get-Content -LiteralPath $StderrLog -Raw -Encoding UTF8))
    }
    exit 5
}

$stateObj = [ordered]@{
    url = $BaseUrl
    host = $BindHost
    port = $Port
    instance_id = $InstanceId
    launcher_pid = $launchedPid
    listener_pid = $verifiedListenerPid
    repo_root = $RootDir
    started_at = (Get-Date).ToUniversalTime().ToString("o")
    stdout_log = $StdoutLog
    stderr_log = $StderrLog
    process_tree = $verifiedTree
}
$stateJson = $stateObj | ConvertTo-Json -Depth 5
[System.IO.File]::WriteAllText($StateFile, $stateJson, [System.Text.UTF8Encoding]::new($false))

Write-Output "[完成] 三十音八音盒本机工作台已就绪："
Write-Output ("  访问地址: {0}" -f $BaseUrl)
Write-Output ("  启动进程 PID: {0} -> 实际监听 PID: {1}" -f $launchedPid, $verifiedListenerPid)
Write-Output ("  停止命令: .\start-musicbox.ps1 -Stop")

if (-not $NoOpen) {
    Start-Process $BaseUrl | Out-Null
}

exit 0
