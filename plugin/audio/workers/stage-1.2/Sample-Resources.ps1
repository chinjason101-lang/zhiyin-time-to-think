param([string]$Phase, [int]$TargetPid = 0, [string]$Output)

$ErrorActionPreference = 'Stop'
$memory = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
$computer = Get-CimInstance Win32_ComputerSystem
$gpu = (& nvidia-smi.exe --query-gpu=name,memory.used,memory.total --format=csv,noheader 2>&1 | Out-String).Trim()
$target = if ($TargetPid) { Get-Process -Id $TargetPid -ErrorAction SilentlyContinue }
$snapshot = [ordered]@{
    phase = $Phase
    sampledAt = [DateTimeOffset]::Now.ToOffset([TimeSpan]::FromHours(8)).ToString('o')
    disk = @(Get-PSDrive -Name C,D | Select-Object Name,Free)
    availableBytes = $memory.AvailableBytes
    committedBytes = $memory.CommittedBytes
    commitLimitBytes = $memory.CommitLimit
    pageReadsPerSec = $memory.PageReadsPersec
    pagesInputPerSec = $memory.PagesInputPersec
    autoManagedPagefile = $computer.AutomaticManagedPagefile
    pagefiles = @(Get-CimInstance Win32_PageFileUsage | Select-Object Name,AllocatedBaseSize,CurrentUsage,PeakUsage)
    gpu = $gpu
    asrProcess = if ($target) {
        $target | Select-Object Id,WorkingSet64,PeakWorkingSet64,PrivateMemorySize64,PeakPagedMemorySize64,CPU
    }
}
$json = $snapshot | ConvertTo-Json -Depth 5 -Compress
if ($Output) {
    [IO.File]::AppendAllText($Output, $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
}
$json
