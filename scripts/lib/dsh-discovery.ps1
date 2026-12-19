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
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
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

function Resolve-ZhiyinDepSpecTarget([string]$DepSpec, [string]$ProfileDir) {
    if (-not $DepSpec) { return $null }
    $spec = $DepSpec.Trim()
    if (-not $spec) { return $null }
    $rawPath = $null
    if ($spec -match '^(?i)link:(.+)$') {
        $rawPath = $Matches[1].Trim()
    } elseif ($spec -match '^(?i)file:///(.+)$') {
        $rawPath = $Matches[1].Trim() -replace '/', '\'
    } elseif ($spec -match '^(?i)file:(.+)$') {
        $rawPath = $Matches[1].Trim()
    } elseif ([IO.Path]::IsPathRooted($spec)) {
        $rawPath = $spec
    } else {
        return $null
    }
    if (-not $rawPath) { return $null }
    $normalizedRaw = $rawPath -replace '/', '\'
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
    if ($unquoted -match '["'']') { return $null }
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
    $lines = $LockText -split "\r?\n"

    $mode = 'top'
    $importersIndent = -1
    $importersChildIndent = -1
    $rootImporterIndent = -1
    $rootSectionIndent = -1
    $depsIndent = -1
    $depKeyIndent = -1
    $pkgIndent = -1
    $fieldIndent = -1
    $activeScope = $null

    $matchesFound = 0
    $matchedScope = $null
    $specifier = $null
    $version = $null
    $specSeen = $false
    $verSeen = $false
    $inlineScalarMode = $false

    $kvPattern = '^(''(?:[^'']|'''')*''|"(?:[^"\\]|\\.)*"|[^:#]+?)\s*:(?:\s+(.*)|\s*)$'

    foreach ($line in $lines) {
        if ($line -match '^\s*(?:#.*)?$') { continue }
        if ($line -match '^\t' -or $line -match '^ +\t') {
            return (& $fail 'tab-indentation-unsupported')
        }
        $trimmedStart = $line.TrimStart(' ')
        $indent = $line.Length - $trimmedStart.Length

        # Unwind nested scopes when indentation drops back.
        if ($mode -eq 'pkg' -and $indent -le $pkgIndent) {
            $mode = 'deps'
            $pkgIndent = -1
            $fieldIndent = -1
        }
        if ($mode -eq 'deps' -and $indent -le $depsIndent) {
            if ($activeScope -eq 'importers') {
                $mode = 'root-importer'
            } else {
                $mode = 'top'
                $activeScope = $null
            }
            $depsIndent = -1
            $depKeyIndent = -1
        }
        if ($mode -eq 'root-importer' -and $indent -le $rootImporterIndent) {
            $mode = 'importers'
            $rootImporterIndent = -1
            $rootSectionIndent = -1
        }
        if ($mode -eq 'importers' -and $indent -le $importersIndent) {
            $mode = 'top'
            $importersIndent = -1
            $importersChildIndent = -1
            $activeScope = $null
        }
        if ($mode -eq 'skip-importer' -and $indent -le $importersChildIndent) {
            $mode = 'importers'
        }
        if ($mode -eq 'skip-root-section' -and $indent -le $rootSectionIndent) {
            $mode = 'root-importer'
        }
        if ($mode -eq 'skip-top-section' -and $indent -eq 0) {
            $mode = 'top'
        }

        if ($mode -eq 'skip-importer' -or $mode -eq 'skip-root-section' -or $mode -eq 'skip-top-section') {
            continue
        }

        if ($trimmedStart -notmatch $kvPattern) {
            if ($mode -eq 'pkg' -or $mode -eq 'deps') {
                return (& $fail "unparseable-line-in-$mode")
            }
            continue
        }
        $rawKey = $Matches[1].Trim()
        $rawVal = if ($null -ne $Matches[2]) { $Matches[2].Trim() } else { '' }
        $key = ConvertFrom-ZhiyinYamlScalar $rawKey
        if ($null -eq $key) {
            if ($mode -eq 'pkg' -or $mode -eq 'deps') {
                return (& $fail "unparseable-key-in-$mode")
            }
            continue
        }
        $valNoComment = if ($rawVal -and $rawVal -notmatch '^#') { $rawVal } else { '' }

        switch ($mode) {
            'top' {
                if ($indent -ne 0) { continue }
                if ($key -ceq 'importers') {
                    if ($valNoComment) { return (& $fail 'unparseable-inline-importers-section') }
                    $mode = 'importers'
                    $importersIndent = $indent
                    $importersChildIndent = -1
                    $activeScope = 'importers'
                } elseif ($key -ceq 'dependencies') {
                    if ($valNoComment) { return (& $fail 'unparseable-inline-dependencies-section') }
                    $mode = 'deps'
                    $depsIndent = $indent
                    $depKeyIndent = -1
                    $activeScope = 'root-dependencies'
                } else {
                    $mode = 'skip-top-section'
                }
            }
            'importers' {
                if ($importersChildIndent -eq -1) { $importersChildIndent = $indent }
                if ($indent -ne $importersChildIndent) {
                    return (& $fail 'misaligned-importer-entry')
                }
                if ($key -ceq '.') {
                    if ($valNoComment -eq '{}' -or $valNoComment -match '^\{\}\s+#') {
                        $mode = 'skip-importer'
                    } elseif ($valNoComment) {
                        return (& $fail 'unparseable-inline-root-importer')
                    } else {
                        $mode = 'root-importer'
                        $rootImporterIndent = $indent
                        $rootSectionIndent = -1
                    }
                } else {
                    $mode = 'skip-importer'
                }
            }
            'root-importer' {
                if ($rootSectionIndent -eq -1) { $rootSectionIndent = $indent }
                if ($indent -ne $rootSectionIndent) {
                    return (& $fail 'misaligned-root-importer-section')
                }
                if ($key -ceq 'dependencies') {
                    if ($valNoComment -eq '{}' -or $valNoComment -match '^\{\}\s+#') {
                        $mode = 'skip-root-section'
                    } elseif ($valNoComment) {
                        return (& $fail 'unparseable-inline-dependencies-section')
                    } else {
                        $mode = 'deps'
                        $depsIndent = $indent
                        $depKeyIndent = -1
                    }
                } else {
                    $mode = 'skip-root-section'
                }
            }
            'deps' {
                if ($depKeyIndent -eq -1) { $depKeyIndent = $indent }
                if ($indent -ne $depKeyIndent) {
                    if ($indent -lt $depKeyIndent) {
                        return (& $fail 'misaligned-dependency-entry')
                    }
                    # Nested field belonging to a non-target sibling dependency.
                    continue
                }
                if ($key -ceq $PkgName) {
                    $matchesFound++
                    if ($matchesFound -gt 1) {
                        return (& $fail 'duplicate-dependency-entry')
                    }
                    $matchedScope = $activeScope
                    if ($valNoComment) {
                        if ($activeScope -eq 'importers') {
                            return (& $fail 'unparseable-inline-dependency-entry')
                        }
                        $scalarVal = ConvertFrom-ZhiyinYamlScalar $valNoComment
                        if ($null -eq $scalarVal) {
                            return (& $fail 'unparseable-inline-dependency-entry')
                        }
                        $specifier = $scalarVal
                        $version = $scalarVal
                        $specSeen = $true
                        $verSeen = $true
                        $inlineScalarMode = $true
                    } else {
                        $mode = 'pkg'
                        $pkgIndent = $indent
                        $fieldIndent = -1
                    }
                }
            }
            'pkg' {
                if ($fieldIndent -eq -1) { $fieldIndent = $indent }
                if ($indent -ne $fieldIndent) {
                    return (& $fail 'unsupported-nested-or-misaligned-dependency-field')
                }
                if ($key -ceq 'specifier') {
                    if ($specSeen) { return (& $fail 'duplicate-specifier-field') }
                    $scalarVal = ConvertFrom-ZhiyinYamlScalar $valNoComment
                    if ($null -eq $scalarVal) { return (& $fail 'unparseable-specifier-value') }
                    $specifier = $scalarVal
                    $specSeen = $true
                } elseif ($key -ceq 'version') {
                    if ($verSeen) { return (& $fail 'duplicate-version-field') }
                    $scalarVal = ConvertFrom-ZhiyinYamlScalar $valNoComment
                    if ($null -eq $scalarVal) { return (& $fail 'unparseable-version-value') }
                    $version = $scalarVal
                    $verSeen = $true
                }
            }
        }
    }

    if ($matchesFound -eq 0) {
        return (& $fail 'dependency-entry-not-found')
    }
    if (-not $inlineScalarMode -and (-not $specSeen -or -not $verSeen -or -not $specifier -or -not $version)) {
        return (& $fail 'missing-specifier-or-version')
    }
    return [pscustomobject]@{
        ok = $true
        reason = $null
        scope = $matchedScope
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
    if (-not $linkInfo.targetFullPath -or ($linkInfo.targetFullPath.ToLowerInvariant() -ne $expectedNorm.ToLowerInvariant())) {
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
    if (-not $depTarget -or ($depTarget.ToLowerInvariant() -ne $expectedNorm.ToLowerInvariant())) {
        throw "Deployment verification failed: dependency '$PkgName': '$depSpec' resolves to '$depTarget', expected '$expectedNorm'."
    }

    if ($RequireLockfile) {
        $lockPath = Join-Path $ProfileDir 'pnpm-lock.yaml'
        if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
            throw "Deployment verification failed: official CLI path requires lockfile at '$lockPath'."
        }
        $lockText = Read-ZhiyinTextUtf8 $lockPath
        $lockRec = Get-ZhiyinPnpmLockDependencyRecord -LockText $lockText -PkgName $PkgName
        if (-not $lockRec.ok) {
            throw "Deployment verification failed: cannot reliably verify '$PkgName' dependency record in '$lockPath' ($($lockRec.reason))."
        }
        $specTarget = Resolve-ZhiyinDepSpecTarget -DepSpec $lockRec.specifier -ProfileDir $ProfileDir
        if (-not $specTarget -or ($specTarget.ToLowerInvariant() -ne $expectedNorm.ToLowerInvariant())) {
            throw "Deployment verification failed: lockfile '$PkgName' specifier '$($lockRec.specifier)' resolves to '$specTarget', expected '$expectedNorm'."
        }
        $verTarget = Resolve-ZhiyinDepSpecTarget -DepSpec $lockRec.version -ProfileDir $ProfileDir
        if (-not $verTarget -or ($verTarget.ToLowerInvariant() -ne $expectedNorm.ToLowerInvariant())) {
            throw "Deployment verification failed: lockfile '$PkgName' version '$($lockRec.version)' resolves to '$verTarget', expected '$expectedNorm'."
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
    $seen = @{}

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
        $key = $full.ToLowerInvariant()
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
    try { $ver = (Get-Item -LiteralPath $exePath).VersionInfo.ProductVersion } catch {}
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
