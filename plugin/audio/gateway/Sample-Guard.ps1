param([string]$Phase, [int]$TargetPid = 0)

$ErrorActionPreference = 'Stop'
$snapshot = & (Join-Path $PSScriptRoot '../workers/stage-1.3/Sample-Performance.ps1') -Phase $Phase -TargetPid $TargetPid |
    ConvertFrom-Json
$snapshot | Add-Member -NotePropertyName bootTime -NotePropertyValue (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o')
if (!$TargetPid) {
    $competitors = @(Get-CimInstance Win32_Process -Filter "Name='python.exe' OR Name='pythonw.exe'" |
        Where-Object { $_.CommandLine -match '[\\/](?:stage-1\.(?:2|3)[\\/](?:accept-aed|profile-aed)|gateway[\\/](?:worker|crisp_worker))\.py' } |
        Select-Object ProcessId,ParentProcessId,ExecutablePath)
    $snapshot | Add-Member -NotePropertyName competitorProcesses -NotePropertyValue $competitors
}
$snapshot | ConvertTo-Json -Depth 8 -Compress

