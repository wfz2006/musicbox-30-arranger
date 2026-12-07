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
            $lines = @(& netstat.exe -ano -p TCP 2>$null) + @(& netstat.exe -ano -p TCPv6 2>$null)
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
    $ticksByPid = @{}
    foreach ($p in $AllProcs) {
        $pidVal = [int]$p.ProcessId
        $ppid = [int]$p.ParentProcessId
        if ($null -ne $p.CreationDate) {
            try { $ticksByPid[$pidVal] = [int64]$p.CreationDate.ToUniversalTime().Ticks } catch {}
        }
        if (-not $childrenByParent.ContainsKey($ppid)) {
            $childrenByParent[$ppid] = New-Object System.Collections.Generic.List[int]
        }
        $childrenByParent[$ppid].Add($pidVal)
    }

    $visited = New-Object System.Collections.Generic.HashSet[int]
    $queue = New-Object System.Collections.Generic.Queue[int]
    $order = New-Object System.Collections.Generic.List[int]
    $queue.Enqueue($RootPid)
    [void]$visited.Add($RootPid)

    while ($queue.Count -gt 0) {
        $cur = $queue.Dequeue()
        $order.Add($cur)
        $hasParentTicks = $ticksByPid.ContainsKey($cur)
        if ($childrenByParent.ContainsKey($cur)) {
            foreach ($childId in $childrenByParent[$cur]) {
                if ($visited.Contains($childId)) { continue }
                if ($hasParentTicks) {
                    if (-not $ticksByPid.ContainsKey($childId)) { continue }
                    if ($ticksByPid[$childId] -lt $ticksByPid[$cur]) { continue }
                }
                [void]$visited.Add($childId)
                $queue.Enqueue($childId)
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

function Get-NormalizedDirPath {
    param([string]$RawPath)
    if ([string]::IsNullOrWhiteSpace($RawPath)) { return "" }
    try {
        $full = [System.IO.Path]::GetFullPath($RawPath.Trim())
        if ($full.Length -gt 3) {
            return $full.TrimEnd('\', '/')
        }
        return $full
    } catch {
        return ""
    }
}

function Get-JsonProp {
    param(
        $Obj,
        [string]$Name,
        $Default = $null
    )
    if ($null -eq $Obj) { return $Default }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop) { return $Default }
    return $prop.Value
}

function Format-PortSummary {
    param([int[]]$Pids)
    if ($null -eq $Pids -or $Pids.Count -eq 0) { return "空闲" }
    return (Format-OccupyingPids -Pids $Pids)
}

function Test-ProcessEntryMatchesLive {
    param(
        [hashtable]$Expected,
        [hashtable]$Live
    )
    if ($null -eq $Live) { return $false }
    $expTicks = [string]$Expected.creation_ticks
    if (-not ($expTicks -match '^\d+$')) { return $false }
    if ($Live.creation_ticks -ne $expTicks) { return $false }
    if (-not ($Live.command_line -match '\bmusicbox_web\b')) { return $false }
    $expExe = [string]$Expected.executable_path
    if (-not [string]::IsNullOrWhiteSpace($expExe)) {
        if (-not [string]::Equals([string]$Live.executable_path, $expExe, [System.StringComparison]::OrdinalIgnoreCase)) {
            return $false
        }
    }
    return $true
}

function Get-TrackedServiceAssessment {
    $listening = @(Get-ListeningPidsOnEndpoint -TargetHost $BindHost -TargetPort $Port)
    $health = Invoke-LocalHttpGet -Uri "${BaseUrl}api/v1/health" -TimeoutMs 800

    $base = @{
        state = "no_state"
        can_stop_safely = $false
        reason = "本目录暂无运行状态记录。"
        rec_root = ""
        rec_instance_id = ""
        rec_listener_pid = 0
        rec_url = $BaseUrl
        verified_targets = @()
        listening_pids = $listening
        health = $health
    }

    if (-not (Test-Path -LiteralPath $StateFile)) {
        return $base
    }

    $st = $null
    try {
        $stateRaw = Get-Content -LiteralPath $StateFile -Raw -Encoding UTF8
        if ([string]::IsNullOrWhiteSpace($stateRaw)) {
            throw "Empty state file"
        }
        $st = $stateRaw | ConvertFrom-Json
    } catch {
        $base.state = "invalid_state"
        $base.reason = "状态文件解析失败（$StateFile）。"
        return $base
    }
    if ($null -eq $st) {
        $base.state = "invalid_state"
        $base.reason = "状态文件内容为空或结构无效（$StateFile）。"
        return $base
    }

    $recRoot = [string](Get-JsonProp $st "repo_root" "")
    $normRecRoot = Get-NormalizedDirPath -RawPath $recRoot
    $normSelfRoot = Get-NormalizedDirPath -RawPath $RootDir
    $base.rec_root = $recRoot

    if (-not $normRecRoot) {
        $base.state = "invalid_state"
        $base.reason = "状态记录缺少必需的 repo_root 安装目录字段。"
        return $base
    }
    if (-not [string]::Equals($normRecRoot, $normSelfRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        $base.state = "foreign_root"
        $base.reason = "状态记录属于其他安装目录「$recRoot」，与当前目录「$RootDir」不一致（非本目录托管）。"
        return $base
    }

    $recInstanceId = [string](Get-JsonProp $st "instance_id" "")
    $recListenerRaw = Get-JsonProp $st "listener_pid" 0
    $recListenerPid = 0
    if ($null -ne $recListenerRaw) {
        [void][int]::TryParse([string]$recListenerRaw, [ref]$recListenerPid)
    }
    $recTreeRaw = @(Get-JsonProp $st "process_tree" @())
    $recUrl = [string](Get-JsonProp $st "url" $BaseUrl)
    $base.rec_instance_id = $recInstanceId
    $base.rec_listener_pid = $recListenerPid
    $base.rec_url = if ($recUrl) { $recUrl } else { $BaseUrl }

    if ([string]::IsNullOrWhiteSpace($recInstanceId) -or $recListenerPid -le 0 -or $recTreeRaw.Count -eq 0) {
        $base.state = "invalid_state"
        $base.reason = "状态记录缺少必需的 instance_id / listener_pid / process_tree 归属信息。"
        return $base
    }

    $parsedNodes = New-Object System.Collections.Generic.List[hashtable]
    $hasListenerNode = $false
    foreach ($entry in $recTreeRaw) {
        $nodePid = 0
        $rawPid = Get-JsonProp $entry "pid" 0
        if ($null -eq $rawPid -or -not [int]::TryParse([string]$rawPid, [ref]$nodePid) -or $nodePid -le 0) {
            $base.state = "invalid_state"
            $base.reason = "状态记录 process_tree 中存在无效 PID。"
            return $base
        }
        $nodeTicks = [string](Get-JsonProp $entry "creation_ticks" "")
        $nodeCmd = [string](Get-JsonProp $entry "command_line" "")
        $nodeExe = [string](Get-JsonProp $entry "executable_path" "")
        if (-not ($nodeTicks -match '^\d+$')) {
            $base.state = "invalid_state"
            $base.reason = "状态记录中 PID=$nodePid 缺少合法的进程创建时间 (creation_ticks)。"
            return $base
        }
        if (-not ($nodeCmd -match '\bmusicbox_web\b')) {
            $base.state = "invalid_state"
            $base.reason = "状态记录中 PID=$nodePid 的命令行未包含 musicbox_web 标识。"
            return $base
        }
        if ($nodePid -eq $recListenerPid) {
            $hasListenerNode = $true
        }
        $parsedNodes.Add(@{
            pid = $nodePid
            creation_ticks = $nodeTicks
            executable_path = $nodeExe
            command_line = $nodeCmd
        })
    }

    if (-not $hasListenerNode) {
        $base.state = "invalid_state"
        $base.reason = "状态记录 process_tree 中未包含记录的 listener_pid=$recListenerPid。"
        return $base
    }

    $allProcs = Get-AllWindowsProcesses
    $verifiedLive = New-Object System.Collections.Generic.List[hashtable]
    $seenVerifiedPids = New-Object System.Collections.Generic.HashSet[int]
    $listenerVerifiedAlive = $false

    foreach ($node in $parsedNodes) {
        $live = Get-ProcessSnapshot -ProcessId $node.pid -AllProcs $allProcs
        if ($null -eq $live) {
            continue
        }
        if (-not (Test-ProcessEntryMatchesLive -Expected $node -Live $live)) {
            $base.state = "identity_mismatch"
            $base.reason = "进程 PID=$($node.pid) 的创建时间 (creation_ticks) 或启动身份与状态记录不匹配（记录 ticks=$($node.creation_ticks)，当前 ticks=$($live.creation_ticks)）。"
            return $base
        }
        if (-not $seenVerifiedPids.Contains($node.pid)) {
            [void]$seenVerifiedPids.Add($node.pid)
            $verifiedLive.Add(@{
                pid = $node.pid
                creation_ticks = $live.creation_ticks
                executable_path = $live.executable_path
                command_line = $live.command_line
            })
        }
        if ($node.pid -eq $recListenerPid) {
            $listenerVerifiedAlive = $true
        }
    }

    # Include only verified musicbox_web child processes spawned under verified nodes.
    $parentTicksByPid = @{}
    foreach ($vn in $verifiedLive) {
        $parentTicksByPid[[int]$vn.pid] = [int64]$vn.creation_ticks
    }
    foreach ($p in $allProcs) {
        $cpid = [int]$p.ProcessId
        $ppid = [int]$p.ParentProcessId
        if ($seenVerifiedPids.Contains($cpid) -or (-not $parentTicksByPid.ContainsKey($ppid))) {
            continue
        }
        $csnap = Get-ProcessSnapshot -ProcessId $cpid -AllProcs $allProcs
        if ($null -ne $csnap -and ($csnap.creation_ticks -match '^\d+$') -and ($csnap.command_line -match '\bmusicbox_web\b')) {
            if ([int64]$csnap.creation_ticks -ge $parentTicksByPid[$ppid]) {
                [void]$seenVerifiedPids.Add($cpid)
                $verifiedLive.Add(@{
                    pid = $cpid
                    creation_ticks = $csnap.creation_ticks
                    executable_path = $csnap.executable_path
                    command_line = $csnap.command_line
                })
            }
        }
    }

    if ($verifiedLive.Count -eq 0) {
        $base.state = "owned_dead"
        $base.reason = "此前本目录启动的服务进程已全部退出（原监听 PID=$recListenerPid）。"
        return $base
    }

    if (-not $listenerVerifiedAlive) {
        $base.state = "identity_mismatch"
        $base.reason = "原监听进程 PID=$recListenerPid 已不在运行或未通过身份核验，拒绝操作其余残余进程。"
        return $base
    }

    if ($listening.Count -gt 0) {
        $listenerOnPort = ($listening -contains $recListenerPid)
        $foreignOnPort = @($listening | Where-Object { -not $seenVerifiedPids.Contains($_) })
        $healthMatches = $health.ok -and ($health.instance_id -eq $recInstanceId)
        if (-not $listenerOnPort -or $foreignOnPort.Count -gt 0 -or -not $healthMatches) {
            $base.state = "identity_mismatch"
            $base.reason = "端口 $Port 当前监听或健康令牌 ($($health.instance_id)) 与本目录运行记录（PID=$recListenerPid, instance=$recInstanceId）不一致。"
            return $base
        }
    }

    $base.state = "owned_live"
    $base.can_stop_safely = $true
    $base.verified_targets = @($verifiedLive)
    $base.reason = "已核验属于当前目录且进程树与健康令牌匹配。"
    return $base
}

function Stop-ProcessTargetsSafely {
    param([array]$Targets)
    # Stop verified children first (reverse order) and re-check live process identity right before Stop-Process.
    $stoppedPids = New-Object System.Collections.Generic.List[int]
    for ($i = $Targets.Count - 1; $i -ge 0; $i--) {
        $target = $Targets[$i]
        $tid = [int]$target.pid
        $liveNow = Get-ProcessSnapshot -ProcessId $tid
        if ($null -eq $liveNow) { continue }
        if (-not (Test-ProcessEntryMatchesLive -Expected $target -Live $liveNow)) {
            [Console]::Error.WriteLine("[警告] 停止前二次校对失败，已跳过 PID=$tid（身份或启动时间已变化）。")
            continue
        }
        try {
            Stop-Process -Id $tid -Force -ErrorAction SilentlyContinue
            $stoppedPids.Add($tid)
        } catch {
            # Ignore already-exited PIDs cleanly.
        }
    }
    return @($stoppedPids)
}

function Stop-TrackedService {
    $assess = Get-TrackedServiceAssessment

    if ($assess.state -eq "no_state") {
        return @{
            ok = $true
            stopped = $false
            action = "no_state"
            message = "未检测到由本目录启动的工作台运行记录（$StateFile 不存在）；不会按端口终止未知进程。"
        }
    }

    if ($assess.state -eq "owned_dead") {
        Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
        return @{
            ok = $true
            stopped = $false
            action = "cleared_dead"
            message = "此前由本目录启动的工作台服务已不在运行，已清理本目录陈旧状态文件。"
        }
    }

    if ($assess.state -ne "owned_live" -or -not $assess.can_stop_safely) {
        return @{
            ok = $false
            stopped = $false
            action = $assess.state
            reason = $assess.reason
            message = "[错误] 无法证明目标服务属于当前安装目录或校验未通过（未终止任何进程，亦未删除状态文件）：$($assess.reason)"
        }
    }

    $targets = @($assess.verified_targets)
    $stoppedPids = @(Stop-ProcessTargetsSafely -Targets $targets)
    if ($stoppedPids.Count -eq 0) {
        return @{
            ok = $false
            stopped = $false
            action = "recheck_failed"
            message = "[错误] 停止前二次身份校验未确认任何可终止进程（未终止任何进程）。"
        }
    }

    $deadline = (Get-Date).AddSeconds(5)
    while ((Get-Date) -lt $deadline) {
        $alive = @($stoppedPids | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
        if ($alive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 100
    }

    $stillAlive = @($stoppedPids | Where-Object { $null -ne (Get-Process -Id $_ -ErrorAction SilentlyContinue) })
    if ($stillAlive.Count -gt 0) {
        return @{
            ok = $false
            stopped = $false
            action = "timeout"
            message = "[错误] 以下本目录服务进程未能及时退出（PID: $($stillAlive -join ', ')）；状态文件已保留。"
        }
    }

    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    return @{
        ok = $true
        stopped = $true
        action = "stopped"
        message = ("已停止由本目录启动的工作台服务（PID: {0}）。" -f ($stoppedPids -join ", "))
    }
}

if ($Status) {
    $assess = Get-TrackedServiceAssessment
    $portSummary = Format-PortSummary -Pids $assess.listening_pids

    if ($assess.state -eq "owned_live") {
        $portOk = ($assess.listening_pids -contains [int]$assess.rec_listener_pid)
        $tokenMatch = $assess.health.ok -and ($assess.health.instance_id -eq [string]$assess.rec_instance_id)
        $isManaged = $portOk -and $tokenMatch
        Write-Output ("状态档案: {0} | 本目录托管={1} | 托管监听 PID={2} | 匹配当前健康令牌={3} | 端口监听={4}" -f $assess.rec_url, $isManaged, $assess.rec_listener_pid, $tokenMatch, $portSummary)
    } elseif ($assess.state -eq "foreign_root") {
        Write-Output ("非本目录托管：{0}；当前 41735 端口监听={1}" -f $assess.reason, $portSummary)
    } elseif ($assess.state -eq "invalid_state" -or $assess.state -eq "identity_mismatch") {
        Write-Output ("状态档案归属或进程身份校验失败（非本目录可确认托管）：{0}；当前 41735 端口监听={1}" -f $assess.reason, $portSummary)
    } elseif ($assess.state -eq "owned_dead") {
        Write-Output ("本目录历史状态已过期（原进程已不在运行，非本目录托管运行中）；当前 41735 端口监听={0}" -f $portSummary)
    } elseif ($assess.listening_pids.Count -gt 0) {
        Write-Output ("端口 {0} 当前被外部/未托管进程占用（非本目录托管）：{1}" -f $BaseUrl, $portSummary)
    } else {
        Write-Output "工作台服务当前未运行（端口 $Port 空闲，非本目录托管）。"
    }
    exit 0
}

# Acquire a repo-scoped mutex for mutating lifecycle operations (-Stop, -Restart, Start)
# to prevent concurrent launches from clobbering server-state.json (TOCTOU).
$rootSha = [System.Security.Cryptography.SHA256]::Create()
$rootHashBytes = $rootSha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($RootDir.ToLowerInvariant()))
$rootSha.Dispose()
$rootHashHex = ([System.BitConverter]::ToString($rootHashBytes)).Replace("-", "").Substring(0, 24)
$launcherMutex = New-Object System.Threading.Mutex($false, "Local\MusicBoxWebLauncher.$rootHashHex")
$mutexOwned = $false
try {
    try {
        $mutexOwned = $launcherMutex.WaitOne(15000)
    } catch [System.Threading.AbandonedMutexException] {
        $mutexOwned = $true
    }
    if (-not $mutexOwned) {
        [Console]::Error.WriteLine("[错误] 另一份本目录启动器正在执行启动/停止操作，请稍后重试。")
        exit 4
    }

if ($Stop) {
    $stopRes = Stop-TrackedService
    if (-not $stopRes.ok) {
        [Console]::Error.WriteLine($stopRes.message)
        exit 6
    }
    Write-Output $stopRes.message
    exit 0
}

if ($Restart) {
    $preRestartAssess = Get-TrackedServiceAssessment
    if ($preRestartAssess.state -eq "foreign_root" -or $preRestartAssess.state -eq "invalid_state" -or $preRestartAssess.state -eq "identity_mismatch") {
        [Console]::Error.WriteLine("[错误] 重启被拒绝（未终止任何进程、未占用端口且未打开浏览器）：$($preRestartAssess.reason)")
        exit 6
    }
    if ($preRestartAssess.state -eq "owned_live" -or $preRestartAssess.state -eq "owned_dead") {
        $stopRes = Stop-TrackedService
        if (-not $stopRes.ok) {
            [Console]::Error.WriteLine($stopRes.message)
            exit 6
        }
        Write-Output $stopRes.message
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
    $occAssess = Get-TrackedServiceAssessment
    if ($occAssess.state -eq "owned_live") {
        [Console]::Error.WriteLine("检测到该进程属于本目录托管实例，可先运行 .\start-musicbox.ps1 -Stop 后再启动，或直接运行 .\start-musicbox.ps1 -Restart。")
    } elseif ($occAssess.state -eq "foreign_root") {
        [Console]::Error.WriteLine("注意：本目录中还存在来自其他目录「$($occAssess.rec_root)」的复制状态记录；本脚本不会代为停止外部目录实例。")
    } else {
        [Console]::Error.WriteLine("请先关闭上述占用进程后再重新运行 .\start-musicbox.ps1。")
    }
    exit 4
}

# Clean up any stale runtime file inside THIS directory only AFTER confirming port 41735 is free.
if (Test-Path -LiteralPath $StateFile) {
    $staleAssess = Get-TrackedServiceAssessment
    if ($staleAssess.state -eq "foreign_root") {
        Write-Output "[提示] 端口 $Port 当前空闲，已忽略并替换本目录中指向其他目录「$($staleAssess.rec_root)」的过期状态副本。"
    }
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

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $PythonExe
    $psi.Arguments = "-B -c `"$($spawnHelperPy.Replace('"', '\"'))`""
    $psi.WorkingDirectory = $RootDir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $helperProc = [System.Diagnostics.Process]::Start($psi)
    $stderrTask = $helperProc.StandardError.ReadToEndAsync()
    $helperStdout = $helperProc.StandardOutput.ReadToEnd()
    $helperProc.WaitForExit()
    $helperStderr = $stderrTask.GetAwaiter().GetResult()
    $helperCode = $helperProc.ExitCode
    $helperProc.Dispose()
    if ($helperCode -ne 0) {
        $errDetail = ($helperStderr + " " + $helperStdout).Trim()
        [Console]::Error.WriteLine("[错误] 启动后端进程失败：$errDetail")
        exit 5
    }
    $pidLine = ($helperStdout -split "`r?`n" | Where-Object { $_ -match '^\s*\d+\s*$' } | Select-Object -Last 1)
    if (-not $pidLine) {
        [Console]::Error.WriteLine("[错误] 启动后端进程失败：未能解析进程 PID（stdout=$helperStdout, stderr=$helperStderr）。")
        exit 5
    }
    $launchedPid = [int]$pidLine.Trim()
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
                    $listenerCaptured = $false
                    foreach ($tid in $treeIds) {
                        $snap = Get-ProcessSnapshot -ProcessId $tid -AllProcs $allProcs
                        if ($null -ne $snap -and ($snap.creation_ticks -match '^\d+$') -and ($snap.command_line -match '\bmusicbox_web\b')) {
                            $snapshots.Add($snap)
                            if ([int]$snap.pid -eq $verifiedListenerPid) {
                                $listenerCaptured = $true
                            }
                        }
                    }
                    if ($listenerCaptured -and $snapshots.Count -gt 0) {
                        $verifiedTree = @($snapshots)
                        $ready = $true
                        break
                    }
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
            $rawErrText = if (Test-Path -LiteralPath $StderrLog) { Get-Content -LiteralPath $StderrLog -Raw -Encoding UTF8 } else { $null }
            $errText = if ($null -ne $rawErrText) { $rawErrText.Trim() } else { "" }
            [Console]::Error.WriteLine("[错误] 后端服务启动后提前退出（PID $launchedPid）。")
            if ($errText) {
                [Console]::Error.WriteLine($errText)
            }
            exit 5
        }
    } elseif ($listeningPids.Count -gt 0 -and $ownedListeners.Count -eq 0) {
        # Another process captured the port concurrently; stop only verified musicbox_web nodes we spawned.
        $abortTargets = New-Object System.Collections.Generic.List[hashtable]
        foreach ($tid in $treeIds) {
            $snap = Get-ProcessSnapshot -ProcessId $tid -AllProcs $allProcs
            if ($null -ne $snap -and ($snap.creation_ticks -match '^\d+$') -and ($snap.command_line -match '\bmusicbox_web\b')) {
                $abortTargets.Add($snap)
            }
        }
        [void](Stop-ProcessTargetsSafely -Targets @($abortTargets))
        [Console]::Error.WriteLine("[错误] $BaseUrl 端口被外部进程占用：$(Format-OccupyingPids -Pids $listeningPids)")
        [Console]::Error.WriteLine("本脚本已停止自身未完成进程并保留外部进程。")
        exit 4
    }

    Start-Sleep -Milliseconds 100
}

if (-not $ready) {
    $allProcs = Get-AllWindowsProcesses
    $treeIds = @(Get-DescendantProcessIds -RootPid $launchedPid -AllProcs $allProcs)
    $timeoutTargets = New-Object System.Collections.Generic.List[hashtable]
    foreach ($tid in $treeIds) {
        $snap = Get-ProcessSnapshot -ProcessId $tid -AllProcs $allProcs
        if ($null -ne $snap -and ($snap.creation_ticks -match '^\d+$') -and ($snap.command_line -match '\bmusicbox_web\b')) {
            $timeoutTargets.Add($snap)
        }
    }
    [void](Stop-ProcessTargetsSafely -Targets @($timeoutTargets))
    [Console]::Error.WriteLine("[错误] 等待 $BaseUrl 健康检查或进程归属校验超时（25s），已停止本脚本启动的进程。")
    if (Test-Path -LiteralPath $StderrLog) {
        $timeoutErr = Get-Content -LiteralPath $StderrLog -Raw -Encoding UTF8
        if ($null -ne $timeoutErr -and $timeoutErr.Trim()) {
            [Console]::Error.WriteLine($timeoutErr.Trim())
        }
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
$tmpStateFile = "$StateFile.tmp.$PID"
[System.IO.File]::WriteAllText($tmpStateFile, $stateJson, [System.Text.UTF8Encoding]::new($false))
Move-Item -LiteralPath $tmpStateFile -Destination $StateFile -Force

$McpAgentExe = Join-Path $RootDir ".venv\Scripts\musicbox-agent-mcp.exe"
$McpMainScript = Join-Path $RootDir "musicbox_agent_mcp\__main__.py"
Write-Output "[完成] 三十音八音盒本机工作台已就绪："
Write-Output ("  访问地址: {0}" -f $BaseUrl)
Write-Output ("  启动进程 PID: {0} -> 实际监听 PID: {1}" -f $launchedPid, $verifiedListenerPid)
if (Test-Path -LiteralPath $McpAgentExe) {
    Write-Output ("  AI 协作(MCP stdio): `"{0}`" --workbench-url {1}" -f $McpAgentExe, $BaseUrl)
} else {
    Write-Output ("  AI 协作(MCP stdio): `"{0}`" -B `"{1}`" --workbench-url {2}" -f $PythonExe, $McpMainScript, $BaseUrl)
}
Write-Output "  在工作台左栏点击「开启 AI 配对」即可获得一次性配对码（说明见 agent/USAGE.md）"
Write-Output ("  停止命令: .\start-musicbox.ps1 -Stop")

if (-not $NoOpen) {
    Start-Process $BaseUrl | Out-Null
}

exit 0
} finally {
    if ($mutexOwned) {
        try { $launcherMutex.ReleaseMutex() } catch {}
    }
    $launcherMutex.Dispose()
}
