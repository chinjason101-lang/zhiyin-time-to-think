param([string]$Phase, [int]$TargetPid = 0, [string]$Output)

$ErrorActionPreference = 'Stop'
$base = & (Join-Path $PSScriptRoot '..\stage-1.2\Sample-Resources.ps1') -Phase $Phase -TargetPid $TargetPid
$snapshot = $base | ConvertFrom-Json
$cpu = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" `
    -ErrorAction SilentlyContinue
$systemCpu = if ($cpu) {
    $cpu | Select-Object PercentProcessorTime,PercentProcessorUtility,ProcessorFrequency,PercentofMaximumFrequency
}
$snapshot | Add-Member -NotePropertyName systemCpu -NotePropertyValue $systemCpu
$json = $snapshot | ConvertTo-Json -Depth 6 -Compress
if ($Output) {
    [IO.File]::AppendAllText($Output, $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
}
$json
