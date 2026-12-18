#Requires -Version 7.0
param(
    [Parameter(Mandatory)][ValidateSet('configure','consume','replace','disable','grant','budget','i18n-and-workspace')][string] $Action,
    [Parameter(Mandatory)][string] $TestRoot,
    [Parameter(Mandatory)][string] $SettingsModule,
    [Parameter(Mandatory)][string] $NodePath,
    [ValidateSet('first','second')][string] $ExpectedKey,
    [string] $TestSessionId,
    [switch] $AllowCloudASR
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ([IO.Path]::GetFileName($TestRoot) -cnotmatch '^isolated-[A-Za-z0-9]{6}$') { throw 'The fixture requires its generated test directory.' }
Import-Module $SettingsModule
$parent = [IO.Path]::GetDirectoryName($SettingsModule)
Import-Module (Join-Path $parent 'bailian-store.psm1')
$dataRoot = Join-Path $TestRoot 'private'
$firstKey = 'sk-fixture-never-a-real-token-01'
$secondKey = 'sk-fixture-never-a-real-token-02'

function Set-DummyKey([string] $Value) {
    $null = . (Join-Path $parent 'open-panel.ps1') -DataRoot $dataRoot -VerifyLayout
    $controls.KeyEntry.Password = $Value
    $controls.KeySave.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
    if ($controls.KeyEntry.SecurePassword.Length -ne 0 -or !$controls.KeyDisable.IsEnabled) {
        throw 'The WPF key save did not clear the masked input and update status.'
    }
    $controls.KeySave.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
    if (!$controls.KeyDisable.IsEnabled) { throw 'An empty masked input did not preserve the existing configuration.' }
}

function New-DummyCookie([string] $Site, [string] $Suffix) {
    $file = Join-Path $TestRoot ($Site + '-' + $Suffix + '.txt')
    $body = switch ($Site) {
        'douyin' { "#HttpOnly_.douyin.com`tTRUE`t/`tTRUE`t0`t`tfixture-nameless-douyin`n" }
        default { ".$Site.com`tTRUE`t/`tTRUE`t0`tSID`ttest-for-$Site-$Suffix`n" }
    }
    if ($Site -ceq 'youtube' -and $Suffix -ceq 'second') {
        $body += ".youtube.com`tTRUE`t/`tTRUE`t0`t`tfixture-nameless-youtube`n"
    }
    [IO.File]::WriteAllText($file, "# Netscape HTTP Cookie File`n$body")
    return $file
}

function Assert-RejectedCookie([string] $Row, [string] $ExpectedMessage) {
    $file = Join-Path $TestRoot 'rejected-cookie-fixture.txt'
    [IO.File]::WriteAllText($file, "# Netscape HTTP Cookie File`n$Row`n")
    try { Set-VideoSettingsCookie $dataRoot 'youtube' $file }
    catch {
        if ($_.Exception.Message -cne $ExpectedMessage) { throw 'Cookie rejection did not return the expected safe diagnostic.' }
        return
    }
    throw 'Invalid Cookie was accepted.'
}

switch ($Action) {
    'configure' {
        Set-DummyKey $firstKey
        foreach ($site in 'bilibili','youtube','douyin') {
            Set-VideoSettingsCookie $dataRoot $site (New-DummyCookie $site 'first')
        }
        Assert-RejectedCookie ".bilibili.com`tTRUE`t/`tTRUE`t0`t`tfixture-private-cross-site" 'The selected file contains another site.'
        Assert-RejectedCookie ".youtube.com`tTRUE`t/`tTRUE`t1`t`tfixture-private-expired" 'The selected cookie file is expired.'
        Assert-RejectedCookie ".youtube.com`tTRUE`t/`tTRUE`t0`t`t" 'Invalid cookie record.'
        Assert-RejectedCookie ".youtube.com`tTRUE`t/`tTRUE`t0`t`tfixture private value" 'Invalid cookie record.'
        Assert-RejectedCookie ".youtube.com`tTRUE`t/`tTRUE`t0`tfixture private name`tfixture-private-value" 'Invalid cookie record.'
        Assert-RejectedCookie '' 'The selected cookie file is empty.'
    }
    'consume' {
        $start = [Diagnostics.ProcessStartInfo]::new($NodePath)
        $start.UseShellExecute = $false
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.ArgumentList.Add('-e')
        $start.ArgumentList.Add('const hash=require("node:crypto").createHash("sha256");process.stdin.on("data",chunk=>hash.update(chunk));process.stdin.on("end",()=>{if(hash.digest("hex")!==process.argv[1])process.exitCode=1;});')
        $dummy = if ($ExpectedKey -ceq 'first') { $firstKey } else { $secondKey }
        $expectedBytes = [Text.Encoding]::ASCII.GetBytes($dummy + [char]10)
        $start.ArgumentList.Add([BitConverter]::ToString([Security.Cryptography.SHA256]::HashData($expectedBytes)).Replace('-', '').ToLowerInvariant())
        $child = [Diagnostics.Process]::Start($start)
        try {
            try { Write-BailianCredentialToPipe (Join-Path $dataRoot 'bailian') $child.StandardInput.BaseStream }
            finally { $child.StandardInput.Dispose() }
            if (!$child.WaitForExit(12000) -or $child.ExitCode -ne 0 -or $child.StandardOutput.ReadToEnd()) {
                throw 'Synthetic credential was not received by the isolated anonymous pipe.'
            }
        } finally { $child.Dispose() }
    }
    'replace' {
        Set-DummyKey $secondKey
        Set-VideoSettingsCookie $dataRoot 'youtube' (New-DummyCookie 'youtube' 'second')
    }
    'disable' {
        Remove-VideoSettingsCookie $dataRoot 'youtube'
        Remove-VideoSettingsBailian $dataRoot
    }
    'grant' {
        $owner = Get-VideoSettingsSessions $dataRoot | Where-Object { $_.sessionId -ceq $TestSessionId }
        New-VideoLocalGrant $dataRoot $owner (Join-Path $TestRoot 'fixture-sound.wav') -AllowCloudASR:$AllowCloudASR
    }
    'budget' {
        $null = . (Join-Path $parent 'open-panel.ps1') -DataRoot $dataRoot -VerifyLayout
        if (![bool]$controls.DailyBudgetSave.IsEnabled -or [bool]$controls.AllowCloudASR.IsChecked) {
            throw 'Unexpected owner budget controls.'
        }
        $controls.DailyBudgetAmount.Text = '1'
        $controls.DailyBudgetSave.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
        if ((Get-VideoDailyBudget $dataRoot).yuan -ne 1) { throw 'The owner amount was not updated.' }
        $controls.DailyBudgetOff.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
        if ((Get-VideoDailyBudget $dataRoot).enabled) { throw 'The owner daily policy was not disabled.' }
    }
    'i18n-and-workspace' {
        # Default language must be zh-CN
        if ((Get-VideoPanelLanguage $dataRoot) -cne 'zh-CN') { throw 'Default panel language must be zh-CN.' }
        $null = . (Join-Path $parent 'open-panel.ps1') -DataRoot $dataRoot -VerifyLayout
        if ($controls.LangToggle.Content -cne 'EN') { throw 'Default zh-CN layout did not render EN toggle label.' }
        if ($controls.CloudCredGroup.Header -notmatch '云端 ASR') { throw 'Cloud ASR neutral heading missing in zh-CN.' }
        # Click language toggle -> switches to EN and persists in ui-prefs.json
        $controls.LangToggle.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
        if ((Get-VideoPanelLanguage $dataRoot) -cne 'en') { throw 'Language toggle did not persist en.' }
        if ($controls.LangToggle.Content -cne '中文' -or $controls.CloudCredGroup.Header -notmatch 'Cloud ASR') {
            throw 'Language toggle did not update WPF headings to English.'
        }
        # Re-open without explicit -Language -> remembers EN
        $null = . (Join-Path $parent 'open-panel.ps1') -DataRoot $dataRoot -VerifyLayout
        if ($controls.LangToggle.Content -cne '中文') { throw 'Persisted English preference was not restored.' }
        # Toggle back to zh-CN
        $controls.LangToggle.RaiseEvent([Windows.RoutedEventArgs]::new([Windows.Controls.Button]::ClickEvent))
        if ((Get-VideoPanelLanguage $dataRoot) -cne 'zh-CN') { throw 'Language toggle did not switch back to zh-CN.' }
        # Workspace URL normalization & safety rejection
        Set-VideoBeijingWorkspace $dataRoot 'https://Demo-WS-01.cn-beijing.maas.aliyuncs.com/api/v1/services'
        if ((Get-VideoBeijingWorkspace $dataRoot) -cne 'demo-ws-01') { throw 'Workspace URL was not normalized to label.' }
        foreach ($badWs in @('sk-secret-key-123456', 'https://evil.example.com/api', 'ws.us-east.maas.aliyuncs.com')) {
            $rejected = $false
            try { Set-VideoBeijingWorkspace $dataRoot $badWs } catch { $rejected = $true }
            if (!$rejected) { throw "Invalid workspace input was accepted: $badWs" }
        }
    }
}
