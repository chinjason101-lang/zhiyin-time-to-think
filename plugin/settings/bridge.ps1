#Requires -Version 7.0
param(
    [Parameter(Mandatory)][ValidateSet('status','publish-sessions','cookie-lease')][string] $Action,
    [Parameter(Mandatory)][string] $DataRoot,
    [ValidateSet('bilibili','youtube','douyin')][string] $Site,
    [string] $LeaseId
)

$ErrorActionPreference = 'Stop'
try {
    Import-Module (Join-Path $PSScriptRoot 'local-settings.psm1')
    [Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    switch ($Action) {
        'status' { Get-VideoSettingsStatus $DataRoot | ConvertTo-Json -Compress -Depth 3 }
        'publish-sessions' {
            $json = [Console]::In.ReadToEnd()
            if ($json.Length -gt 524288) { throw 'Invalid session list.' }
            Publish-VideoSettingsSessions $DataRoot (ConvertFrom-Json -InputObject $json -AsHashtable -Depth 6)
        }
        'cookie-lease' { New-VideoCookieLease $DataRoot $Site $LeaseId }
    }
} catch {
    exit 1
}
