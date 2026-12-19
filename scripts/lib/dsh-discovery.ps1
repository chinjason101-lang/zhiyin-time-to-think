# Copyright (c) 2026 chinjason101-lang
# SPDX-License-Identifier: SUL-1.0
<#
.SYNOPSIS
  Shared DSH NEXT Desktop discovery, official plugin-cli runner, and tool probe helpers
  for Zhiyin · Time to Think (dsh-video-v2).
#>

# Shared DSH NEXT Desktop discovery, official plugin-cli runner, UTF-8 JSON helpers, and tool probe helpers
# for Zhiyin · Time to Think (dsh-video-v2).

function Read-ZhiyinTextUtf8([string]$Path) {
    $sr = [IO.StreamReader]::new($Path, [Text.UTF8Encoding]::new($false), $true)
    try { return $sr.ReadToEnd() } finally { $sr.Dispose() }
}

function Read-ZhiyinJsonUtf8([string]$Path) {
    return (Read-ZhiyinTextUtf8 $Path | ConvertFrom-Json)
}

function Write-ZhiyinTextUtf8([string]$Path, [string]$Content) {
    [IO.File]::WriteAllText($Path, $Content, [Text.UTF8Encoding]::new($false))
}

function Get-ZhiyinFileSha256([string]$Path) {
    # Windows PowerShell launched via another runtime may inherit a module path
    # without Get-FileHash. Always surface read failures to the component verifier.
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $fileStream = [IO.File]::OpenRead($Path)
        try { return [BitConverter]::ToString($sha.ComputeHash($fileStream)).Replace('-', '').ToLowerInvariant() }
        finally { $fileStream.Dispose() }
    } finally { $sha.Dispose() }
}

function Normalize-ZhiyinPath([string]$Path) {
    if (-not $Path) { return '' }
    $clean = $Path.Trim()
    if ($clean.StartsWith('\??\')) {
        $clean = $clean.Substring(4)
    } elseif ($clean.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
        $clean = '\\' + $clean.Substring(8)
    } elseif ($clean.StartsWith('\\?\')) {
        $clean = $clean.Substring(4)
    }
    $full = [IO.Path]::GetFullPath($clean)
    $root = [IO.Path]::GetPathRoot($full)
    if ($root -and $full.Length -gt $root.Length) {
        $full = $full.TrimEnd('\', '/')
    }
    return $full
}

# Windows path equality must not fold distinct Unicode spellings or ignorable characters.
function Test-ZhiyinSamePath([string]$Left, [string]$Right) {
    if (-not $Left -or -not $Right) { return $false }
    return [string]::Equals((Normalize-ZhiyinPath $Left), (Normalize-ZhiyinPath $Right), [StringComparison]::OrdinalIgnoreCase)
}

function Test-ZhiyinPathPresent([string]$Path) {
    if (-not $Path) { return $false }
    try {
        $null = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        return $true
    } catch {
        return $false
    }
}

function Get-ZhiyinLinkInfo([string]$Path) {
    $item = $null
    try {
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    } catch {
        $item = $null
    }
    if ($null -eq $item) {
        return [pscustomobject]@{
            exists = $false
            isDirectory = $false
            isReparsePoint = $false
            linkType = $null
            rawTarget = $null
            targetFullPath = $null
            targetExists = $false
            targetIsDirectory = $false
            targetIsReparsePoint = $false
        }
    }
    $isDir = [bool]($item.Attributes -band [IO.FileAttributes]::Directory)
    $isReparse = [bool]($item.Attributes -band [IO.FileAttributes]::ReparsePoint)
    $linkType = if ($isReparse -and $null -ne $item.PSObject.Properties['LinkType'] -and $item.LinkType) {
        [string]$item.LinkType
    } else {
        $null
    }
    $rawTarget = $null
    if ($isReparse -and $null -ne $item.PSObject.Properties['Target'] -and $null -ne $item.Target) {
        if ($item.Target -is [string]) {
            $trimmed = $item.Target.Trim()
            if ($trimmed) { $rawTarget = $trimmed }
        } else {
            $arr = @($item.Target | Where-Object { $_ -and ([string]$_).Trim() })
            if ($arr.Count -eq 1) { $rawTarget = ([string]$arr[0]).Trim() }
        }
    }
    $targetFull = $null
    $targetExists = $false
    $targetIsDir = $false
    $targetIsReparse = $false
    if ($rawTarget) {
        try {
            $cleanTarget = $rawTarget
            if ($cleanTarget.StartsWith('\??\')) {
                $cleanTarget = $cleanTarget.Substring(4)
            } elseif ($cleanTarget.StartsWith('\\?\UNC\', [StringComparison]::OrdinalIgnoreCase)) {
                $cleanTarget = '\\' + $cleanTarget.Substring(8)
            } elseif ($cleanTarget.StartsWith('\\?\')) {
                $cleanTarget = $cleanTarget.Substring(4)
            }
            if ([IO.Path]::IsPathRooted($cleanTarget)) {
                $targetFull = Normalize-ZhiyinPath $cleanTarget
            } else {
                $parentDir = Split-Path -Parent (Normalize-ZhiyinPath $Path)
                $targetFull = Normalize-ZhiyinPath (Join-Path $parentDir $cleanTarget)
            }
            try {
                $tItem = Get-Item -LiteralPath $targetFull -Force -ErrorAction Stop
                $targetExists = $true
                $targetIsDir = [bool]($tItem.Attributes -band [IO.FileAttributes]::Directory)
                $targetIsReparse = [bool]($tItem.Attributes -band [IO.FileAttributes]::ReparsePoint)
            } catch {
                $targetExists = $false
            }
        } catch {
            $targetFull = $null
        }
    }
    return [pscustomobject]@{
        exists = $true
        isDirectory = $isDir
        isReparsePoint = $isReparse
        linkType = $linkType
        rawTarget = $rawTarget
        targetFullPath = $targetFull
        targetExists = $targetExists
        targetIsDirectory = $targetIsDir
        targetIsReparsePoint = $targetIsReparse
    }
}

function Parse-ZhiyinSemVer([string]$Version) {
    if (-not $Version) { return $null }
    $v = $Version.Trim()
    $pattern = '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$'
    if ($v -notmatch $pattern) { return $null }
    $maj = [int]$Matches[1]
    $min = [int]$Matches[2]
    $pat = [int]$Matches[3]
    $preStr = if ($Matches[4]) { [string]$Matches[4] } else { '' }
    $buildStr = if ($Matches[5]) { [string]$Matches[5] } else { '' }
    $preParts = @()
    if ($preStr) {
        $preParts = @($preStr.Split('.'))
        foreach ($part in $preParts) {
            if ($part -match '^[0-9]+$' -and $part.Length -gt 1 -and $part.StartsWith('0')) {
                return $null
            }
        }
    }
    return [pscustomobject]@{
        major = $maj
        minor = $min
        patch = $pat
        prerelease = $preParts
        build = $buildStr
    }
}

function Compare-ZhiyinSemVer([string]$Left, [string]$Right) {
    $a = Parse-ZhiyinSemVer $Left
    $b = Parse-ZhiyinSemVer $Right
    if ($null -eq $a -or $null -eq $b) { return $null }
    if ($a.major -ne $b.major) { return [math]::Sign($a.major - $b.major) }
    if ($a.minor -ne $b.minor) { return [math]::Sign($a.minor - $b.minor) }
    if ($a.patch -ne $b.patch) { return [math]::Sign($a.patch - $b.patch) }
    $aPre = @($a.prerelease)
    $bPre = @($b.prerelease)
    if ($aPre.Count -eq 0 -and $bPre.Count -eq 0) { return 0 }
    if ($aPre.Count -eq 0) { return 1 }
    if ($bPre.Count -eq 0) { return -1 }
    $limit = [math]::Min($aPre.Count, $bPre.Count)
    for ($i = 0; $i -lt $limit; $i++) {
        $pa = [string]$aPre[$i]
        $pb = [string]$bPre[$i]
        if ($pa -ceq $pb) { continue }
        $aNum = $pa -match '^[0-9]+$'
        $bNum = $pb -match '^[0-9]+$'
        if ($aNum -and $bNum) {
            $na = [decimal]$pa
            $nb = [decimal]$pb
            if ($na -ne $nb) { return [math]::Sign($na.CompareTo($nb)) }
            continue
        }
        if ($aNum -and -not $bNum) { return -1 }
        if (-not $aNum -and $bNum) { return 1 }
        $ord = [string]::CompareOrdinal($pa, $pb)
        if ($ord -ne 0) { return [math]::Sign($ord) }
    }
    if ($aPre.Count -ne $bPre.Count) { return [math]::Sign($aPre.Count - $bPre.Count) }
    return 0
}

function Assert-ZhiyinPython312x64 {
    param(
        [Parameter(Mandatory)][string]$PythonPath,
        [string]$Source = 'Python',
        [int]$TimeoutMs = 15000
    )
    if (-not $PythonPath -or -not (Test-Path -LiteralPath $PythonPath -PathType Leaf)) {
        throw "Python 3.12 (64-bit) executable not found ($Source): '$PythonPath'. Please pass a valid 64-bit Python 3.12 executable via -PythonPath '<path-to-python312-x64>\python.exe'."
    }
    $fullPath = Normalize-ZhiyinPath $PythonPath
    $isWinApps = ($fullPath -match '(?i)(^|[\\/])Microsoft[\\/]WindowsApps[\\/]')
    if (-not $isWinApps -and $env:LOCALAPPDATA) {
        $winAppsRoot = Normalize-ZhiyinPath (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps')
        if ($fullPath.StartsWith($winAppsRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
            $isWinApps = $true
        }
    }
    if ($isWinApps) {
        throw "Refusing to use WindowsApps Store alias ($Source): '$fullPath'. Specify a real 64-bit Python 3.12 executable via -PythonPath '<path-to-python312-x64>\python.exe'."
    }

    $probeCode = "import platform, struct, sys; print('{0}.{1}.{2}|{3}|{4}'.format(sys.version_info[0], sys.version_info[1], sys.version_info[2], struct.calcsize('P')*8, platform.machine()))"
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $fullPath
    $psi.Arguments = "-c `"$probeCode`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    $proc = $null
    try {
        $proc = [System.Diagnostics.Process]::Start($psi)
        if ($null -eq $proc) {
            throw "Failed to start Python executable ($Source): '$fullPath'."
        }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($TimeoutMs)) {
            try { $proc.Kill() } catch {}
            throw "Python probe timed out after $($TimeoutMs / 1000)s ($Source): '$fullPath'. Please specify a working 64-bit Python 3.12 executable via -PythonPath '<path-to-python312-x64>\python.exe'."
        }
        $stdout = ($stdoutTask.GetAwaiter().GetResult()).Trim()
        $stderr = ($stderrTask.GetAwaiter().GetResult()).Trim()
        $exitCode = $proc.ExitCode
    } catch {
        throw "Python executable is unusable ($Source): '$fullPath'. $($_.Exception.Message) Specify a working 64-bit Python 3.12 executable via -PythonPath '<path-to-python312-x64>\python.exe'."
    } finally {
        if ($null -ne $proc) { $proc.Dispose() }
    }

    if ($exitCode -ne 0) {
        $detail = if ($stderr) { " stderr=$stderr" } else { '' }
        throw "Python executable probe failed with exit code $exitCode ($Source): '$fullPath'.$detail Specify a working 64-bit Python 3.12 executable via -PythonPath '<path-to-python312-x64>\python.exe'."
    }
    if ($stdout -notmatch '^(\d+)\.(\d+)\.(\d+)\|(\d+)\|(.*)$') {
        throw "Python executable returned unexpected probe output ($Source): '$fullPath' (output='$stdout'). Specify a working 64-bit Python 3.12 executable via -PythonPath '<path-to-python312-x64>\python.exe'."
    }
    $pyMajor = [int]$Matches[1]
    $pyMinor = [int]$Matches[2]
    $pyPatch = [int]$Matches[3]
    $pyBits = [int]$Matches[4]
    $pyMachine = [string]$Matches[5]
    if ($pyMajor -ne 3 -or $pyMinor -ne 12) {
        throw "Unsupported Python version $pyMajor.$pyMinor.$pyPatch ($Source): '$fullPath'. Local ASR requires 64-bit Python 3.12. Specify it via -PythonPath '<path-to-python312-x64>\python.exe'."
    }
    if ($pyBits -ne 64) {
        throw "Unsupported Python bitness ${pyBits}-bit ($pyMachine) for version $pyMajor.$pyMinor.$pyPatch ($Source): '$fullPath'. Local ASR requires 64-bit Python 3.12. Specify it via -PythonPath '<path-to-python312-x64>\python.exe'."
    }
    return $fullPath
}

# Missing and inaccessible paths have different meanings during rollback.
function Get-ZhiyinPathAttributes([string]$Path) {
    try { return [IO.File]::GetAttributes($Path) }
    catch [IO.FileNotFoundException] { return $null }
    catch [IO.DirectoryNotFoundException] { return $null }
}

function Write-ZhiyinNewFile([string]$Path, [byte[]]$Bytes) {
    $stream = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None')
    try { $stream.Write($Bytes, 0, $Bytes.Length) } finally { $stream.Dispose() }
}

function Save-ZhiyinOriginal([string]$Path, [byte[]]$Bytes) {
    Write-ZhiyinNewFile $Path $Bytes
    return Get-ZhiyinFileSha256 $Path
}

function Set-ZhiyinOfflineProfile([string]$Path, $Package, [string]$OriginalHash, [string]$TxDir) {
    $next = Join-Path $TxDir 'package.json.next'
    $replaced = Join-Path $TxDir 'package.json.replaced'
    $text = ($Package | ConvertTo-Json -Depth 12) + [char]10
    Write-ZhiyinNewFile $next ([Text.UTF8Encoding]::new($false).GetBytes($text))
    if (-not (Test-ZhiyinRegularFilePresent $Path) -or (Get-ZhiyinFileSha256 $Path) -ne $OriginalHash) {
        throw "Profile changed before offline update: '$Path'."
    }

    # The precheck cannot tell us which file we actually displace. Keep that
    # file separate from both .original and the rollback-only .withdrawn.
    [IO.File]::Move($Path, $replaced)
    if (-not (Test-ZhiyinRegularFilePresent $replaced)) {
        throw "Cannot verify the displaced profile at '$replaced'."
    }
    try {
        if ((Get-ZhiyinFileSha256 $replaced) -ne $OriginalHash) {
            throw "Profile changed during offline update. Preserve '$replaced'."
        }
        [IO.File]::Move($next, $Path)
    } catch {
        # Keep the actual bytes for inspection. Never replace a newer live file.
        $failure = $_
        try { [IO.File]::Copy($replaced, $Path, $false) }
        catch { throw "Offline update failed ($failure). Could not return '$replaced' to '$Path' without overwriting data ($_)." }
        throw $failure
    }
}

function Initialize-ZhiyinDeployment {
    if (-not ('Zhiyin.Deployment' -as [type])) {
        Add-Type -Path (Join-Path $PSScriptRoot 'Deployment.cs') -ErrorAction Stop
    }
}

function Test-ZhiyinRegularFilePresent([string]$Path) {
    $attrs = Get-ZhiyinPathAttributes $Path
    if ($null -eq $attrs) { return $false }
    if ($attrs -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected directory or link at '$Path'. Inspect manually."
    }
    return $true
}

function Test-ZhiyinLockfilePresent([string]$Path) {
    return (Test-ZhiyinRegularFilePresent $Path)
}

function Restore-ZhiyinTransactionFile {
    param([string]$Path, [string]$TxDir, [bool]$HadFile, [byte[]]$OriginalBytes, [string]$OriginalHash)
    $present = Test-ZhiyinRegularFilePresent $Path
    $name = [IO.Path]::GetFileName($Path)
    $withdrawn = Join-Path $TxDir "$name.withdrawn"
    if (-not $HadFile) {
        if ($present) { [IO.File]::Move($Path, $withdrawn) }
        return
    }
    if ($present -and (Get-ZhiyinFileSha256 $Path) -eq $OriginalHash) { return }

    # Prepare the original before touching the live file. File.Replace can silently
    # replace an existing backup. Both Move calls below fail on an occupied name.
    # If interrupted between moves, the transaction retains both versions.
    $temp = Join-Path $TxDir "$name.restore"
    Write-ZhiyinNewFile $temp $OriginalBytes
    if ($present) { [IO.File]::Move($Path, $withdrawn) }
    [IO.File]::Move($temp, $Path)
}

function Restore-ZhiyinLockfile {
    param([string]$Path, [string]$TxDir, [bool]$HadLockfile, [byte[]]$OriginalBytes, [string]$OriginalHash)
    Restore-ZhiyinTransactionFile $Path $TxDir $HadLockfile $OriginalBytes $OriginalHash
}

function Test-ZhiyinOldPlugin($State) {
    $target = $State.oldTarget
    $attrs = Get-ZhiyinPathAttributes $target
    if (-not ($attrs -band [IO.FileAttributes]::Directory) -or ($attrs -band [IO.FileAttributes]::ReparsePoint)) {
        return $false
    }
    if ($State.oldHadEntry -and -not (Test-ZhiyinRegularFilePresent (Join-Path $target 'index.mjs'))) { return $false }
    $manifest = Join-Path $target 'package.json'
    if (-not (Test-ZhiyinRegularFilePresent $manifest)) { return $false }
    return [string]::Equals(([string](Read-ZhiyinJsonUtf8 $manifest).version).Trim(), $State.fromVersion, [StringComparison]::Ordinal)
}

function Invoke-ZhiyinRollback {
    param($State, [string]$TxDir, [string]$ProfileDir, [byte[]]$PkgBytes, [byte[]]$LockBytes, $Failure)
    $upgrade = $State.action -eq 'upgrade'
    $deployed = if ($upgrade) { $State.newStableDir } else { $State.stableDir }
    $link = $State.officialLink
    $issues = New-Object System.Collections.Generic.List[string]
    $preserved = New-Object System.Collections.Generic.List[object]
    $steps = New-Object System.Collections.Generic.List[string]
    $status = [ordered]@{ profile = 'unverified'; lockfile = 'unverified'; link = 'unverified' }
    $State.recoveryStatus = $status
    $State.rollbackVerified = $false
    if ($State.phase -eq 'updating-offline-profile' -and -not $State.updatedProfile) {
        $issues.Add("offline-profile-update-stopped:$($Failure.Exception.Message)")
        $preserved.Add(@{ path=$TxDir; kind='transaction'; reason='Keep original, displaced and pending profile files.' })
        $preserved.Add(@{ path=(Join-Path $ProfileDir 'package.json'); kind='unchecked'; reason='May contain a concurrent edit.' })
        $steps.Add("Compare live package.json with package.json.original, package.json.replaced and package.json.next where present in '$TxDir'. Preserve concurrent edits and resolve any collisions before retrying.")
    }
    $State.phase = 'rollback-unverified'
    $files = @(
        @{ component='profile'; name='package.json'; had=$true; bytes=$PkgBytes; hash=$State.originalPkgSha256 }
        @{ component='lockfile'; name='pnpm-lock.yaml'; had=$State.hadLockfile; bytes=$LockBytes; hash=$State.originalLockSha256 }
    )
    $data = $Failure.Exception.Data
    if ($data.Contains('ProcessTerminated') -and -not [bool]$data['ProcessTerminated']) {
        $issues.Add('cli-process-not-confirmed-stopped')
        $State.stopReason = "Could not confirm plugin-cli process tree termination: $($Failure.Exception.Message)"
        $steps.Add("Do not restore, delete, or retry until plugin-cli and its children are confirmed stopped and DSH NEXT is closed.")
        $steps.Add("Preserve '$TxDir' and inspect '$ProfileDir' and '$link' for concurrent changes before any manual recovery.")
        $preserved.Add(@{ path=$TxDir; kind='transaction'; reason='Keep transaction.json and original backups.' })
        foreach ($file in $files) {
            $path = Join-Path $ProfileDir $file.name
            $preserved.Add(@{ path=$path; kind='unchecked'; reason='CLI may still change this path.' })
            if ($file.had) {
                $backup = Join-Path $TxDir "$($file.name).original"
                $preserved.Add(@{ path=$backup; kind='backup'; reason='Original before invoking CLI.' })
                $steps.Add("Verify '$backup' against SHA-256 $($file.hash). Preserve current data before restoring '$path' if needed.")
            } else {
                $steps.Add("There was no original '$path'. Inspect and preserve any new file before deciding whether to withdraw it.")
            }
        }
        $preserved.Add(@{ path=$link; kind='unchecked'; reason='CLI may still change the plugin entry.' })
        $preserved.Add(@{ path=$deployed; kind='unchecked'; reason='Inspect the new package and its ownership.' })
        if ($upgrade) {
            $preserved.Add(@{ path=$State.oldTarget; kind='previous-plugin'; reason='Verify old version and entry.' })
            $steps.Add("Check the original Junction target '$($State.oldTarget)' and version $($State.fromVersion) before repairing the link.")
        }
        $steps.Add("Retry only after confirming consistent profile, lockfile and link state and resolving any target collision without discarding foreign data.")
    } else {
        # Only recreate the old Junction in an empty slot. Never remove a replacement.
        if ($upgrade -and ($State.cliInvoked -or $State.switchStarted -or $State.switchedJunction)) {
            try {
                if ($null -eq (Get-ZhiyinPathAttributes $link)) {
                    if (Test-ZhiyinOldPlugin $State) {
                        $null = New-Item -ItemType Junction -Path $link -Target $State.oldTarget
                    } else {
                        $issues.Add('old-target-unverifiable-cannot-restore-link')
                    }
                }
            } catch { $issues.Add("old-link-restore-failed:$($_.Exception.Message)") }
        }

        # Offline operations never own lockfile changes. Verify the original
        # state below but leave any changes made by other writers untouched.
        foreach ($file in $files) {
            if (-not ($State.cliInvoked -or ($file.component -eq 'profile' -and $State.updatedProfile))) { continue }
            $path = Join-Path $ProfileDir $file.name
            try {
                Restore-ZhiyinTransactionFile $path $TxDir $file.had $file.bytes $file.hash
            } catch {
                $issues.Add("$($file.name)-restore-failed:$($_.Exception.Message)")
                $preserved.Add(@{ path=$path; kind='unchecked'; reason='Inspect live data and transaction copies.' })
                $steps.Add("Preserve '$path' and all '$($file.name).*' files in '$TxDir'. Inspect collisions and any .withdrawn or .restore files before proceeding.")
            }
        }

        # Independently observe each final state, even when a prior read failed.
        foreach ($file in $files) {
            $path = Join-Path $ProfileDir $file.name
            try {
                $attrs = Get-ZhiyinPathAttributes $path
                $ok = $false
                if ($null -eq $attrs) {
                    $ok = -not $file.had
                } elseif ($file.had -and -not ($attrs -band ([IO.FileAttributes]::Directory -bor [IO.FileAttributes]::ReparsePoint))) {
                    $observedHash = Get-ZhiyinFileSha256 $path
                    if (-not $observedHash) { throw "Could not hash '$path'." }
                    $ok = $observedHash -eq $file.hash
                }
                $status[$file.component] = if ($ok) { 'restored' } else { 'failed' }
                if (-not $ok) {
                    if ($file.had) { $issues.Add("$($file.name)-sha256-mismatch-or-missing") }
                    else { $issues.Add('unexpected-pnpm-lock.yaml-remained') }
                }
            } catch {
                $issues.Add("$($file.name)-verification-failed:$($_.Exception.Message)")
            }
            if ($status[$file.component] -ne 'restored') {
                if ($file.had) {
                    $steps.Add("Verify '$path' manually. Preserve existing data before restoring from '$(Join-Path $TxDir ($file.name + '.original'))'.")
                } else {
                    $steps.Add("Inspect unexpected lockfile path '$path' manually. No lockfile existed before this transaction.")
                }
            }
        }

        try {
            $present = $null -ne (Get-ZhiyinPathAttributes $link)
            $linkOk = -not $upgrade -and -not $present
            if ($present) {
                $current = Get-ZhiyinLinkInfo $link
                if (-not $current.exists) { throw "Cannot inspect '$link'." }
                $isJunction = $current.isDirectory -and $current.isReparsePoint -and $current.linkType -ceq 'Junction'
                if ($upgrade -and $isJunction -and (Test-ZhiyinSamePath $current.targetFullPath $State.oldTarget)) {
                    $linkOk = Test-ZhiyinOldPlugin $State
                    if (-not $linkOk) { $issues.Add('restored-plugin-target-invalid') }
                } else {
                    $issues.Add('unowned-official-link-preserved')
                    if (-not $current.isDirectory -or -not $current.isReparsePoint) {
                        $kind = 'non-link-occupant'
                        $issues.Add('unknown-occupant-at-official-link')
                    } elseif (-not $isJunction) {
                        $kind = if ($current.linkType) { $current.linkType } else { 'unknown-reparse-point' }
                        $issues.Add("non-junction-link-preserved:$kind")
                    } else {
                        $kind = 'Junction'
                        $issues.Add('unverifiable-junction-preserved')
                    }
                    $preserved.Add(@{ path=$link; kind=$kind; target=$current.targetFullPath; reason='Ownership cannot be proven.' })
                }
            }
            $status.link = if ($linkOk) { 'restored' } else { 'failed' }
            if (-not $linkOk) {
                if ($upgrade) { $issues.Add('restored-link-mismatch') }
                else { $issues.Add('official-link-remained') }
            }
        } catch {
            $issues.Add("official-link-inspect-failed:$($_.Exception.Message)")
        }
        if ($status.link -ne 'restored') {
            $steps.Add("Inspect '$link' and its target manually. Do not remove or replace an unverified occupant.")
            if ($upgrade) { $steps.Add("Verify '$($State.oldTarget)' and version $($State.fromVersion) before recreating the old Junction if needed.") }
        }

        foreach ($dir in @($State.stageDir, $deployed)) {
            try {
                if ($null -eq (Get-ZhiyinPathAttributes $dir)) { continue }
            } catch { $issues.Add("directory-inspection-failed:$($_.Exception.Message)") }
            $issues.Add('staging-dir-preserved-manual-cleanup-required')
            $preserved.Add(@{ path=$dir; kind='staging-directory'; reason='Directory or occupant preserved. Ownership not established.' })
            $steps.Add("Inspect '$dir' manually before retrying. Preserve any foreign or concurrently placed data.")
        }
    }
    $State.profileRestored = $status.profile -eq 'restored'
    $State.lockfileRestored = $status.lockfile -eq 'restored'
    $State.linkRestored = $status.link -eq 'restored'
    $State.rollbackIssues = $issues.ToArray()
    $State.preservedPaths = $preserved.ToArray()
    $State.manualRecoverySteps = $steps.ToArray()
    if ($issues.Count -eq 0 -and $State.profileRestored -and $State.lockfileRestored -and $State.linkRestored) {
        $State.rollbackVerified = $true
        $State.phase = 'rolled-back'
    }
}

function Resolve-ZhiyinDepSpecTarget([string]$DepSpec, [string]$ProfileDir) {
    if (-not $DepSpec) { return $null }
    if ($DepSpec -cne $DepSpec.Trim()) { return $null }
    $spec = $DepSpec
    if ($spec -match '^(?:link:|file:///|file:)(.+)$') {
        $rawPath = $Matches[1]
    } elseif ([IO.Path]::IsPathRooted($spec)) {
        $rawPath = $spec
    } else {
        return $null
    }
    if ($rawPath -cne $rawPath.Trim() -or $rawPath -match '[\x00-\x1f]') { return $null }
    $normalizedRaw = $rawPath -replace '/', '\'
    # Drive-relative and current-drive-rooted paths depend on the invoking process.
    if ($normalizedRaw -match '^(?:[A-Za-z]:(?!\\)|\\(?!\\))') { return $null }
    try {
        if ([IO.Path]::IsPathRooted($normalizedRaw)) {
            return (Normalize-ZhiyinPath $normalizedRaw)
        }
        return (Normalize-ZhiyinPath (Join-Path $ProfileDir $normalizedRaw))
    } catch {
        return $null
    }
}

function ConvertFrom-ZhiyinYamlScalar([string]$Raw) {
    if ($null -eq $Raw) { return $null }
    $s = $Raw.Trim()
    if (-not $s) { return $null }
    # Reject block scalars, flow collections, anchors, aliases, tags, or explicit keys.
    if ($s -match '^[|\>\{\[\&\*\!\?]') { return $null }

    if ($s.StartsWith("'")) {
        if ($s -match "^'((?:[^']|'')*)'(?:\s+#.*)?$") {
            $val = $Matches[1].Replace("''", "'")
            if (-not $val) { return $null }
            return $val
        }
        return $null
    }
    if ($s.StartsWith('"')) {
        if ($s -match '^("(?:[^"\\]|\\.)*")(?:\s+#.*)?$') {
            try {
                $val = [string]($Matches[1] | ConvertFrom-Json)
                if (-not $val) { return $null }
                return $val
            } catch {
                return $null
            }
        }
        return $null
    }

    # Unquoted scalar: strip trailing inline comment only when preceded by whitespace.
    $unquoted = ($s -replace '\s+#.*$', '').Trim()
    if (-not $unquoted) { return $null }
    # An apostrophe inside a plain path (e.g. O'Brien) is literal YAML.
    if ($unquoted -match '"|:\s') { return $null }
    return $unquoted
}

function Get-ZhiyinPnpmLockDependencyRecord([string]$LockText, [string]$PkgName) {
    $fail = {
        param([string]$Reason)
        return [pscustomobject]@{
            ok = $false
            reason = $Reason
            scope = $null
            specifier = $null
            version = $null
        }
    }
    if (-not $LockText) { return (& $fail 'lockfile-empty') }
    # Read only the mappings on the path to a direct root dependency.
    # Each frame owns its key indentation and its children's common indentation.
    $stack = [Collections.Generic.Stack[object]]::new()
    $topKeys = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $stack.Push(@{ mode = 'top'; indent = -1; child = 0; keys = $topKeys })
    $lockVersion = $null
    $scope = $null
    $specifier = $null
    $version = $null
    $legacyScalar = $false
    $legacySpec = $null
    $kvPattern = '^(''(?:[^'']|'''')*''|"(?:[^"\\]|\\.)*"|[^:#]+?) *:(?:[ \t]+(.*))?$'

    foreach ($line in ($LockText -split "\r?\n")) {
        if ($line -match '^ *(?:#.*)?$') { continue }
        if ($line -match '^ *\t') { return (& $fail 'tab-indentation-unsupported') }
        $text = $line.TrimStart(' ')
        $indent = $line.Length - $text.Length

        # A single line can close a skipped subtree AND several ancestors.
        while ($indent -le $stack.Peek().indent) { $null = $stack.Pop() }
        $parent = $stack.Peek()
        if ($parent.mode -eq 'skip') { continue }
        if ($parent.mode -eq 'scalar') { return (& $fail 'nested-scalar') }
        if ($parent.child -lt 0) { $parent.child = $indent }
        if ($indent -ne $parent.child) { return (& $fail "misaligned-$($parent.mode)") }
        if ($text -notmatch $kvPattern) { return (& $fail "invalid-$($parent.mode)-entry") }
        $rawKey = $Matches[1]
        $value = [string]$Matches[2]
        if ($value.StartsWith('#')) { $value = '' }
        $key = ConvertFrom-ZhiyinYamlScalar $rawKey
        if (-not $key -or $key -ceq '<<') { return (& $fail 'unsupported-key') }
        if (-not $parent.keys.Add($key)) { return (& $fail "duplicate-$($parent.mode)-key") }

        $next = 'skip'
        switch ($parent.mode) {
            'top' {
                if ($key -ceq 'lockfileVersion') {
                    $lockVersion = ConvertFrom-ZhiyinYamlScalar $value
                    if (-not $lockVersion) { return (& $fail 'invalid-lockfile-version') }
                    $next = 'scalar'
                } elseif ($key -ceq 'importers') {
                    $next = 'importers'
                } elseif ($key -ceq 'dependencies') {
                    $next = 'deps'
                } elseif ($key -ceq 'specifiers') {
                    $next = 'specifiers'
                }
            }
            'importers' {
                if ($key -ceq '.') { $next = 'root' }
            }
            'root' {
                if ($key -ceq 'dependencies') { $next = 'deps' }
                if ($key -ceq 'specifiers') { return (& $fail 'mixed-root-specifiers') }
            }
            'other-deps' {
                if ($key.Equals($PkgName)) { return (& $fail 'conflicting-root-dependency') }
            }
            'specifiers' {
                if ($key.Equals($PkgName)) {
                    $legacySpec = ConvertFrom-ZhiyinYamlScalar $value
                    if (-not $legacySpec) { return (& $fail 'invalid-legacy-specifier') }
                    $next = 'scalar'
                }
            }
            'deps' {
                if ($key.Equals($PkgName)) {
                    if ($scope) { return (& $fail 'duplicate-dependency-entry') }
                    $scope = if ($parent.indent -eq 0) { 'root-dependencies' } else { 'importers' }
                    $next = 'fields'
                    if ($value -and $scope -eq 'root-dependencies') {
                        $version = ConvertFrom-ZhiyinYamlScalar $value
                        $legacyScalar = $true
                        $next = 'scalar'
                    }
                }
            }
            'fields' {
                if ($key -ceq 'specifier') {
                    $specifier = ConvertFrom-ZhiyinYamlScalar $value
                } elseif ($key -ceq 'version') {
                    $version = ConvertFrom-ZhiyinYamlScalar $value
                } else {
                    return (& $fail 'unsupported-dependency-field')
                }
                $next = 'scalar'
            }
        }

        if ($parent.mode -in 'top', 'root' -and $key -cin 'devDependencies', 'optionalDependencies') {
            if ($value -notmatch '^\{\}(?:\s+#.*)?$') { $next = 'other-deps' }
        }
        $frame = @{ mode = $next; indent = $indent; child = -1 }
        if ($next -notin 'skip', 'scalar') {
            if ($value) { return (& $fail "unsupported-inline-$next") }
            $frame.keys = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
        }
        $stack.Push($frame)
    }

    # Decide the format only after reading the whole document, in either key order.
    if ($topKeys.Contains('importers')) {
        if ($topKeys.Contains('dependencies') -or $topKeys.Contains('specifiers') -or
            $topKeys.Contains('devDependencies') -or $topKeys.Contains('optionalDependencies')) {
            return (& $fail 'mixed-lockfile-layouts')
        }
    } elseif ($lockVersion -and $lockVersion -notmatch '^[56](?:\.\d+)?$') {
        return (& $fail 'expected-importers')
    }
    if (-not $scope) { return (& $fail 'dependency-entry-not-found') }
    if ($legacyScalar -and $lockVersion -match '^6(?:\.|$)') { return (& $fail 'expected-dependency-fields') }
    if ($topKeys.Contains('specifiers')) {
        if (-not $legacyScalar -or -not $legacySpec) { return (& $fail 'ambiguous-legacy-specifier') }
        $specifier = $legacySpec
    } elseif ($legacyScalar) {
        # Only the old single-value layout represents both paths with one scalar.
        $specifier = $version
    }
    if (-not $specifier -or -not $version) { return (& $fail 'missing-specifier-or-version') }
    return [pscustomobject]@{
        ok = $true
        reason = $null
        scope = $scope
        specifier = $specifier
        version = $version
    }
}

function Assert-ZhiyinDeployedState {
    param(
        [Parameter(Mandatory)][string]$ProfileDir,
        [Parameter(Mandatory)][string]$PkgName,
        [Parameter(Mandatory)][string]$ExpectedVersion,
        [Parameter(Mandatory)][string]$ExpectedTargetDir,
        [Parameter(Mandatory)][string]$OfficialLink,
        [bool]$RequireLockfile = $false
    )
    $expectedNorm = Normalize-ZhiyinPath $ExpectedTargetDir
    $linkInfo = Get-ZhiyinLinkInfo $OfficialLink
    if (-not $linkInfo.exists -or -not $linkInfo.isDirectory -or -not $linkInfo.isReparsePoint -or ($linkInfo.linkType -cne 'Junction')) {
        $actualKind = if (-not $linkInfo.exists) { 'missing' } elseif (-not $linkInfo.isReparsePoint) { 'plain-directory' } elseif ($linkInfo.linkType) { $linkInfo.linkType } else { 'unknown-reparse-point' }
        throw "Deployment verification failed: official entry '$OfficialLink' is '$actualKind', expected Junction targeting '$expectedNorm'."
    }
    if (-not $linkInfo.targetFullPath -or -not (Test-ZhiyinSamePath $linkInfo.targetFullPath $expectedNorm)) {
        throw "Deployment verification failed: Junction '$OfficialLink' targets '$($linkInfo.targetFullPath)', expected '$expectedNorm'."
    }
    if (-not $linkInfo.targetExists -or -not $linkInfo.targetIsDirectory -or $linkInfo.targetIsReparsePoint) {
        throw "Deployment verification failed: Junction target '$expectedNorm' is not an accessible physical directory."
    }

    $entryPath = Join-Path $OfficialLink 'index.mjs'
    $patchPath = Join-Path $OfficialLink 'cordis.patch.yml'
    $installedPkgPath = Join-Path $OfficialLink 'package.json'
    if (-not (Test-Path -LiteralPath $entryPath -PathType Leaf)) {
        throw "Deployment verification failed: plugin entry missing at '$entryPath'."
    }
    if (-not (Test-Path -LiteralPath $patchPath -PathType Leaf)) {
        throw "Deployment verification failed: bundle patch missing at '$patchPath'."
    }
    if (-not (Test-Path -LiteralPath $installedPkgPath -PathType Leaf)) {
        throw "Deployment verification failed: plugin package.json missing at '$installedPkgPath'."
    }
    $installedMeta = Read-ZhiyinJsonUtf8 $installedPkgPath
    $installedName = if ($null -ne $installedMeta.PSObject.Properties['name'] -and $installedMeta.name) { ([string]$installedMeta.name).Trim() } else { '' }
    $installedVer = if ($null -ne $installedMeta.PSObject.Properties['version'] -and $installedMeta.version) { ([string]$installedMeta.version).Trim() } else { '' }
    if ($installedName -cne $PkgName) {
        throw "Deployment verification failed: installed package name '$installedName' does not match '$PkgName'."
    }
    if ($installedVer -cne $ExpectedVersion) {
        throw "Deployment verification failed: installed version '$installedVer' does not match expected '$ExpectedVersion'."
    }

    $profilePkgPath = Join-Path $ProfileDir 'package.json'
    if (-not (Test-Path -LiteralPath $profilePkgPath -PathType Leaf)) {
        throw "Deployment verification failed: profile package.json missing at '$profilePkgPath'."
    }
    $profilePkg = Read-ZhiyinJsonUtf8 $profilePkgPath
    $bundles = if ($null -ne $profilePkg.PSObject.Properties['dsh'] -and $profilePkg.dsh -and
        $null -ne $profilePkg.dsh.PSObject.Properties['profile'] -and $profilePkg.dsh.profile -and
        $null -ne $profilePkg.dsh.profile.PSObject.Properties['bundles'] -and $profilePkg.dsh.profile.bundles) {
        @($profilePkg.dsh.profile.bundles | ForEach-Object { [string]$_ })
    } else {
        @()
    }
    if (-not ($bundles -contains $PkgName)) {
        throw "Deployment verification failed: '$PkgName' is not registered in dsh.profile.bundles."
    }

    $depSpec = if ($null -ne $profilePkg.PSObject.Properties['dependencies'] -and $profilePkg.dependencies -and
        $null -ne $profilePkg.dependencies.PSObject.Properties[$PkgName]) {
        [string]$profilePkg.dependencies.$PkgName
    } else {
        ''
    }
    if (-not $depSpec) {
        throw "Deployment verification failed: '$PkgName' is missing from profile dependencies."
    }
    $depTarget = Resolve-ZhiyinDepSpecTarget -DepSpec $depSpec -ProfileDir $ProfileDir
    if (-not $depTarget -or -not (Test-ZhiyinSamePath $depTarget $expectedNorm)) {
        throw "Deployment verification failed: dependency '$PkgName': '$depSpec' resolves to '$depTarget', expected '$expectedNorm'."
    }

    if ($RequireLockfile) {
        Assert-ZhiyinLockfileTarget $ProfileDir $PkgName $expectedNorm
    }
}

function Assert-ZhiyinLockfileTarget {
    param(
        [Parameter(Mandatory)][string]$ProfileDir,
        [Parameter(Mandatory)][string]$PkgName,
        [Parameter(Mandatory)][string]$ExpectedTargetDir
    )
    $lockPath = Join-Path $ProfileDir 'pnpm-lock.yaml'
    if (-not (Test-ZhiyinLockfilePresent $lockPath)) {
        throw "Deployment verification failed: official CLI path requires lockfile at '$lockPath'."
    }
    $lockText = Read-ZhiyinTextUtf8 $lockPath
    $lockRec = Get-ZhiyinPnpmLockDependencyRecord -LockText $lockText -PkgName $PkgName
    if (-not $lockRec.ok) {
        throw "Deployment verification failed: cannot reliably verify '$PkgName' dependency record in '$lockPath' ($($lockRec.reason))."
    }
    foreach ($field in 'specifier', 'version') {
        $target = Resolve-ZhiyinDepSpecTarget -DepSpec $lockRec.$field -ProfileDir $ProfileDir
        if (-not $target -or -not (Test-ZhiyinSamePath $target $ExpectedTargetDir)) {
            throw "Deployment verification failed: lockfile '$PkgName' $field '$($lockRec.$field)' resolves to '$target', expected '$ExpectedTargetDir'."
        }
    }
}

function Get-ZhiyinOsArchitecture {
    try {
        $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
        if ($arch) { return $arch }
    } catch {}
    $raw = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    switch -Regex ([string]$raw) {
        '^AMD64$|^x86_64$|^X64$' { return 'X64' }
        '^ARM64$|^aarch64$'       { return 'Arm64' }
        '^x86$|^i[3-6]86$'        { return 'X86' }
        default { if ($raw) { return [string]$raw } else { return 'Unknown' } }
    }
}

function Stop-ZhiyinProcessTree {
    param(
        [Parameter(Mandatory)][int]$RootPid,
        [int]$WaitMs = 8000
    )
    if ($RootPid -le 0) { return $true }
    try {
        $tk = Get-Command 'taskkill.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($tk -and $tk.Source) {
            & $tk.Source /PID $RootPid /T /F 2>$null | Out-Null
        } else {
            $p = Get-Process -Id $RootPid -ErrorAction SilentlyContinue
            if ($p) {
                try { $p.Kill($true) } catch { try { $p.Kill() } catch {} }
            }
        }
    } catch {}

    $deadline = [DateTime]::UtcNow.AddMilliseconds($WaitMs)
    while ([DateTime]::UtcNow -lt $deadline) {
        $rootAlive = [bool](Get-Process -Id $RootPid -ErrorAction SilentlyContinue)
        $childrenAlive = $false
        try {
            $children = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId = $RootPid" -ErrorAction SilentlyContinue)
            if ($children.Count -gt 0) {
                $childrenAlive = $true
                foreach ($c in $children) {
                    try { Stop-Process -Id ([int]$c.ProcessId) -Force -ErrorAction SilentlyContinue } catch {}
                }
            }
        } catch {}
        if (-not $rootAlive -and -not $childrenAlive) { return $true }
        Start-Sleep -Milliseconds 150
    }
    $stillRoot = [bool](Get-Process -Id $RootPid -ErrorAction SilentlyContinue)
    $stillChildren = $false
    try {
        $stillChildren = (@(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId = $RootPid" -ErrorAction SilentlyContinue).Count -gt 0)
    } catch {}
    return (-not $stillRoot -and -not $stillChildren)
}

function Test-ZhiyinDshHome([string]$Path) {
    if (-not $Path) { return $false }
    try {
        if (-not [IO.Path]::IsPathRooted($Path)) { return $false }
        $full = [IO.Path]::GetFullPath($Path)
        return (Test-Path -LiteralPath (Join-Path $full 'profiles\desktop\package.json') -PathType Leaf)
    } catch {
        return $false
    }
}

function Get-ZhiyinDshAppFromRegistry {
    $results = New-Object System.Collections.Generic.List[string]
    $regRoots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
        'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
    )
    foreach ($root in $regRoots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        foreach ($sub in @(Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue)) {
            $props = Get-ItemProperty -LiteralPath $sub.PSPath -ErrorAction SilentlyContinue
            if (-not $props) { continue }
            $displayName = if ($null -ne $props.PSObject.Properties['DisplayName']) { [string]$props.DisplayName } else { '' }
            if ($displayName -notmatch 'DSH NEXT') { continue }
            $installLoc = if ($null -ne $props.PSObject.Properties['InstallLocation']) { [string]$props.InstallLocation } else { '' }
            if ($installLoc) {
                $exe = Join-Path $installLoc 'DSH NEXT.exe'
                if (Test-Path -LiteralPath $exe -PathType Leaf) { $results.Add([IO.Path]::GetFullPath($exe)) }
            }
            $uninstall = if ($null -ne $props.PSObject.Properties['UninstallString']) { [string]$props.UninstallString } else { '' }
            if ($uninstall -match '"([^"]*Uninstall DSH NEXT\.exe)"') {
                $dir = Split-Path -Parent $Matches[1]
                $exe = Join-Path $dir 'DSH NEXT.exe'
                if (Test-Path -LiteralPath $exe -PathType Leaf) { $results.Add([IO.Path]::GetFullPath($exe)) }
            }
        }
    }
    return @($results | Select-Object -Unique)
}

function Find-ZhiyinDshHomeCandidates {
    $candidates = @()
    $seen = [Collections.Generic.Dictionary[string,bool]]::new([StringComparer]::OrdinalIgnoreCase)

    $rawList = @()
    if ($env:DSH_HOME) { $rawList += [pscustomobject]@{ path = $env:DSH_HOME; source = 'env:DSH_HOME' } }

    if ($env:APPDATA) {
        foreach ($fname in @('desktop-next-location.json', 'desktop-next-last-home.json')) {
            $locFile = Join-Path $env:APPDATA "DSH NEXT\home\$fname"
            if (Test-Path -LiteralPath $locFile -PathType Leaf) {
                try {
                    $obj = Read-ZhiyinJsonUtf8 $locFile
                    if ($null -ne $obj.PSObject.Properties['home'] -and $obj.home) {
                        $rawList += [pscustomobject]@{ path = [string]$obj.home; source = "appdata:$fname" }
                    }
                } catch {}
            }
        }
    }

    if ($env:USERPROFILE) {
        $rawList += [pscustomobject]@{ path = (Join-Path $env:USERPROFILE '.dsh'); source = 'default:~/.dsh' }
    }
    if ($env:LOCALAPPDATA) {
        $rawList += [pscustomobject]@{ path = (Join-Path $env:LOCALAPPDATA 'DSH-Next\DSH-Data'); source = 'default:LOCALAPPDATA\DSH-Next\DSH-Data' }
        $rawList += [pscustomobject]@{ path = (Join-Path $env:LOCALAPPDATA 'DSH-Next'); source = 'default:LOCALAPPDATA\DSH-Next' }
    }

    foreach ($exe in (Get-ZhiyinDshAppFromRegistry)) {
        $appDir = Split-Path -Parent $exe
        $parentDir = Split-Path -Parent $appDir
        if ($parentDir) {
            $rawList += [pscustomobject]@{ path = (Join-Path $parentDir 'DSH-Data'); source = 'registry-sibling:DSH-Data' }
        }
    }

    foreach ($item in $rawList) {
        if (-not $item.path) { continue }
        if (-not (Test-ZhiyinDshHome $item.path)) { continue }
        $full = [IO.Path]::GetFullPath($item.path)
        $key = Normalize-ZhiyinPath $full
        if (-not $seen.ContainsKey($key)) {
            $seen[$key] = $true
            $candidates += [pscustomobject]@{ path = $full; source = $item.source }
        }
    }

    return $candidates
}

function Resolve-ZhiyinDshHome {
    param(
        [string]$DshHome,
        [switch]$AllowMissing,
        [switch]$AllowAmbiguous
    )
    if ($DshHome) {
        if (-not [IO.Path]::IsPathRooted($DshHome)) {
            throw "DshHome must be an absolute path: $DshHome"
        }
        $full = [IO.Path]::GetFullPath($DshHome)
        $valid = Test-ZhiyinDshHome $full
        if (-not $valid -and -not $AllowMissing) {
            throw "DSH NEXT Desktop profile not found at $(Join-Path $full 'profiles\desktop\package.json'). Launch DSH NEXT Desktop once to initialize it, or check -DshHome."
        }
        return [pscustomobject]@{
            path = $full
            source = 'param'
            ambiguous = $false
            candidates = @([pscustomobject]@{ path = $full; source = 'param' })
        }
    }

    $found = @(Find-ZhiyinDshHomeCandidates)
    if ($found.Count -eq 1) {
        return [pscustomobject]@{
            path = $found[0].path
            source = $found[0].source
            ambiguous = $false
            candidates = $found
        }
    }
    if ($found.Count -gt 1) {
        if ($AllowAmbiguous) {
            return [pscustomobject]@{
                path = $null
                source = 'ambiguous'
                ambiguous = $true
                candidates = $found
            }
        }
        $list = ($found | ForEach-Object { "  - $($_.path) ($($_.source))" }) -join "`n"
        throw "Multiple DSH NEXT data directories detected. Confirm with the user and re-run with -DshHome <path>:`n$list"
    }

    if ($AllowMissing) {
        return [pscustomobject]@{
            path = $null
            source = 'not-found'
            ambiguous = $false
            candidates = @()
        }
    }
    throw "Could not auto-detect DSH NEXT Desktop data directory (DSH_HOME). Launch DSH NEXT Desktop once, or pass -DshHome '<path>' (directory containing profiles\desktop\package.json)."
}

function Find-ZhiyinDshApp([AllowNull()][string]$DshHome) {
    $candidates = New-Object System.Collections.Generic.List[string]
    if ($env:ZHIYIN_DSH_APP_EXE -and (Test-Path -LiteralPath $env:ZHIYIN_DSH_APP_EXE -PathType Leaf)) {
        $candidates.Add([IO.Path]::GetFullPath($env:ZHIYIN_DSH_APP_EXE))
    }
    if ($DshHome) {
        $parent = Split-Path -Parent $DshHome
        if ($parent) {
            $sibling = Join-Path $parent 'DSH NEXT\DSH NEXT.exe'
            if (Test-Path -LiteralPath $sibling -PathType Leaf) { $candidates.Add([IO.Path]::GetFullPath($sibling)) }
        }
    }
    foreach ($regExe in (Get-ZhiyinDshAppFromRegistry)) {
        $candidates.Add($regExe)
    }
    foreach ($dir in @(
        (Join-Path $env:LOCALAPPDATA 'Programs\DSH NEXT'),
        (Join-Path $env:ProgramFiles 'DSH NEXT')
    )) {
        if ($dir) {
            $exe = Join-Path $dir 'DSH NEXT.exe'
            if (Test-Path -LiteralPath $exe -PathType Leaf) { $candidates.Add([IO.Path]::GetFullPath($exe)) }
        }
    }
    $exePath = $candidates | Select-Object -Unique | Select-Object -First 1
    if (-not $exePath) { return $null }
    $appDir = Split-Path -Parent $exePath
    $asar = Join-Path $appDir 'resources\app.asar'
    $pluginCli = Join-Path $asar 'lib\plugin-cli.js'
    $ver = $null
    try {
        $info = (Get-Item -LiteralPath $exePath).VersionInfo
        $ver = $info.ProductVersion
        # Electron may store x.y.z.0 in ProductVersion and the release channel in FileVersion.
        if ($info.FileVersion -match '^(\d+\.\d+\.\d+)-next$' -and $ver -eq ($Matches[1] + '.0')) {
            $ver = $info.FileVersion
        }
    } catch {}
    return [pscustomobject]@{
        exe = $exePath
        appDir = $appDir
        asar = $asar
        pluginCli = $pluginCli
        hasPluginCli = (Test-Path -LiteralPath $asar -PathType Leaf)
        version = $ver
    }
}

function Invoke-ZhiyinDshPluginCli {
    param(
        [Parameter(Mandatory)]$DshApp,
        [Parameter(Mandatory)][string]$DshHome,
        [Parameter(Mandatory)][string[]]$Arguments,
        [int]$TimeoutMs = 120000
    )
    if ($env:ZHIYIN_PLUGIN_CLI_TIMEOUT_MS) {
        $overrideMs = 0
        if ([int]::TryParse($env:ZHIYIN_PLUGIN_CLI_TIMEOUT_MS, [ref]$overrideMs) -and $overrideMs -gt 0) {
            $TimeoutMs = $overrideMs
        }
    }
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $DshApp.exe
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
    $psi.EnvironmentVariables['DSH_HOME'] = $DshHome
    $allArgs = @($DshApp.pluginCli, 'desktop') + $Arguments
    $escaped = $allArgs | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }
    $psi.Arguments = $escaped -join ' '

    $proc = [System.Diagnostics.Process]::Start($psi)
    $procId = $proc.Id
    try {
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit($TimeoutMs)) {
            $terminated = Stop-ZhiyinProcessTree -RootPid $procId -WaitMs 8000
            if ($terminated) {
                try { $null = $proc.WaitForExit(2000) } catch {}
            }
            $ex = [System.TimeoutException]::new(
                "DSH NEXT plugin-cli timed out after $($TimeoutMs / 1000)s (pid=$procId, processTerminated=$terminated)."
            )
            $ex.Data['CliTimedOut'] = $true
            $ex.Data['CliPid'] = $procId
            $ex.Data['ProcessTerminated'] = $terminated
            throw $ex
        }
        $stdout = $stdoutTask.GetAwaiter().GetResult()
        $stderr = $stderrTask.GetAwaiter().GetResult()
        return [pscustomobject]@{
            exitCode = $proc.ExitCode
            stdout = $stdout
            stderr = $stderr
        }
    } finally {
        $proc.Dispose()
    }
}

function Read-ZhiyinUserConfig([AllowNull()][string]$DshHome) {
    if (-not $DshHome) { return $null }
    $cfgPath = Join-Path $DshHome 'video-v2\config.json'
    if (-not (Test-Path -LiteralPath $cfgPath -PathType Leaf)) { return $null }
    try { return (Read-ZhiyinJsonUtf8 $cfgPath) } catch { return $null }
}

function Get-ZhiyinWingetBinDirs([string]$PackagePattern) {
    $out = New-Object System.Collections.Generic.List[string]
    if (-not $env:LOCALAPPDATA) { return @() }
    $pkgRoot = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
    if (-not (Test-Path -LiteralPath $pkgRoot -PathType Container)) { return @() }
    foreach ($pkg in @(Get-ChildItem -LiteralPath $pkgRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $PackagePattern })) {
        $out.Add($pkg.FullName)
        foreach ($sub in @(Get-ChildItem -LiteralPath $pkg.FullName -Directory -ErrorAction SilentlyContinue)) {
            $out.Add($sub.FullName)
            $binDir = Join-Path $sub.FullName 'bin'
            if (Test-Path -LiteralPath $binDir -PathType Container) { $out.Add($binDir) }
        }
    }
    return @($out)
}

function Get-ZhiyinPythonScriptsDirs {
    $out = New-Object System.Collections.Generic.List[string]
    $roots = @()
    if ($env:LOCALAPPDATA) { $roots += (Join-Path $env:LOCALAPPDATA 'Programs\Python') }
    if ($env:APPDATA) { $roots += (Join-Path $env:APPDATA 'Python') }
    foreach ($root in $roots) {
        if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
        foreach ($sub in @(Get-ChildItem -LiteralPath $root -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue | Sort-Object Name -Descending)) {
            $scriptsDir = Join-Path $sub.FullName 'Scripts'
            if (Test-Path -LiteralPath $scriptsDir -PathType Container) { $out.Add($scriptsDir) }
        }
    }
    return @($out)
}

function Find-ZhiyinTool {
    param(
        [Parameter(Mandatory)][string]$Name,
        [AllowNull()][string]$DshHome,
        [AllowNull()][string]$EnvVar,
        [AllowNull()][string]$ConfigKey,
        [string[]]$ExtraDirs = @()
    )
    if ($EnvVar) {
        $envVal = [Environment]::GetEnvironmentVariable($EnvVar)
        if ($envVal -and (Test-Path -LiteralPath $envVal -PathType Leaf)) { return [IO.Path]::GetFullPath($envVal) }
    }
    if ($DshHome -and $ConfigKey) {
        $cfg = Read-ZhiyinUserConfig $DshHome
        if ($cfg -and $null -ne $cfg.PSObject.Properties['bins'] -and $cfg.bins -and $null -ne $cfg.bins.PSObject.Properties[$ConfigKey]) {
            $val = [string]$cfg.bins.$ConfigKey
            if ($val -and (Test-Path -LiteralPath $val -PathType Leaf)) { return [IO.Path]::GetFullPath($val) }
        }
    }
    $cmd = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) { return $cmd.Source }

    $dirs = New-Object System.Collections.Generic.List[string]
    foreach ($d in $ExtraDirs) { if ($d) { $dirs.Add($d) } }
    if ($Name -ieq 'ffmpeg.exe' -or $Name -ieq 'ffprobe.exe') {
        foreach ($d in (Get-ZhiyinWingetBinDirs '^(?:Gyan|BtbN)\.FFmpeg')) { $dirs.Add($d) }
    } elseif ($Name -ieq 'yt-dlp.exe') {
        foreach ($d in (Get-ZhiyinWingetBinDirs '^yt-dlp\.yt-dlp')) { $dirs.Add($d) }
        foreach ($d in (Get-ZhiyinPythonScriptsDirs)) { $dirs.Add($d) }
    }
    if ($DshHome) {
        $rtDir = Join-Path $DshHome 'local-plugins\runtime'
        if (Test-Path -LiteralPath $rtDir -PathType Container) {
            $dirs.Add($rtDir)
            $filter = if ($Name -ieq 'pwsh.exe') { 'powershell*' } elseif ($Name -ieq 'ffmpeg.exe' -or $Name -ieq 'ffprobe.exe') { 'ffmpeg*' } elseif ($Name -ieq 'yt-dlp.exe') { 'yt-dlp*' } else { $null }
            if ($filter) {
                foreach ($sub in @(Get-ChildItem -LiteralPath $rtDir -Directory -Filter $filter -ErrorAction SilentlyContinue | Sort-Object Name -Descending)) {
                    $dirs.Add($sub.FullName)
                    $binSub = Join-Path $sub.FullName 'bin'
                    if (Test-Path -LiteralPath $binSub -PathType Container) { $dirs.Add($binSub) }
                }
            }
        }
    }
    foreach ($dir in $dirs) {
        $candidate = Join-Path $dir $Name
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { return [IO.Path]::GetFullPath($candidate) }
    }
    return $null
}
