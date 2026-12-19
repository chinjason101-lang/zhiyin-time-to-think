# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Environment & live-load diagnostics for Zhiyin · Time to Think (dsh-video-v2).
  Auto-discovers DSH_HOME, DSH NEXT Desktop, prerequisites, bundle registration,
  optional Local ASR assets, and live plugin runtime status (runtime.json).
#>
param(
    [string]$DshHome,
    [switch]$Json
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

. (Join-Path $PSScriptRoot 'lib\dsh-discovery.ps1')

$homeInfo = Resolve-ZhiyinDshHome -DshHome $DshHome -AllowMissing -AllowAmbiguous
$resolvedHome = if ($homeInfo.path) { [string]$homeInfo.path } else { '' }
$osArch = Get-ZhiyinOsArchitecture
$isX64 = ($osArch -ieq 'X64')
$dshApp = Find-ZhiyinDshApp $resolvedHome

$node = Find-ZhiyinTool -Name 'node.exe' -DshHome $resolvedHome -EnvVar 'ZHIYIN_NODE_PATH' -ConfigKey 'node' -ExtraDirs @((Join-Path $env:ProgramFiles 'nodejs'))
$nodeVer = $null
$nodeSqliteOk = $false
if ($node) {
    try {
        $nodeVer = (& $node -v 2>$null).Trim()
        & $node -e "import('node:sqlite').then(()=>process.exit(0)).catch(()=>process.exit(1))" 2>$null
        $nodeSqliteOk = ($LASTEXITCODE -eq 0)
    } catch {}
}

$ffmpegDirs = @(
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'),
    (Join-Path $env:USERPROFILE 'scoop\shims'),
    (Join-Path $env:USERPROFILE '.local\bin'),
    'C:\ProgramData\chocolatey\bin',
    (Join-Path $env:ProgramFiles 'FFmpeg\bin'),
    'C:\ffmpeg\bin'
)
$ffmpeg = Find-ZhiyinTool -Name 'ffmpeg.exe' -DshHome $resolvedHome -EnvVar 'ZHIYIN_FFMPEG_PATH' -ConfigKey 'ffmpeg' -ExtraDirs $ffmpegDirs
$ffprobeDirs = if ($ffmpeg) { @((Split-Path $ffmpeg -Parent)) + $ffmpegDirs } else { $ffmpegDirs }
$ffprobe = Find-ZhiyinTool -Name 'ffprobe.exe' -DshHome $resolvedHome -EnvVar 'ZHIYIN_FFPROBE_PATH' -ConfigKey 'ffprobe' -ExtraDirs $ffprobeDirs
$ytDlp = Find-ZhiyinTool -Name 'yt-dlp.exe' -DshHome $resolvedHome -EnvVar 'ZHIYIN_YT_DLP_PATH' -ConfigKey 'ytDlp' -ExtraDirs @(
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'),
    (Join-Path $env:USERPROFILE 'scoop\shims'),
    (Join-Path $env:USERPROFILE '.local\bin'),
    'C:\ProgramData\chocolatey\bin'
)
$pwsh = Find-ZhiyinTool -Name 'pwsh.exe' -DshHome $resolvedHome -EnvVar 'ZHIYIN_PWSH_PATH' -ConfigKey 'pwsh' -ExtraDirs @(
    (Join-Path $env:ProgramFiles 'PowerShell\7'),
    (Join-Path $env:ProgramFiles 'PowerShell\7-preview'),
    (Join-Path ${env:ProgramFiles(x86)} 'PowerShell\7'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps')
)

$profilePkg = if ($resolvedHome) { Join-Path $resolvedHome 'profiles\desktop\package.json' } else { $null }
$profileFound = [bool]($profilePkg -and (Test-Path -LiteralPath $profilePkg -PathType Leaf))
$installedSpec = $null
$installedVersion = $null
$registeredInBundles = $false
$lockfileStatus = 'unverified'
$hasLegacyCordisPatch = $false

if ($profileFound) {
    try {
        $pkg = Read-ZhiyinJsonUtf8 $profilePkg
        if ($null -ne $pkg.PSObject.Properties['dependencies'] -and $pkg.dependencies -and $null -ne $pkg.dependencies.PSObject.Properties['dsh-video-v2']) {
            $installedSpec = [string]$pkg.dependencies.'dsh-video-v2'
        }
        if ($null -ne $pkg.PSObject.Properties['dsh'] -and $pkg.dsh -and
            $null -ne $pkg.dsh.PSObject.Properties['profile'] -and $pkg.dsh.profile -and
            $null -ne $pkg.dsh.profile.PSObject.Properties['bundles'] -and $pkg.dsh.profile.bundles) {
            $registeredInBundles = (@($pkg.dsh.profile.bundles) -contains 'dsh-video-v2')
        }
    } catch {}
    $cordisPatchPath = Join-Path $resolvedHome 'profiles\desktop\cordis.patch.yml'
    if (Test-Path -LiteralPath $cordisPatchPath -PathType Leaf) {
        try {
            $patchText = Read-ZhiyinTextUtf8 $cordisPatchPath
            $hasLegacyCordisPatch = ($patchText -match 'dsh-video-v2')
        } catch {}
    }
}

$junctionPath = if ($resolvedHome) { Join-Path $resolvedHome 'profiles\desktop\node_modules\dsh-video-v2' } else { $null }
$entryReady = [bool]($junctionPath -and (Test-Path -LiteralPath (Join-Path $junctionPath 'index.mjs') -PathType Leaf))
$installedEntryReal = $null
if ($junctionPath -and (Test-Path -LiteralPath (Join-Path $junctionPath 'package.json') -PathType Leaf)) {
    try {
        $installedVersion = [string](Read-ZhiyinJsonUtf8 (Join-Path $junctionPath 'package.json')).version
    } catch {}
}
$link = if ($junctionPath) { Get-ZhiyinLinkInfo $junctionPath } else { $null }
if ($entryReady) {
    $entryDir = if ($link.targetFullPath) { $link.targetFullPath } else { $junctionPath }
    $installedEntryReal = Join-Path $entryDir 'index.mjs'
}
if ($profileFound) {
    # Offline fallback deliberately leaves the lockfile untouched. Keep activation independent.
    try {
        $profileDir = Split-Path -Parent $profilePkg
        if (-not (Test-ZhiyinLockfilePresent (Join-Path $profileDir 'pnpm-lock.yaml'))) {
            $lockfileStatus = 'absent'
        } elseif ($installedSpec -and $link.isDirectory -and $link.linkType -ceq 'Junction' -and
                  $link.targetIsDirectory -and -not $link.targetIsReparsePoint) {
            $depTarget = Resolve-ZhiyinDepSpecTarget $installedSpec $profileDir
            if ($depTarget -and (Test-ZhiyinSamePath $depTarget $link.targetFullPath)) {
                Assert-ZhiyinLockfileTarget $profileDir 'dsh-video-v2' $link.targetFullPath
                $lockfileStatus = 'verified'
            }
        }
    } catch { $lockfileStatus = 'unverified' }
}

$dataRoot = if ($resolvedHome) { Join-Path $resolvedHome 'video-v2' } else { $null }
$runtimeInfo = $null
$runtimeLoaded = $false
$runtimeStaleReason = $null
$runtimePidAlive = $false
if ($dataRoot) {
    $runtimePath = Join-Path $dataRoot 'runtime.json'
    if (Test-Path -LiteralPath $runtimePath -PathType Leaf) {
        try {
            $rt = Read-ZhiyinJsonUtf8 $runtimePath
            $pidVal = if ($null -ne $rt.PSObject.Properties['pid']) { [int]$rt.pid } else { 0 }
            $rtVersion = if ($null -ne $rt.PSObject.Properties['version']) { [string]$rt.version } else { $null }
            $rtEntry = if ($null -ne $rt.PSObject.Properties['entry']) { [string]$rt.entry } else { $null }
            $rtHostExe = if ($null -ne $rt.PSObject.Properties['hostExe']) { [string]$rt.hostExe } else { $null }
            $rtStartedRawObj = if ($null -ne $rt.PSObject.Properties['startedAt']) { $rt.startedAt } else { $null }
            $rtStartedAtRaw = $null
            $rtStartedUtc = $null
            if ($rtStartedRawObj -is [DateTimeOffset]) {
                $rtStartedUtc = $rtStartedRawObj.UtcDateTime
                $rtStartedAtRaw = $rtStartedRawObj.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            } elseif ($rtStartedRawObj -is [DateTime]) {
                $dtVal = $rtStartedRawObj
                $rtStartedUtc = if ($dtVal.Kind -eq [DateTimeKind]::Unspecified) {
                    [DateTime]::SpecifyKind($dtVal, [DateTimeKind]::Utc)
                } else {
                    $dtVal.ToUniversalTime()
                }
                $rtStartedAtRaw = $rtStartedUtc.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
            } elseif ($null -ne $rtStartedRawObj -and [string]$rtStartedRawObj) {
                $rtStartedAtRaw = [string]$rtStartedRawObj
                try {
                    $rtStartedUtc = [DateTimeOffset]::Parse(
                        $rtStartedAtRaw,
                        [Globalization.CultureInfo]::InvariantCulture,
                        [Globalization.DateTimeStyles]::RoundtripKind
                    ).UtcDateTime
                } catch {}
            }

            $procObj = if ($pidVal -gt 0) { Get-Process -Id $pidVal -ErrorAction SilentlyContinue } else { $null }
            $runtimePidAlive = [bool]$procObj
            $pidIdentityValid = $false
            $pidCheckDetail = $null
            $procName = $null
            $procExe = $null
            $procStartUtc = $null

            if ($runtimePidAlive) {
                $procName = [string]$procObj.ProcessName
                try { $procExe = [string]$procObj.Path } catch {}
                try { $procStartUtc = $procObj.StartTime.ToUniversalTime() } catch {}
                $cimProc = $null
                try { $cimProc = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $pidVal" -ErrorAction SilentlyContinue } catch {}
                if (-not $procExe -and $cimProc -and $cimProc.ExecutablePath) { $procExe = [string]$cimProc.ExecutablePath }
                $procCmd = if ($cimProc -and $cimProc.CommandLine) { [string]$cimProc.CommandLine } else { '' }

                # Guard against PID reuse: process must have started before or shortly around runtime.json startedAt
                $timeValid = $true
                if ($rtStartedUtc -and $procStartUtc -and ($procStartUtc -gt $rtStartedUtc.AddSeconds(120))) {
                    $timeValid = $false
                    $pidCheckDetail = 'process-started-after-runtime-timestamp'
                }

                # Guard against PID reuse: verify process identity matches recorded hostExe or DSH NEXT / node host
                $exeValid = $false
                if ($rtHostExe -and $procExe) {
                    try {
                        $exeValid = Test-ZhiyinSamePath $procExe $rtHostExe
                    } catch { $exeValid = $false }
                    if (-not $exeValid) { $pidCheckDetail = 'process-exe-mismatch' }
                } else {
                    if ($procName -ieq 'DSH NEXT' -or ($procExe -and $procExe -match 'DSH NEXT\.exe$')) {
                        $exeValid = $true
                    } elseif ($procName -ieq 'node' -and ($procCmd -match 'host\.js|dsh-video-v2|app\.asar|dsh-host')) {
                        $exeValid = $true
                    } else {
                        $pidCheckDetail = "unexpected-process-name:$procName"
                    }
                }
                if ($timeValid -and $exeValid) {
                    $pidIdentityValid = $true
                }
            }

            $versionMatchesInstalled = [bool]($installedVersion -and ($rtVersion -ceq $installedVersion))
            $entryMatchesInstalled = $false
            if ($installedEntryReal -and $rtEntry) {
                try {
                    $entryMatchesInstalled = Test-ZhiyinSamePath $rtEntry $installedEntryReal
                } catch { $entryMatchesInstalled = $false }
            }

            $regTools = @(if ($null -ne $rt.PSObject.Properties['registered'] -and $rt.registered) { $rt.registered })
            $requiredTools = @('video_help','video_locate','video_prefetch','video_probe','video_report','video_status','video_storyboard','video_subtitles','video_zoom')
            if (-not $runtimePidAlive) {
                $runtimeStaleReason = 'pid-not-running'
            } elseif (-not $pidIdentityValid) {
                $runtimeStaleReason = 'pid-reused'
            } elseif (-not $versionMatchesInstalled) {
                $runtimeStaleReason = 'version-mismatch'
            } elseif (-not $entryMatchesInstalled) {
                $runtimeStaleReason = 'entry-mismatch'
            } elseif (@($regTools).Count -ne 9 -or @($requiredTools | Where-Object { $regTools -cnotcontains $_ }).Count -gt 0) {
                $runtimeStaleReason = 'incomplete-tools'
            }

            $runtimeLoaded = ($null -eq $runtimeStaleReason)
            $runtimeInfo = [ordered]@{
                version = $rtVersion
                installedVersion = $installedVersion
                versionMatchesInstalled = $versionMatchesInstalled
                entry = $rtEntry
                entryMatchesInstalled = $entryMatchesInstalled
                pid = $pidVal
                pidAlive = $runtimePidAlive
                pidIdentityValid = $pidIdentityValid
                pidCheckDetail = $pidCheckDetail
                processName = $procName
                staleReason = $runtimeStaleReason
                effective = if ($null -ne $rt.PSObject.Properties['effective']) { [string]$rt.effective } else { $null }
                nativeOwnerBridge = if ($null -ne $rt.PSObject.Properties['nativeOwnerBridge']) { [bool]$rt.nativeOwnerBridge } else { $null }
                networkMode = if ($null -ne $rt.PSObject.Properties['networkMode']) { [string]$rt.networkMode } else { $null }
                pwshAvailable = if ($null -ne $rt.PSObject.Properties['pwshAvailable']) { [bool]$rt.pwshAvailable } else { $null }
                localAsrReady = if ($null -ne $rt.PSObject.Properties['localAsrReady']) { [bool]$rt.localAsrReady } else { $null }
                registeredToolsCount = $regTools.Count
                registered = $regTools
                startedAt = $rtStartedAtRaw
            }
        } catch {
            $runtimeStaleReason = 'unreadable-runtime-json'
        }
    }
}

$localAsrRoot = if ($dataRoot) { Join-Path $dataRoot 'local-asr' } else { $null }
$nativeReady = $false
$ggufReady = $false
if ($localAsrRoot) {
    $nativeDir = Join-Path $localAsrRoot 'native'
    $missingNative = @(@('opt0c_native.exe','libomp.dll','libc++.dll','libunwind.dll') |
        Where-Object { -not (Test-Path -LiteralPath (Join-Path $nativeDir $_) -PathType Leaf) })
    $nativeReady = ($missingNative.Count -eq 0)
    $ggufPath = Join-Path $localAsrRoot 'models\firered-aed-fp32.gguf'
    if (Test-Path -LiteralPath $ggufPath -PathType Leaf) {
        $ggufReady = ((Get-Item -LiteralPath $ggufPath).Length -eq 4731743648)
    }
}

$dshRunning = (@(Get-Process -Name 'DSH NEXT' -ErrorAction SilentlyContinue).Count -gt 0)
$bundleActivationReady = [bool]($entryReady -and ($registeredInBundles -or $hasLegacyCordisPatch))

$bundleRecoverScript = if ($junctionPath) { Join-Path $junctionPath 'scripts\recover-task.ps1' } else { $null }
$bundleSettingsScript = if ($junctionPath) { Join-Path $junctionPath 'scripts\open-settings.ps1' } else { $null }
$bundleMaintenanceReady = [bool]($bundleRecoverScript -and (Test-Path -LiteralPath $bundleRecoverScript -PathType Leaf) -and
    $bundleSettingsScript -and (Test-Path -LiteralPath $bundleSettingsScript -PathType Leaf))

$settlementFenceActive = $false
$reportTemplateMode = 'default'
$reportTemplateCustomExists = $false
$reportTemplateBytes = 0
$reportTemplateLarge = $false
if ($dataRoot) {
    $settlementFenceActive = [bool](Test-Path -LiteralPath (Join-Path $dataRoot 'audio\gateway\admission-blocked.json') -PathType Leaf)
    $tplCfgPath = Join-Path $dataRoot 'owner\report-template.json'
    $tplCustomPath = Join-Path $dataRoot 'owner\report-templates\custom.md'
    if (Test-Path -LiteralPath $tplCustomPath -PathType Leaf) {
        $reportTemplateCustomExists = $true
        try {
            $reportTemplateBytes = [long](Get-Item -LiteralPath $tplCustomPath).Length
            $reportTemplateLarge = ($reportTemplateBytes -gt 16384 -and $reportTemplateBytes -le 65536)
        } catch {}
    }
    if (Test-Path -LiteralPath $tplCfgPath -PathType Leaf) {
        try {
            $tplCfg = Read-ZhiyinJsonUtf8 $tplCfgPath
            if ($null -ne $tplCfg.PSObject.Properties['mode'] -and [string]$tplCfg.mode -ceq 'custom') {
                $reportTemplateMode = 'custom'
            }
        } catch {}
    }
}

$report = [ordered]@{
    os = [System.Environment]::OSVersion.VersionString
    is64Bit = [System.Environment]::Is64BitOperatingSystem
    osArchitecture = $osArch
    isX64 = $isX64
    dshHome = $resolvedHome
    dshHomeSource = $homeInfo.source
    dshHomeAmbiguous = [bool]$homeInfo.ambiguous
    dshHomeCandidates = @($homeInfo.candidates | ForEach-Object { [ordered]@{ path = $_.path; source = $_.source } })
    dshApp = if ($dshApp) { [ordered]@{ found = $true; exe = $dshApp.exe; version = $dshApp.version; hasPluginCli = $dshApp.hasPluginCli } } else { [ordered]@{ found = $false; exe = $null; version = $null; hasPluginCli = $false } }
    dshProcessRunning = $dshRunning
    dshProfileFound = $profileFound
    installedSpec = $installedSpec
    installedVersion = $installedVersion
    isLegacyRc = [bool]($installedVersion -and $installedVersion -like '1.0.0-rc.*')
    persistence = [ordered]@{
        entryReady = $entryReady
        registeredInBundles = $registeredInBundles
        registeredInLockfile = ($lockfileStatus -eq 'verified')
        lockfileStatus = $lockfileStatus
        hasLegacyCordisPatch = $hasLegacyCordisPatch
        activationReady = $bundleActivationReady
        bundleMaintenanceReady = $bundleMaintenanceReady
    }
    runtimeLoaded = $runtimeLoaded
    runtimeStaleReason = $runtimeStaleReason
    runtime = $runtimeInfo
    tools = [ordered]@{
        node = [ordered]@{ found = [bool]$node; path = $node; version = $nodeVer; sqliteSupported = $nodeSqliteOk; installHint = 'winget install OpenJS.NodeJS.LTS' }
        ffmpeg = [ordered]@{ found = [bool]$ffmpeg; path = $ffmpeg; installHint = 'winget install Gyan.FFmpeg' }
        ffprobe = [ordered]@{ found = [bool]$ffprobe; path = $ffprobe; installHint = 'Included with FFmpeg (winget install Gyan.FFmpeg)' }
        ytDlp = [ordered]@{ found = [bool]$ytDlp; path = $ytDlp; installHint = 'winget install yt-dlp.yt-dlp' }
        pwsh7 = [ordered]@{ found = [bool]$pwsh; path = $pwsh; installHint = 'winget install Microsoft.PowerShell' }
    }
    localAsrOptional = [ordered]@{
        root = $localAsrRoot
        nativeBinariesReady = $nativeReady
        ggufModelReady = $ggufReady
    }
    supportedPublicSources = @('local', 'bilibili', 'youtube')
    douyinDefaultEnabled = $false
    cloudOnlyReady = [bool]($node -and $nodeSqliteOk -and $ffmpeg -and $ffprobe -and $ytDlp -and $pwsh)
    recovery = [ordered]@{
        settlementFenceActive = $settlementFenceActive
        bundleRecoverScript = if ($bundleMaintenanceReady) { $bundleRecoverScript } else { $null }
        recoverCommand = if ($bundleMaintenanceReady -and $resolvedHome) {
            "powershell -ExecutionPolicy Bypass -File `"$bundleRecoverScript`" -DshHome `"$resolvedHome`" -Status"
        } elseif ($resolvedHome) {
            ".\scripts\recover-task.ps1 -DshHome `"$resolvedHome`" -Status"
        } else {
            '.\scripts\recover-task.ps1 -Status'
        }
    }
    reportTemplate = [ordered]@{
        mode = $reportTemplateMode
        customFileExists = $reportTemplateCustomExists
        customBytes = $reportTemplateBytes
        largeTemplate = $reportTemplateLarge
    }
}

if ($Json) {
    $report | ConvertTo-Json -Depth 6
    exit 0
}

Write-Host '=== Zhiyin · Time to Think (dsh-video-v2) Doctor ===' -ForegroundColor Cyan
Write-Host ("OS Architecture : $osArch (isX64=$isX64)")
if (-not $isX64) {
    Write-Warning "Detected OS architecture '$osArch'. Public Beta v1.0.0-beta.1 is verified on Windows x64 only; ARM64 / non-x64 platforms are not verified."
}
if ($homeInfo.ambiguous) {
    Write-Warning 'Multiple DSH NEXT data directories detected. Re-run with -DshHome "<chosen-path>":'
    foreach ($c in $homeInfo.candidates) { Write-Host ("  - {0} ({1})" -f $c.path, $c.source) }
} else {
    Write-Host ("DSH_HOME        : " + $(if ($resolvedHome) { "$resolvedHome [$($homeInfo.source)]" } else { '(not detected - pass -DshHome)' }))
}
Write-Host ("DSH NEXT App    : " + $(if ($dshApp) { "OK ($($dshApp.version)) $($dshApp.exe)" } else { 'Not auto-detected (offline fallback installer available)' }))
Write-Host ("DSH Profile     : " + $(if ($profileFound) { 'OK' } else { 'NOT FOUND' }))
Write-Host ("Installed Plugin: " + $(if ($installedVersion) { "$installedVersion ($installedSpec)" } else { 'Not installed' }))
Write-Host ("Bundle Persist  : " + $(if ($bundleActivationReady) { "Active (bundles=$registeredInBundles)" } else { "Not activated (bundles=$registeredInBundles, entry=$entryReady)" }))
Write-Host ("CLI Lockfile    : $lockfileStatus (required only for dsh-plugin-cli)")
Write-Host ("Live Host Load  : " + $(if ($runtimeLoaded) { "VERIFIED (v$($runtimeInfo.version), $($runtimeInfo.registeredToolsCount)/9 tools, route=$($runtimeInfo.effective), pid=$($runtimeInfo.pid))" } elseif ($runtimeInfo) { "STALE/UNVERIFIED ($runtimeStaleReason; recorded=v$($runtimeInfo.version), installed=v$installedVersion, pid=$($runtimeInfo.pid))" } else { 'Not yet loaded (start DSH NEXT Desktop to verify)' }))
if ($report.isLegacyRc) {
    Write-Warning "Detected legacy internal RC ($installedVersion). In SemVer 2.0.0, 1.0.0-beta.1 sorts lower than 1.0.0-rc.*. Do not overwrite an active personal RC installation unless you explicitly pass -AllowRcMigration."
}
Write-Host ("Node.js (>=22)  : " + $(if ($node -and $nodeSqliteOk) { "OK ($nodeVer) $node" } else { 'MISSING or missing node:sqlite (winget install OpenJS.NodeJS.LTS)' }))
Write-Host ("FFmpeg          : " + $(if ($ffmpeg) { "OK $ffmpeg" } else { 'MISSING (winget install Gyan.FFmpeg)' }))
Write-Host ("FFprobe         : " + $(if ($ffprobe) { "OK $ffprobe" } else { 'MISSING (included with FFmpeg)' }))
Write-Host ("yt-dlp          : " + $(if ($ytDlp) { "OK $ytDlp" } else { 'MISSING (winget install yt-dlp.yt-dlp)' }))
Write-Host ("PowerShell 7    : " + $(if ($pwsh) { "OK $pwsh" } else { 'MISSING (safe degraded mode; install via winget install Microsoft.PowerShell for DPAPI Bailian Key & settings panel)' }))
Write-Host ("Local ASR (opt) : " + $(if ($nativeReady -and $ggufReady) { 'Files detected (run setup-local-asr.ps1 -VerifyOnly & verify runtime.localAsrReady)' } else { 'Not installed (Cloud ASR is default once credentials & budget are configured)' }))
Write-Host ("Default Sources : Bilibili, YouTube, Authorized Local Media (Douyin disabled by default)")
Write-Host ("Report Template : " + $(if ($reportTemplateMode -ceq 'custom' -and $reportTemplateCustomExists -and $reportTemplateLarge) { "Custom (owner\report-templates\custom.md, $reportTemplateBytes bytes - exceeds 16 KiB recommended size, may increase report input tokens)" } elseif ($reportTemplateMode -ceq 'custom' -and $reportTemplateCustomExists) { "Custom (owner\report-templates\custom.md, $reportTemplateBytes bytes)" } elseif ($reportTemplateMode -ceq 'custom') { 'Custom configured but missing (will fall back to built-in default)' } else { 'Built-in default' }))
if ($settlementFenceActive) {
    Write-Warning ("Cloud ASR settlement fence is ACTIVE (admission-blocked.json). Run: " + $report.recovery.recoverCommand)
}
