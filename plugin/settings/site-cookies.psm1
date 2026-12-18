#Requires -Version 7.0
Set-StrictMode -Version Latest
$script:domains = @{ bilibili = 'bilibili.com'; youtube = 'youtube.com'; douyin = 'douyin.com' }
$script:store = Import-Module (Join-Path $PSScriptRoot 'bailian-store.psm1') -PassThru

function Confirm-SiteRoot([string] $Root, [switch] $Create) {
    return & $script:store { param($path, $make) Confirm-StoreDirectory $path -Create:$make } $Root ([bool]$Create)
}

function Read-SiteCookieRecords([string] $Site, [string] $Path) {
    $scope = $script:domains[$Site]
    if (!$scope) { throw 'Unknown video site.' }
    if ($Path -notmatch '^[a-z]:\\[^:*?"<>|]+$' -or [IO.DriveInfo]::new($Path.Substring(0, 3)).DriveType -ne 'Fixed') {
        throw 'Choose a local cookie file.'
    }
    $inputFile = [IO.FileInfo]::new($Path)
    if (!$inputFile.Exists -or ($inputFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid selected cookie file.' }
    for ($parent = $inputFile.Directory; $null -ne $parent; $parent = $parent.Parent) {
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Choose a cookie file in a normal local folder.' }
    }
    $stream = [IO.File]::Open($inputFile.FullName, 'Open', 'Read', 'Read')
    try {
        if ($stream.Length -lt 1 -or $stream.Length -gt 262144) { throw 'Invalid selected cookie file size.' }
        $reader = [IO.StreamReader]::new($stream, [Text.UTF8Encoding]::new($false, $true), $false, 4096, $true)
        try { $lines = $reader.ReadToEnd() -split '\r?\n' }
        finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
    if ($lines.Count -eq 0 -or $lines[0] -cnotmatch '^# (?:Netscape )?HTTP Cookie File$') { throw 'Use a Netscape cookie export.' }
    foreach ($line in $lines) {
        if ($line -match '^[ ]*$') { continue }
        if ($line.StartsWith('#') -and !$line.StartsWith('#HttpOnly_', [StringComparison]::Ordinal)) { continue }
        if ($line -match '[\x00-\x08\x0B-\x1F\x7F]') { throw 'Invalid cookie record.' }
        $fields = $line.Split("`t")
        if ($fields.Count -ne 7) { throw 'Use a site-specific Netscape cookie file.' }
        $hostName = $fields[0] -creplace '^#HttpOnly_', ''
        $domain = $hostName.TrimStart('.').ToLowerInvariant()
        if ($domain -cnotmatch '^[a-z0-9-]+(\.[a-z0-9-]+)+$' -or
            ($domain -cne $scope -and !$domain.EndsWith('.' + $scope, [StringComparison]::Ordinal))) {
            throw 'The selected file contains another site.'
        }
        $tailMatch = $hostName.StartsWith('.')
        # Netscape readers treat a value without a name as a nameless cookie.
        $validName = if ($fields[5].Length -eq 0) { $fields[6].Length -gt 0 }
            else { $fields[5] -cmatch '^[!#$%&''*+.^_`|~0-9A-Za-z-]+$' }
        if ($fields[1] -cnotin 'TRUE','FALSE' -or ($fields[1] -ceq 'TRUE') -ne $tailMatch -or
            !$fields[2].StartsWith('/') -or $fields[3] -cnotin 'TRUE','FALSE' -or
            $fields[4] -cnotmatch '^\d{1,12}$' -or !$validName -or
            $fields[6] -match '[^\x21-\x7e]') { throw 'Invalid cookie record.' }
        [pscustomobject]@{ record = $line; expires = [int64]$fields[4] }
    }
}

function Assert-PrivateCookieRecord([string] $Path) {
    $file = [IO.FileInfo]::new($Path)
    if (!$file.Exists -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid stored cookie file.' }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $sidType = [Security.Principal.SecurityIdentifier]
    $acl = [IO.FileSystemAclExtensions]::GetAccessControl($file)
    $rules = @($acl.GetAccessRules($true, $true, $sidType))
    if ($acl.GetOwner($sidType) -ne $user -or $rules.Count -ne 2 -or @($rules | Where-Object {
        $_.IdentityReference -notin @($user, $system) -or $_.AccessControlType -ne 'Allow' -or
        $_.FileSystemRights -ne 'FullControl'
    }).Count) { throw 'Unexpected stored cookie ACL.' }
}

function Set-VideoSiteCookie([Parameter(Mandatory)][ValidateSet('bilibili','youtube','douyin')][string] $Site,
    [string] $Root, [string] $SelectedFile) {
    $rows = @(Read-SiteCookieRecords $Site $SelectedFile)
    if (!$rows.Count) { throw 'The selected cookie file is empty.' }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    if (!@($rows | Where-Object { $_.expires -eq 0 -or $_.expires -gt $now }).Count) { throw 'The selected cookie file is expired.' }
    $null = Confirm-SiteRoot $Root -Create
    $record = Join-Path $Root ($Site + '.cookies.txt')
    if (Test-Path -LiteralPath $record -PathType Leaf) { Assert-PrivateCookieRecord $record }
    $tempFile = Join-Path $Root ([Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        $payload = "# Netscape HTTP Cookie File`n" + ($rows.record -join "`n") + "`n"
        $writer = [IO.FileStream]::new($tempFile, 'CreateNew', 'Write', 'None')
        try {
            $bytes = [Text.UTF8Encoding]::new($false).GetBytes($payload)
            $writer.Write($bytes, 0, $bytes.Length)
            $writer.Flush($true)
        } finally { $writer.Dispose() }
        Assert-PrivateCookieRecord $tempFile
        [IO.File]::Move($tempFile, $record, $true)
    } finally { [IO.File]::Delete($tempFile) }
}

function Get-VideoSiteCookieStatus([Parameter(Mandatory)][ValidateSet('bilibili','youtube','douyin')][string] $Site, [string] $Root) {
    try {
        if (!(Confirm-SiteRoot $Root)) { return 'unconfigured' }
        $file = Join-Path $Root ($Site + '.cookies.txt')
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { return 'unconfigured' }
        Assert-PrivateCookieRecord $file
        $rows = @(Read-SiteCookieRecords $Site $file)
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        if (@($rows | Where-Object { $_.expires -eq 0 -or $_.expires -gt $now }).Count) { return 'configured-unverified' }
        return 'expired'
    } catch { return 'unavailable' }
}

function Remove-VideoSiteCookie([Parameter(Mandatory)][ValidateSet('bilibili','youtube','douyin')][string] $Site, [string] $Root) {
    if (!(Confirm-SiteRoot $Root)) { return }
    $file = Join-Path $Root ($Site + '.cookies.txt')
    if (Test-Path -LiteralPath $file -PathType Leaf) {
        Assert-PrivateCookieRecord $file
        [IO.File]::Delete($file)
    }
}

Export-ModuleMember -Function Set-VideoSiteCookie, Get-VideoSiteCookieStatus, Remove-VideoSiteCookie
