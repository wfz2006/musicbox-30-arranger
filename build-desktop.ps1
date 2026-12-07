[CmdletBinding()]
param(
    [switch]$SkipNpmCi,
    [switch]$SkipWebBuild,
    [switch]$SkipZip,
    [string]$StagingRoot
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$RepoRoot = [System.IO.Path]::GetFullPath($PSScriptRoot)
$VenvPython = Join-Path $RepoRoot ".venv\Scripts\python.exe"
$WebDir = Join-Path $RepoRoot "web"
$SpecPath = Join-Path $RepoRoot "desktop\MusicBoxWorkbench.spec"
$LicenseScript = Join-Path $RepoRoot "desktop\generate_licenses.py"
$ReadmeTemplate = Join-Path $RepoRoot "desktop\README-试用.txt"

if (-not (Test-Path -LiteralPath $VenvPython)) {
    throw "Missing virtual environment Python at: $VenvPython"
}
if (-not (Test-Path -LiteralPath $SpecPath)) {
    throw "Missing PyInstaller spec at: $SpecPath"
}

$Version = & $VenvPython -B -c "import sys; sys.path.insert(0, sys.argv[1]); from musicbox_desktop import APP_VERSION; print(APP_VERSION)" $RepoRoot 2>$null
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($Version)) {
    throw "Failed to read APP_VERSION from musicbox_desktop using $VenvPython"
}
$Version = $Version.Trim()

$BuildRoot = Join-Path $RepoRoot "build\desktop"
$WorkDir = Join-Path $BuildRoot "pyinstaller-work"
$DistDesktopDir = Join-Path $RepoRoot "dist\desktop"
if ($StagingRoot) {
    if (Test-Path -LiteralPath $StagingRoot) { throw "StagingRoot must be a new directory: $StagingRoot" }
    $BuildRoot = Join-Path $StagingRoot "build"
    $WorkDir = Join-Path $BuildRoot "pyinstaller-work"
    $DistDesktopDir = Join-Path $StagingRoot "dist"
}
$AppDir = Join-Path $DistDesktopDir "MusicBoxWorkbench"
$ZipName = "MusicBoxWorkbench-$Version-win-x64.zip"
$ZipPath = Join-Path $DistDesktopDir $ZipName
$ShaPath = Join-Path $DistDesktopDir "SHA256SUMS.txt"

$PrevBuildEnv = @{
    TEMP = $env:TEMP
    TMP = $env:TMP
    PYINSTALLER_CONFIG_DIR = $env:PYINSTALLER_CONFIG_DIR
}

try {
    $LocalTemp = Join-Path $BuildRoot "tmp"
    [System.IO.Directory]::CreateDirectory($LocalTemp) | Out-Null
    $env:TEMP = $LocalTemp
    $env:TMP = $LocalTemp
    if (-not $env:PYINSTALLER_CONFIG_DIR -or $env:PYINSTALLER_CONFIG_DIR.StartsWith("C:", [System.StringComparison]::OrdinalIgnoreCase)) {
        $env:PYINSTALLER_CONFIG_DIR = Join-Path $BuildRoot "pyinstaller-cache"
    }
    [System.IO.Directory]::CreateDirectory($env:PYINSTALLER_CONFIG_DIR) | Out-Null

    Write-Host "[build-desktop] RepoRoot: $RepoRoot"
    Write-Host "[build-desktop] Version:  $Version"

    if (-not $SkipWebBuild) {
        Push-Location -LiteralPath $WebDir
        try {
            if (-not $SkipNpmCi) {
                Write-Host "[build-desktop] Running npm ci..."
                & npm.cmd ci
                if ($LASTEXITCODE -ne 0) {
                    throw "npm ci failed with exit code $LASTEXITCODE"
                }
            }
            Write-Host "[build-desktop] Building frontend (tsc -b && vite build)..."
            & npm.cmd run build
            if ($LASTEXITCODE -ne 0) {
                throw "Frontend build failed with exit code $LASTEXITCODE"
            }
        }
        finally {
            Pop-Location
        }
    }

    $WebIndex = Join-Path $WebDir "dist\index.html"
    if (-not (Test-Path -LiteralPath $WebIndex)) {
        throw "Missing built frontend index: $WebIndex"
    }

    if (Test-Path -LiteralPath $AppDir) {
        Remove-Item -LiteralPath $AppDir -Recurse -Force
    }
    if (Test-Path -LiteralPath $WorkDir) {
        Remove-Item -LiteralPath $WorkDir -Recurse -Force
    }
    [System.IO.Directory]::CreateDirectory($DistDesktopDir) | Out-Null
    [System.IO.Directory]::CreateDirectory($WorkDir) | Out-Null

    Write-Host "[build-desktop] Freezing Python backend + WebView2 shell via PyInstaller..."
    & $VenvPython -m PyInstaller --clean --noconfirm --distpath $DistDesktopDir --workpath $WorkDir $SpecPath
    if ($LASTEXITCODE -ne 0) {
        throw "PyInstaller failed with exit code $LASTEXITCODE"
    }

    Write-Host "[build-desktop] Writing README-试用.txt and THIRD-PARTY-LICENSES.txt..."
    Copy-Item -LiteralPath $ReadmeTemplate -Destination (Join-Path $AppDir "README-试用.txt") -Force
    & $VenvPython $LicenseScript --repo-root $RepoRoot --out (Join-Path $AppDir "THIRD-PARTY-LICENSES.txt")
    if ($LASTEXITCODE -ne 0) {
        throw "License generation failed with exit code $LASTEXITCODE"
    }

    $RequiredPaths = @(
        (Join-Path $AppDir "MusicBoxWorkbench.exe"),
        (Join-Path $AppDir "MusicBoxAgent.exe"),
        (Join-Path $AppDir "README-试用.txt"),
        (Join-Path $AppDir "THIRD-PARTY-LICENSES.txt"),
        (Join-Path $AppDir "_internal\web\dist\index.html"),
        (Join-Path $AppDir "_internal\tools\audit_musicxml.py"),
        (Join-Path $AppDir "_internal\tools\inspect_notation_midi.py"),
        (Join-Path $AppDir "_internal\music21\musicxml\musicxml.xsd")
    )
    foreach ($req in $RequiredPaths) {
        if (-not (Test-Path -LiteralPath $req)) {
            throw "Verification failed: missing packaged file $req"
        }
    }

    $ForbiddenMatches = Get-ChildItem -LiteralPath $AppDir -Recurse -Force | Where-Object {
        $_.Name -match '\.(musicbox\.json|log)$' -or
        $_.Name -in @(".musicbox-runtime", "verification", "webview2", "musicbox_instance.json", "testMxl.mxl")
    }
    if ($ForbiddenMatches) {
        $badList = ($ForbiddenMatches | Select-Object -ExpandProperty FullName) -join "; "
        throw "Verification failed: forbidden runtime/test artifacts found inside package: $badList"
    }

    if ($SkipZip) {
        Write-Host "[build-desktop] Smoke directory ready: $AppDir"
        exit 0
    }

    if (Test-Path -LiteralPath $ZipPath) {
        Remove-Item -LiteralPath $ZipPath -Force
    }

    Write-Host "[build-desktop] Creating ZIP archive (UTF-8 entries): $ZipPath"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::CreateFromDirectory(
        $AppDir,
        $ZipPath,
        [System.IO.Compression.CompressionLevel]::Optimal,
        $true,
        [System.Text.Encoding]::UTF8
    )

    $HashObj = Get-FileHash -LiteralPath $ZipPath -Algorithm SHA256
    $ShaLine = "{0} *{1}" -f $HashObj.Hash.ToLowerInvariant(), $ZipName
    [System.IO.File]::WriteAllText($ShaPath, ($ShaLine + "`n"), [System.Text.UTF8Encoding]::new($false))

    Write-Host "[build-desktop] Done!"
    Write-Host "  AppDir: $AppDir"
    Write-Host "  Zip:    $ZipPath ($([Math]::Round((Get-Item -LiteralPath $ZipPath).Length / 1MB, 2)) MB)"
    Write-Host "  SHA256: $ShaLine"
}
finally {
    foreach ($envKey in $PrevBuildEnv.Keys) {
        if ($null -eq $PrevBuildEnv[$envKey]) {
            Remove-Item "Env:$envKey" -ErrorAction SilentlyContinue
        } else {
            Set-Item "Env:$envKey" -Value $PrevBuildEnv[$envKey]
        }
    }
}
