#Requires -Version 7.0
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:store = Import-Module (Join-Path $PSScriptRoot 'bailian-store.psm1') -PassThru
Import-Module (Join-Path $PSScriptRoot 'site-cookies.psm1')
$script:sites = 'bilibili','youtube','douyin'
$script:mediaLimit = 1GB
$script:mediaExtensions = '.mp4','.m4v','.mov','.mkv','.webm','.avi','.mp3','.m4a','.wav','.flac','.ogg','.opus','.aac'
$script:utf8 = [Text.UTF8Encoding]::new($false, $true)

function Get-VideoSettingsPaths([string] $DataRoot) {
    if ($DataRoot -notmatch '^[a-z]:\\[^:*?"<>|\x00-\x1f]+$' -or
        [IO.Path]::GetFullPath($DataRoot) -cne $DataRoot -or
        [IO.DriveInfo]::new($DataRoot.Substring(0, 3)).DriveType -ne 'Fixed') {
        throw 'Invalid local settings location.'
    }
    return @{
        Root = $DataRoot
        Bailian = Join-Path $DataRoot 'bailian'
        Cookies = Join-Path $DataRoot 'site-cookies'
        CookieLeases = Join-Path $DataRoot 'cookie-leases'
        Media = Join-Path $DataRoot 'media'
        Sessions = Join-Path $DataRoot 'sessions.json'
        Release = Join-Path ([IO.Path]::GetDirectoryName($DataRoot)) 'released-scopes.json'
    }
}

function Confirm-VideoDirectory([string] $Path, [switch] $Create) {
    return & $script:store { param($directory, $make) Confirm-StoreDirectory $directory -Create:$make } $Path ([bool]$Create)
}

function Write-VideoPrivateJson([string] $Path, $Data, [switch] $Replace, [int] $Depth = 6) {
    $json = ConvertTo-Json -InputObject $Data -Depth $Depth -Compress
    $bytes = $script:utf8.GetBytes($json)
    $temporary = Join-Path ([IO.Path]::GetDirectoryName($Path)) ([Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $file = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
        try { $file.Write($bytes, 0, $bytes.Length); $file.Flush($true) } finally { $file.Dispose() }
        [IO.File]::Move($temporary, $Path, [bool]$Replace)
    } finally { [IO.File]::Delete($temporary) }
}

function Read-VideoReleasePolicy($Paths) {
    if (!(Confirm-VideoDirectory $Paths.Root)) { return }
    $file = [IO.FileInfo]::new($Paths.Release)
    if (!$file.Exists) { return }
    if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -lt 1 -or $file.Length -gt 65536) {
        throw 'Invalid local release policy.'
    }
    $policy = ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($file.FullName, $script:utf8)) -AsHashtable -Depth 20
    if ($policy -isnot [System.Collections.IDictionary]) { throw 'Invalid local release policy.' }
    return $policy
}

function Get-VideoDailyBudget([string] $DataRoot) {
    $policy = Read-VideoReleasePolicy (Get-VideoSettingsPaths $DataRoot)
    $daily = if ($null -ne $policy) { $policy['cloudDaily'] }
    if ($daily -isnot [System.Collections.IDictionary]) {
        return @{ adjustable = $true; enabled = $false; yuan = [decimal]5.00 }
    }
    $amount = $daily['estimateCeilingNanoCny']
    if ($daily['enabled'] -isnot [bool] -or ($amount -isnot [int] -and $amount -isnot [long]) -or
        $amount -lt 50000000 -or $amount -gt 9007199254740991) { throw 'Invalid local budget policy.' }
    return @{ adjustable = $true; enabled = $daily['enabled']; yuan = [decimal]$amount / 1000000000 }
}

function Set-VideoDailyBudget([string] $DataRoot, [string] $Amount, [switch] $Disable) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    $lock = [IO.File]::Open((Join-Path $paths.Root 'release-policy.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    try {
        $policy = Read-VideoReleasePolicy $paths
        if ($null -eq $policy) { $policy = [ordered]@{} }
        if ($policy['cloudDaily'] -isnot [System.Collections.IDictionary]) {
            $policy['cloudDaily'] = [ordered]@{ enabled = $false; estimateCeilingNanoCny = [long]5000000000 }
        }
        if ($Disable) {
            $policy['cloudDaily']['enabled'] = $false
        } else {
            if ($Amount -cnotmatch '^\d{1,7}(?:\.\d{1,2})?$') { throw 'Enter a valid amount in yuan.' }
            $value = [decimal]::Parse($Amount, [Globalization.CultureInfo]::InvariantCulture) * 1000000000
            if ($value -lt 50000000 -or $value -gt 9007199254740991) { throw 'Invalid daily budget amount.' }
            $policy['cloudDaily']['estimateCeilingNanoCny'] = [long]$value
            $policy['cloudDaily']['enabled'] = $true
        }
        Write-VideoPrivateJson $paths.Release $policy -Replace -Depth 20
    } finally { $lock.Dispose() }
}

function Get-VideoSettingsStatus([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $available = $true
    try { $null = Confirm-VideoDirectory $paths.Root } catch { $available = $false }
    $sites = [ordered]@{}
    foreach ($site in $script:sites) {
        $sites[$site] = if ($available) { Get-VideoSiteCookieStatus $site $paths.Cookies } else { 'unavailable' }
    }
    return [ordered]@{
        bailian = if ($available) { Get-BailianCredentialStatus $paths.Bailian } else { 'unavailable' }
        sites = $sites
    }
}

function Set-VideoSettingsBailian([string] $DataRoot, [Security.SecureString] $Credential) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    Set-BailianCredential $paths.Bailian $Credential
}

function Remove-VideoSettingsBailian([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    if (Confirm-VideoDirectory $paths.Root) { Remove-BailianCredential $paths.Bailian }
}

function Set-VideoSettingsCookie([string] $DataRoot, [ValidateSet('bilibili','youtube','douyin')][string] $Site, [string] $SelectedFile) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    Set-VideoSiteCookie $Site $paths.Cookies $SelectedFile
}

function Remove-VideoSettingsCookie([string] $DataRoot, [ValidateSet('bilibili','youtube','douyin')][string] $Site) {
    $paths = Get-VideoSettingsPaths $DataRoot
    if (Confirm-VideoDirectory $paths.Root) { Remove-VideoSiteCookie $Site $paths.Cookies }
}

function New-VideoCookieLease([string] $DataRoot, [ValidateSet('bilibili','youtube','douyin')][string] $Site, [string] $LeaseId) {
    if ($LeaseId -cnotmatch '^[1-9][0-9]{0,9}-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'Invalid cookie lease.' }
    $paths = Get-VideoSettingsPaths $DataRoot
    if (!(Confirm-VideoDirectory $paths.Root) -or (Get-VideoSiteCookieStatus $Site $paths.Cookies) -cne 'configured-unverified') {
        throw 'The site cookie is unavailable.'
    }
    $null = Confirm-VideoDirectory $paths.CookieLeases -Create
    foreach ($old in [IO.Directory]::EnumerateFiles($paths.CookieLeases, '*.cookies.txt')) {
        if ([IO.Path]::GetFileName($old) -cmatch '^([1-9][0-9]{0,9})-[0-9a-f-]{36}\.cookies\.txt$' -and
            !(Get-Process -Id ([long]$Matches[1]) -ErrorAction SilentlyContinue)) {
            try { [IO.File]::Delete($old) } catch [IO.IOException] {}
        }
    }
    $source = Join-Path $paths.Cookies ($Site + '.cookies.txt')
    $lease = Join-Path $paths.CookieLeases ($LeaseId + '.cookies.txt')
    $cookieModule = Get-Module -Name site-cookies
    & $cookieModule { param($record) Assert-PrivateCookieRecord $record } $source
    $inputFile = [IO.File]::Open($source, 'Open', 'Read', 'Read')
    try {
        if ($inputFile.Length -lt 1 -or $inputFile.Length -gt 262144) { throw 'Invalid site cookie size.' }
        $leaseFile = [IO.File]::Open($lease, 'CreateNew', 'Write', 'None')
        try {
            try { $inputFile.CopyTo($leaseFile); $leaseFile.Flush($true) } finally { $leaseFile.Dispose() }
            & $cookieModule { param($siteName, $record)
                Assert-PrivateCookieRecord $record
                $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
                $rows = @(Read-SiteCookieRecords $siteName $record)
                if (!@($rows | Where-Object { $_.expires -eq 0 -or $_.expires -gt $now }).Count) {
                    throw 'Site cookie is expired.'
                }
            } $Site $lease
        } catch {
            [IO.File]::Delete($lease)
            throw
        }
    } finally { $inputFile.Dispose() }
}

function Publish-VideoSettingsSessions([string] $DataRoot, $Catalog) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    Write-VideoPrivateJson $paths.Sessions $Catalog -Replace
}

function Get-VideoSettingsSessions([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    if (!(Confirm-VideoDirectory $paths.Root)) { return }
    $file = [IO.FileInfo]::new($paths.Sessions)
    if (!$file.Exists) { return }
    if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -gt 2097152) {
        throw 'The workspace session list is unavailable.'
    }
    $catalog = [IO.File]::ReadAllText($file.FullName, $script:utf8) | ConvertFrom-Json -AsHashtable -Depth 6
    if ($catalog.version -ne 1) { throw 'The workspace session list is unavailable.' }
    $catalog.sessions
}

function Confirm-VideoMediaSignature([string] $Extension, [byte[]] $Header) {
    $head = [BitConverter]::ToString($Header).Replace('-', '')
    $valid = switch ($Extension) {
        { $_ -in '.mp4','.m4v','.mov','.m4a' } { $head -match '^.{8}(66747970|6D6F6F76|6D646174|77696465|66726565)' }
        { $_ -in '.mkv','.webm' } { $head.StartsWith('1A45DFA3') }
        '.avi' { $head -match '^52494646.{8}41564920' }
        '.wav' { $head -match '^(52494646|52463634).{8}57415645' }
        '.flac' { $head.StartsWith('664C6143') }
        { $_ -in '.ogg','.opus' } { $head.StartsWith('4F676753') }
        { $_ -in '.mp3','.aac' } { $head -match '^(494433|FF[E-F][0-9A-F])' }
    }
    if (!$valid) { throw 'The selected file does not match its media type.' }
}

function New-VideoLocalGrant([string] $DataRoot, $ExpectedOwner, [string] $SelectedFile, [switch] $AllowCloudASR) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $owners = @(Get-VideoSettingsSessions $DataRoot | Where-Object { $_.sessionId -ceq $ExpectedOwner['sessionId'] })
    if ($owners.Count -ne 1) { throw 'Open a video-enabled chat and refresh the session list.' }
    $owner = $owners[0]
    foreach ($field in 'kind','workspaceId','sessionId','canonicalPath','role','approvalId') {
        if ($owner[$field] -cne $ExpectedOwner[$field]) { throw 'The chat authorization changed. Refresh the session list.' }
    }
    if ($SelectedFile -notmatch '^[a-z]:\\[^:*?"<>|\x00-\x1f]+$' -or
        [IO.DriveInfo]::new($SelectedFile.Substring(0, 3)).DriveType -ne 'Fixed') { throw 'Choose a local media file.' }
    $source = [IO.FileInfo]::new($SelectedFile)
    $extension = $source.Extension.ToLowerInvariant()
    if (!$source.Exists -or $extension -cnotin $script:mediaExtensions -or
        ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Choose a supported media file in a normal local folder.' }
    for ($parent = $source.Directory; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Choose a media file in a normal local folder.' }
    }
    $null = Confirm-VideoDirectory $paths.Media -Create
    $grantId = [Guid]::NewGuid().ToString()
    $snapshot = Join-Path $paths.Media ($grantId + $extension)
    $receipt = Join-Path $paths.Media ($grantId + '.json')
    $inputFile = [IO.File]::Open($source.FullName, 'Open', 'Read', 'Read')
    try {
        $size = $inputFile.Length
        if ($size -lt 12 -or $size -gt $script:mediaLimit -or
            [IO.DriveInfo]::new($paths.Root.Substring(0,3)).AvailableFreeSpace -lt ($size + 64MB)) {
            throw 'Media size or available disk space is outside the supported range.'
        }
        $header = [byte[]]::new(12)
        if ($inputFile.Read($header, 0, $header.Length) -ne $header.Length) { throw 'The media header is incomplete.' }
        Confirm-VideoMediaSignature $extension $header
        $inputFile.Position = 0
        $outputFile = [IO.File]::Open($snapshot, 'CreateNew', 'Write', 'None')
        try {
            try { $inputFile.CopyTo($outputFile); $outputFile.Flush($true) } finally { $outputFile.Dispose() }
            $sha256 = (Get-FileHash -LiteralPath $snapshot -Algorithm SHA256).Hash.ToLowerInvariant()
            $metadata = [ordered]@{
                version = 1; grantId = $grantId; owner = $owner; extension = $extension; bytes = $size
                sha256 = $sha256; expiresAt = [DateTimeOffset]::UtcNow.AddDays(1).ToUnixTimeMilliseconds()
                allowCloudASR = [bool]$AllowCloudASR
            }
            Write-VideoPrivateJson $receipt $metadata
        } catch {
            [IO.File]::Delete($snapshot)
            throw
        }
    } finally { $inputFile.Dispose() }
    return 'dsh-video-local:' + $grantId
}

function Resolve-VideoBeijingWorkspaceLabel([string] $Raw) {
    $value = if ($null -ne $Raw) { $Raw.Trim() } else { '' }
    if (!$value) { throw 'Invalid Beijing workspace label.' }
    if ($value -match '^https?://') {
        try {
            $uri = [Uri]::new($value)
            $value = $uri.Host
        } catch {
            throw 'Invalid Beijing workspace label.'
        }
    } else {
        $slash = $value.IndexOf('/')
        if ($slash -ge 0) { $value = $value.Substring(0, $slash) }
    }
    $value = $value.Trim().ToLowerInvariant()
    if ($value -match '^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.cn-beijing\.maas\.aliyuncs\.com$') {
        $value = $Matches[1]
    }
    if ($value -match '^sk-' -or $value -cnotmatch '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$') {
        throw 'Invalid Beijing workspace label.'
    }
    return $value
}

function Get-VideoBeijingWorkspace([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    if (!(Confirm-VideoDirectory $paths.Root)) { return '' }
    $file = [IO.FileInfo]::new((Join-Path $paths.Root 'beijing-workspace.json'))
    if (!$file.Exists -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -lt 2 -or $file.Length -gt 4096) { return '' }
    try {
        $obj = [IO.File]::ReadAllText($file.FullName, $script:utf8) | ConvertFrom-Json -AsHashtable -Depth 4
        $ws = [string]$obj['workspace']
        if ($ws -cmatch '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$') { return $ws }
    } catch {}
    return ''
}

function Set-VideoBeijingWorkspace([string] $DataRoot,[string] $Label) {
    $normalized = Resolve-VideoBeijingWorkspaceLabel $Label
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    Write-VideoPrivateJson (Join-Path $paths.Root 'beijing-workspace.json') @{workspace=$normalized} -Replace
}

function Get-VideoPanelLanguage([string] $DataRoot) {
    try {
        $paths = Get-VideoSettingsPaths $DataRoot
        if (!(Confirm-VideoDirectory $paths.Root)) { return 'zh-CN' }
        $file = [IO.FileInfo]::new((Join-Path $paths.Root 'ui-prefs.json'))
        if (!$file.Exists -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $file.Length -lt 2 -or $file.Length -gt 2048) { return 'zh-CN' }
        $prefs = [IO.File]::ReadAllText($file.FullName, $script:utf8) | ConvertFrom-Json -AsHashtable -Depth 4
        if ($prefs['language'] -ceq 'en') { return 'en' }
    } catch {}
    return 'zh-CN'
}

function Set-VideoPanelLanguage([string] $DataRoot, [ValidateSet('zh-CN','en')][string] $Language) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    Write-VideoPrivateJson (Join-Path $paths.Root 'ui-prefs.json') @{ language = $Language } -Replace
}

$script:reportTemplateWarnBytes = 16384
$script:reportTemplateLimit = 65536
$script:defaultReportTemplatePath = Join-Path (Split-Path $PSScriptRoot -Parent) 'host\default-report-template.md'

function Confirm-VideoTemplateText([byte[]] $Bytes) {
    if ($null -eq $Bytes -or $Bytes.Length -lt 1) {
        throw 'TEMPLATE_EMPTY:Report template is empty.'
    }
    if ($Bytes.Length -gt $script:reportTemplateLimit) {
        throw "TEMPLATE_TOO_LARGE:Report template exceeds 64 KiB ($($script:reportTemplateLimit) bytes) limit."
    }
    try {
        $text = $script:utf8.GetString($Bytes)
    } catch {
        throw 'TEMPLATE_INVALID_UTF8:Report template is not valid UTF-8 text.'
    }
    if ($text -cmatch '[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]') {
        throw 'TEMPLATE_CONTROL_CHARS:Report template contains invalid control characters.'
    }
    $trimmed = $text.TrimStart([char]0xFEFF).Trim()
    if (!$trimmed) { throw 'TEMPLATE_EMPTY:Report template is empty.' }
    return $trimmed
}

function Get-VideoReportTemplateState([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $cfgPath = Join-Path $paths.Root 'report-template.json'
    $dirPath = Join-Path $paths.Root 'report-templates'
    $customPath = Join-Path $dirPath 'custom.md'
    $mode = 'default'
    $fallbackReason = ''
    $customExists = $false
    $customBytes = [long]0
    $largeTemplate = $false
    if (Confirm-VideoDirectory $paths.Root) {
        $cfgFile = [IO.FileInfo]::new($cfgPath)
        if ($cfgFile.Exists -and !($cfgFile.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $cfgFile.Length -le 4096) {
            try {
                $cfg = [IO.File]::ReadAllText($cfgFile.FullName, $script:utf8) | ConvertFrom-Json -AsHashtable -Depth 4
                if ($cfg['mode'] -ceq 'custom') { $mode = 'custom' }
            } catch {
                $fallbackReason = 'unreadable'
            }
        }
        $customFile = [IO.FileInfo]::new($customPath)
        if ($customFile.Exists) {
            $customExists = $true
            $customBytes = [long]$customFile.Length
            if ($customFile.Attributes -band [IO.FileAttributes]::ReparsePoint) {
                $fallbackReason = 'symlink'
            } elseif ($customBytes -lt 1) {
                $fallbackReason = 'empty'
            } elseif ($customBytes -gt $script:reportTemplateLimit) {
                $fallbackReason = 'too-large'
            } else {
                try {
                    $null = Confirm-VideoTemplateText ([IO.File]::ReadAllBytes($customFile.FullName))
                    $largeTemplate = ($customBytes -gt $script:reportTemplateWarnBytes)
                } catch {
                    $msg = $_.Exception.Message
                    if ($msg -like 'TEMPLATE_EMPTY:*') { $fallbackReason = 'empty' }
                    elseif ($msg -like 'TEMPLATE_TOO_LARGE:*') { $fallbackReason = 'too-large' }
                    elseif ($msg -like 'TEMPLATE_CONTROL_CHARS:*') { $fallbackReason = 'control-chars' }
                    else { $fallbackReason = 'invalid-utf8' }
                }
            }
        } elseif ($mode -ceq 'custom') {
            $fallbackReason = 'missing'
        }
    }
    $active = if ($mode -ceq 'custom' -and !$fallbackReason -and $customExists) { 'custom' } else { 'default' }
    return [ordered]@{
        mode = $mode
        active = $active
        customExists = $customExists
        customPath = $customPath
        bytes = $customBytes
        largeTemplate = $largeTemplate
        fallbackReason = $fallbackReason
    }
}

function Import-VideoReportTemplate([string] $DataRoot, [string] $SelectedFile) {
    $paths = Get-VideoSettingsPaths $DataRoot
    if ($SelectedFile -notmatch '^[a-z]:\\[^:*?"<>|\x00-\x1f]+$' -or
        [IO.DriveInfo]::new($SelectedFile.Substring(0, 3)).DriveType -ne 'Fixed') {
        throw 'Choose a local Markdown report template file.'
    }
    $source = [IO.FileInfo]::new($SelectedFile)
    $ext = $source.Extension.ToLowerInvariant()
    if (!$source.Exists -or $ext -cnotin '.md','.txt' -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Choose a regular .md or .txt template file.'
    }
    for ($parent = $source.Directory; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Template parent directory cannot be a symlink.' }
    }
    $bytes = [IO.File]::ReadAllBytes($source.FullName)
    $null = Confirm-VideoTemplateText $bytes
    $null = Confirm-VideoDirectory $paths.Root -Create
    $dirPath = Join-Path $paths.Root 'report-templates'
    $null = Confirm-VideoDirectory $dirPath -Create
    $customPath = Join-Path $dirPath 'custom.md'
    $tmp = Join-Path $dirPath ([Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $f = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
        try { $f.Write($bytes, 0, $bytes.Length); $f.Flush($true) } finally { $f.Dispose() }
        [IO.File]::Move($tmp, $customPath, $true)
    } finally { [IO.File]::Delete($tmp) }
    Write-VideoPrivateJson (Join-Path $paths.Root 'report-template.json') @{ version = 1; mode = 'custom' } -Replace
    return $customPath
}

function Initialize-VideoReportTemplate([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    $dirPath = Join-Path $paths.Root 'report-templates'
    $null = Confirm-VideoDirectory $dirPath -Create
    $customPath = Join-Path $dirPath 'custom.md'
    if (!(Test-Path -LiteralPath $customPath -PathType Leaf)) {
        if (!(Test-Path -LiteralPath $script:defaultReportTemplatePath -PathType Leaf)) {
            throw 'Built-in default report template is missing.'
        }
        $bytes = [IO.File]::ReadAllBytes($script:defaultReportTemplatePath)
        $tmp = Join-Path $dirPath ([Guid]::NewGuid().ToString('N') + '.tmp')
        try {
            $f = [IO.File]::Open($tmp, 'CreateNew', 'Write', 'None')
            try { $f.Write($bytes, 0, $bytes.Length); $f.Flush($true) } finally { $f.Dispose() }
            [IO.File]::Move($tmp, $customPath, $true)
        } finally { [IO.File]::Delete($tmp) }
    }
    Write-VideoPrivateJson (Join-Path $paths.Root 'report-template.json') @{ version = 1; mode = 'custom' } -Replace
    return $customPath
}

function Reset-VideoReportTemplate([string] $DataRoot) {
    $paths = Get-VideoSettingsPaths $DataRoot
    $null = Confirm-VideoDirectory $paths.Root -Create
    Write-VideoPrivateJson (Join-Path $paths.Root 'report-template.json') @{ version = 1; mode = 'default' } -Replace
}

Export-ModuleMember -Function Get-VideoBeijingWorkspace, Set-VideoBeijingWorkspace, Get-VideoPanelLanguage, Set-VideoPanelLanguage,
    Get-VideoReportTemplateState, Import-VideoReportTemplate, Initialize-VideoReportTemplate, Reset-VideoReportTemplate,
    Get-VideoSettingsStatus, Set-VideoSettingsBailian, Remove-VideoSettingsBailian,
    Get-VideoDailyBudget, Set-VideoDailyBudget,
    Set-VideoSettingsCookie, Remove-VideoSettingsCookie, New-VideoCookieLease, Publish-VideoSettingsSessions,
    Get-VideoSettingsSessions, New-VideoLocalGrant
