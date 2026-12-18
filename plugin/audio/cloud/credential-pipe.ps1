#Requires -Version 7.0
param([Parameter(Mandatory)][string]$Directory)
$ErrorActionPreference = 'Stop'
try {
    Import-Module (Join-Path $PSScriptRoot '../../settings/bailian-store.psm1')
    Write-BailianCredentialToPipe $Directory ([Console]::OpenStandardOutput())
} catch {
    [Console]::Error.WriteLine('Dedicated Bailian credential is unavailable.')
    exit 1
}
