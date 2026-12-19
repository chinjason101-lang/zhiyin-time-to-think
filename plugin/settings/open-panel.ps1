#Requires -Version 7.0
param(
    [Parameter(Mandatory)][string] $DataRoot,
    [string] $DshHome = '',
    [ValidateSet('','zh-CN','en')][string] $Language = '',
    [switch] $VerifyLayout
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Import-Module (Join-Path $PSScriptRoot 'local-settings.psm1')
Add-Type -AssemblyName PresentationFramework

[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="知音 · Time to Think 本机设置" Width="760" Height="670" MinWidth="620" MinHeight="560"
        WindowStartupLocation="CenterScreen" FontSize="14" FontFamily="Microsoft YaHei UI">
  <Window.Resources>
    <Style TargetType="Button">
      <Setter Property="Padding" Value="11,4"/>
      <Setter Property="Margin" Value="6,0,0,0"/>
      <Setter Property="MinHeight" Value="29"/>
    </Style>
    <Style TargetType="GroupBox">
      <Setter Property="Padding" Value="13"/>
      <Setter Property="Margin" Value="0,0,0,16"/>
    </Style>
  </Window.Resources>
  <DockPanel Margin="22">
    <TextBlock x:Name="Notice" DockPanel.Dock="Bottom" TextWrapping="Wrap" Margin="0,10,0,0"
               Foreground="#21466B" MinHeight="35"/>
    <ScrollViewer VerticalScrollBarVisibility="Auto">
      <StackPanel>
        <DockPanel Margin="0,0,0,4">
          <Button x:Name="LangToggle" DockPanel.Dock="Right" VerticalAlignment="Center" MinWidth="88" Content="EN"/>
          <TextBlock x:Name="TitleHeading" Text="知音 · Time to Think 本机设置" FontSize="22" FontWeight="SemiBold" VerticalAlignment="Center"/>
        </DockPanel>
        <TextBlock x:Name="TargetBanner" Margin="0,0,0,12" Foreground="#4A5568" FontSize="12" TextWrapping="Wrap"/>
        <GroupBox x:Name="CloudCredGroup" Header="云端 ASR 凭据（当前推荐：阿里云百炼 · 北京）">
          <StackPanel>
            <TextBlock x:Name="KeyState" Margin="0,0,0,8"/>
            <TextBlock x:Name="WorkspacePrompt" Text="阿里云百炼北京业务空间标识（可直接粘贴完整北京 API 域名或仅前缀）" TextWrapping="Wrap"/>
            <TextBox x:Name="WorkspaceLabel" MaxLength="256" Margin="0,3,0,8"/>
            <DockPanel>
              <Button x:Name="KeyDisable" DockPanel.Dock="Right" Content="停用"/>
              <Button x:Name="KeySave" DockPanel.Dock="Right" Content="保存替换"/>
              <PasswordBox x:Name="KeyEntry" MaxLength="256" MinHeight="29" AutomationProperties.Name="输入云端 ASR 专用 API Key"/>
            </DockPanel>
            <TextBlock x:Name="CloudCredHint" Text="留空即可保留当前 Key。凭据经 Windows DPAPI 本机加密保存，不会发起云请求。" TextWrapping="Wrap" Margin="0,8,0,0"/>
          </StackPanel>
        </GroupBox>
        <GroupBox x:Name="DailyBudgetGroup" Header="日常云端 ASR 预算上限">
          <StackPanel>
            <TextBlock x:Name="DailyBudgetStatus" Margin="0,0,0,8"/>
            <DockPanel>
              <Button x:Name="DailyBudgetOff" DockPanel.Dock="Right" Content="关闭日常云"/>
              <Button x:Name="DailyBudgetSave" DockPanel.Dock="Right" Content="保存金额并启用"/>
              <TextBox x:Name="DailyBudgetAmount" MaxLength="10" MinHeight="29"
                       AutomationProperties.Name="北京时间每日估算上限（元）"/>
            </DockPanel>
            <TextBlock x:Name="DailyBudgetHint" Text="填入北京时间自然日的估算上限（人民币元，最低 0.05 元）。调整仅影响后续派发，已有用量继续累计。" TextWrapping="Wrap" Margin="0,8,0,0"/>
          </StackPanel>
        </GroupBox>
        <GroupBox x:Name="CookieGroup" Header="站点 Cookie（高级可选 · 默认匿名访问）">
          <StackPanel>
            <TextBlock x:Name="CookieHint" Text="B 站与 YouTube 默认匿名访问，无需导入 Cookie。仅在必要时手动导入单站 Netscape 文件，绝不自动读取浏览器 Cookie。" TextWrapping="Wrap" Margin="0,0,0,9"/>
            <DockPanel Margin="0,0,0,6">
              <Button x:Name="BilibiliDisable" DockPanel.Dock="Right" Content="停用"/>
              <Button x:Name="BilibiliImport" DockPanel.Dock="Right" Content="选择文件"/>
              <TextBlock x:Name="BilibiliState" VerticalAlignment="Center"/>
            </DockPanel>
            <DockPanel Margin="0,0,0,6">
              <Button x:Name="YoutubeDisable" DockPanel.Dock="Right" Content="停用"/>
              <Button x:Name="YoutubeImport" DockPanel.Dock="Right" Content="选择文件"/>
              <TextBlock x:Name="YoutubeState" VerticalAlignment="Center"/>
            </DockPanel>
            <DockPanel>
              <Button x:Name="DouyinDisable" DockPanel.Dock="Right" Content="停用"/>
              <Button x:Name="DouyinImport" DockPanel.Dock="Right" Content="选择文件"/>
              <TextBlock x:Name="DouyinState" VerticalAlignment="Center"/>
            </DockPanel>
          </StackPanel>
        </GroupBox>
        <GroupBox x:Name="ReportTemplateGroup" Header="报告模板（Markdown · 插件升级不覆盖）">
          <StackPanel>
            <TextBlock x:Name="TemplateState" Margin="0,0,0,8" TextWrapping="Wrap"/>
            <DockPanel>
              <Button x:Name="TemplateReset" DockPanel.Dock="Right" Content="恢复默认"/>
              <Button x:Name="TemplateEdit" DockPanel.Dock="Right" Content="打开编辑"/>
              <Button x:Name="TemplateImport" DockPanel.Dock="Right" Content="导入模板"/>
              <TextBlock x:Name="TemplateHint" Text="仅自定义结构、篇幅与表达风格，不可覆盖系统安全、隐私与证据真实性规则。" TextWrapping="Wrap" VerticalAlignment="Center"/>
            </DockPanel>
          </StackPanel>
        </GroupBox>
        <GroupBox x:Name="LocalMediaGroup" Header="授权本地音视频">
          <StackPanel>
            <TextBlock x:Name="LocalMediaHint" Text="选定原会话，再选择本机媒体。支持 MP4、MOV、MKV、WebM 和常用音频，最大 1 GiB。" TextWrapping="Wrap" Margin="0,0,0,9"/>
            <DockPanel Margin="0,0,0,8">
              <Button x:Name="RefreshSessions" DockPanel.Dock="Right" Content="刷新会话"/>
              <ComboBox x:Name="Sessions" DisplayMemberPath="Display" MinHeight="29" AutomationProperties.Name="选择授权会话"/>
            </DockPanel>
            <CheckBox x:Name="AllowCloudASR" Content="仅允许这次选定的文件使用已启用的云端 ASR" Margin="0,0,0,8"/>
            <DockPanel>
              <Button x:Name="CopyGrant" DockPanel.Dock="Right" Content="复制请求" IsEnabled="False"/>
              <Button x:Name="SelectMedia" DockPanel.Dock="Right" Content="选择媒体"/>
              <TextBox x:Name="Grant" IsReadOnly="True" MinHeight="29" AutomationProperties.Name="媒体授权编号"/>
            </DockPanel>
            <TextBlock x:Name="LocalGrantHint" Text="在选定会话发送复制的请求。授权 24 小时内可绑定一条消息。未勾选时复制的请求会指定本地 ASR。" TextWrapping="Wrap" Margin="0,8,0,0"/>
          </StackPanel>
        </GroupBox>
      </StackPanel>
    </ScrollViewer>
  </DockPanel>
</Window>
'@

$window = [Windows.Markup.XamlReader]::Load([Xml.XmlNodeReader]::new($xaml))
$controls = @{}
foreach ($name in 'Notice','LangToggle','TitleHeading','TargetBanner','CloudCredGroup','WorkspacePrompt','WorkspaceLabel','CloudCredHint',
    'KeyEntry','KeyState','KeyDisable','KeySave',
    'DailyBudgetGroup','DailyBudgetStatus','DailyBudgetAmount','DailyBudgetSave','DailyBudgetOff','DailyBudgetHint',
    'CookieGroup','CookieHint','BilibiliState','BilibiliImport','BilibiliDisable',
    'YoutubeState','YoutubeImport','YoutubeDisable','DouyinState','DouyinImport','DouyinDisable',
    'LocalMediaGroup','LocalMediaHint','Sessions','RefreshSessions',
    'Grant','CopyGrant','SelectMedia','AllowCloudASR','LocalGrantHint',
    'ReportTemplateGroup','TemplateState','TemplateHint','TemplateImport','TemplateEdit','TemplateReset') {
    $controls[$name] = $window.FindName($name)
    if ($null -eq $controls[$name]) { throw "The local settings panel is incomplete (missing $name)." }
}

$script:i18n = @{
    'zh-CN' = @{
        WindowTitle       = '知音 · Time to Think 本机设置'
        TitleHeading      = '知音 · Time to Think 本机设置'
        TargetBannerFmt   = '当前操作目标：{0}'
        LangToggle        = 'EN'
        CloudCredGroup    = '云端 ASR 凭据（当前推荐：阿里云百炼 · 北京）'
        WorkspacePrompt   = '阿里云百炼北京业务空间标识（可直接粘贴完整北京 API 域名或仅前缀，如 <workspace>.cn-beijing.maas.aliyuncs.com）'
        KeyDisable        = '停用'
        KeySave           = '保存替换'
        KeyAutoName       = '输入云端 ASR 专用 API Key'
        CloudCredHint     = '留空即可保留当前 Key。凭据经 Windows DPAPI 本机加密保存，不会发起云请求。'
        DailyBudgetGroup  = '日常云端 ASR 预算上限'
        DailyBudgetOff    = '关闭日常云'
        DailyBudgetSave   = '保存金额并启用'
        BudgetAutoName    = '北京时间每日估算上限（元）'
        DailyBudgetHint   = '填入北京时间自然日的估算上限（人民币元，最低 0.05 元）。调整仅影响后续派发，已有用量继续累计。'
        BudgetUnavailable = '日常云端 ASR 发布范围尚未开放'
        BudgetEnabled     = '日常云端 ASR 已启用'
        BudgetDisabled    = '日常云端 ASR 已关闭'
        CookieGroup       = '站点 Cookie（高级可选 · 默认匿名访问）'
        CookieHint        = 'B 站与 YouTube 默认匿名访问，无需导入 Cookie。仅在必要时手动导入单站 Netscape 文件，绝不自动读取浏览器 Cookie。'
        CookieImport      = '选择文件'
        CookieDisable     = '停用'
        LocalMediaGroup   = '授权本地音视频'
        LocalMediaHint    = '选定原会话，再选择本机媒体。支持 MP4、MOV、MKV、WebM 和常用音频，最大 1 GiB。'
        RefreshSessions   = '刷新会话'
        SessionsAutoName  = '选择授权会话'
        AllowCloudASR     = '仅允许这次选定的文件使用已启用的云端 ASR'
        CopyGrant         = '复制请求'
        SelectMedia       = '选择媒体'
        GrantAutoName     = '媒体授权编号'
        LocalGrantHint    = '在选定会话发送复制的请求。授权 24 小时内可绑定一条消息。未勾选时复制的请求会指定本地 ASR。'
        SiteNames         = @{ bilibili = 'B站'; youtube = 'YouTube'; douyin = '抖音（实验性，默认关闭）' }
        StatusNames       = @{
            'unconfigured'          = '未配置'
            'configured'            = '已配置'
            'configured-unverified' = '已导入（站点登录状态待验证）'
            'expired'               = '文件已过期'
            'unavailable'           = '本机存储不可用'
        }
        SessionsUnavailable = '会话列表暂不可用。请打开正式 DSH 并刷新。'
        SessionsEmpty       = '暂无可授权会话。请先打开已启用视频的 DSH 会话，再刷新。'
        ConfirmDisableTitle = '停用凭证'
        ConfirmDisableMsg   = '停用 {0}？后续任务不再使用这项凭证。'
        CookieDialogTitle   = '选择 {0} 专用 Netscape Cookie 文件'
        CookieDialogFilter  = 'Netscape Cookie 文件 (*.txt;*.cookies)|*.txt;*.cookies|所有文件 (*.*)|*.*'
        CookieImported      = '{0} Cookie 已导入。'
        CookieExpired       = '无法导入。Cookie 已全部过期，请重新导出。'
        CookieWrongSite     = '无法导入。Netscape 文件只能包含目标站点的 Cookie。'
        CookieBadFormat     = '无法导入。文件为空或 Cookie 记录格式不正确，请重新导出目标站点的 Netscape 文件。'
        CookieOtherErr      = '无法导入。请选择本机的 Netscape 文件，并检查本机存储。'
        CookieDisabled      = '{0} Cookie 已停用。'
        DisableErr          = '无法停用。请检查本机存储。'
        KeyName             = '云端 ASR API Key'
        KeyWorkspaceSaved   = '业务空间标识已更新；未输入新 Key，保留当前 Key 配置。'
        KeyNoChange         = '未输入新 Key，保留当前配置。'
        KeySaved            = '云端 ASR Key 已安全保存。'
        KeySaveErr          = '无法保存。请检查业务空间标识、Key 格式和本机存储。'
        KeyDisabled         = '云端 ASR Key 已停用。'
        BudgetSaved         = '已保存日常云端 ASR 的每日估算上限。'
        BudgetSaveErr       = '请输入至少 0.05 元，并确认本机设置目录可以写入。'
        BudgetTurnedOff     = '已关闭日常云端 ASR 的新派发。'
        BudgetOffErr        = '无法关闭。请检查本机发布设置。'
        MediaDialogTitle    = '选择要授权给当前所选会话的媒体'
        MediaDialogFilter   = '支持的媒体|*.mp4;*.m4v;*.mov;*.mkv;*.webm;*.avi;*.mp3;*.m4a;*.wav;*.flac;*.ogg;*.opus;*.aac'
        MediaSaving         = '正在保存所选媒体的本机快照…'
        MediaGranted        = '已授权。请把请求发送到所选会话。'
        MediaGrantErr       = '无法授权。请刷新会话列表，并检查媒体类型、大小和可用磁盘空间。'
        GrantPrefixCloud    = '请分析这个本地视频，允许使用云端 ASR：'
        GrantPrefixLocal    = '请分析这个本地视频，使用本地 ASR：'
        GrantCopied         = '已复制请求。请粘贴到所选会话。'
        ClipboardErr        = '剪贴板暂不可用。可手动复制授权编号。'
        LangSwitched        = '界面语言已切换为简体中文。'
        TemplateGroup       = '报告模板（Markdown · 插件升级不覆盖）'
        TemplateHint        = '仅控制结构、篇幅与风格，不可覆盖安全、隐私与证据真实性规则；模板无效时自动回退默认。'
        TemplateImport      = '导入模板'
        TemplateEdit        = '打开编辑'
        TemplateReset       = '恢复默认'
        TemplateDefault     = '当前：内置默认模板（流畅阅读优先，正文不强制显示时间戳）'
        TemplateCustom      = '当前：自定义模板已启用（{0:N1} KiB · 独立保存于 owner\report-templates\custom.md）'
        TemplateCustomLarge = '当前：自定义模板已启用（{0:N1} KiB · 超过 16 KiB 建议值，会完整生效但可能增加报告输入 Token 消耗）'
        TemplateFallback    = '当前：自定义模板不可用（{0}），将自动回退内置默认模板'
        TemplateDialogTitle = '选择自定义 Markdown 报告模板（硬上限 64 KiB，建议 16 KiB 以内）'
        TemplateDialogFilter = 'Markdown / 文本模板 (*.md;*.txt)|*.md;*.txt|所有文件 (*.*)|*.*'
        TemplateImported    = '自定义报告模板已导入并启用，后续新报告将采用该偏好。'
        TemplateImportedLarge = '自定义报告模板已导入并启用（{0:N1} KiB，超过 16 KiB 建议值，会完整生效但可能增加每次报告的输入 Token 消耗）。'
        TemplateImportErr   = '无法导入模板。请选择 64 KiB（65,536 字节）以内的有效 UTF-8 .md/.txt 文件。'
        TemplateOpened      = '已打开自定义模板文件，保存后后续新报告自动生效。'
        TemplateOpenErr     = '无法打开模板编辑器，请手动编辑 owner\report-templates\custom.md。'
        TemplateResetDone   = '已恢复为内置默认报告模板（原自定义文件已保留备份）。'
        TemplateResetErr    = '无法恢复默认模板，请检查本机存储。'
    }
    'en' = @{
        WindowTitle       = 'Zhiyin · Time to Think — Local Settings'
        TitleHeading      = 'Zhiyin · Time to Think — Local Settings'
        TargetBannerFmt   = 'Active target: {0}'
        LangToggle        = '中文'
        CloudCredGroup    = 'Cloud ASR Credentials (Recommended: Alibaba Cloud Bailian · Beijing)'
        WorkspacePrompt   = 'Bailian Beijing workspace label (paste prefix or full Beijing API domain, e.g. <workspace>.cn-beijing.maas.aliyuncs.com)'
        KeyDisable        = 'Disable'
        KeySave           = 'Save / Replace'
        KeyAutoName       = 'Enter dedicated Cloud ASR API Key'
        CloudCredHint     = 'Leave empty to keep the current key. Credentials are encrypted locally via Windows DPAPI; saving never sends cloud requests.'
        DailyBudgetGroup  = 'Daily Cloud ASR Budget Ceiling'
        DailyBudgetOff    = 'Disable Daily Cloud'
        DailyBudgetSave   = 'Save & Enable'
        BudgetAutoName    = 'Daily Beijing-time estimated ceiling (CNY)'
        DailyBudgetHint   = 'Enter the Beijing calendar-day estimated ceiling in CNY (min 0.05). Changes apply to future dispatches while today''s usage remains counted.'
        BudgetUnavailable = 'Daily Cloud ASR is not open in current release scope'
        BudgetEnabled     = 'Daily Cloud ASR is enabled'
        BudgetDisabled    = 'Daily Cloud ASR is disabled'
        CookieGroup       = 'Site Cookies (Optional Advanced · Anonymous by Default)'
        CookieHint        = 'Bilibili and YouTube default to anonymous access with no cookie required. Import a single-site Netscape file only if needed; browser cookies are never read automatically.'
        CookieImport      = 'Import File'
        CookieDisable     = 'Disable'
        LocalMediaGroup   = 'Authorize Local Audio / Video'
        LocalMediaHint    = 'Select a chat session, then pick a local media file (MP4, MOV, MKV, WebM, and common audio up to 1 GiB).'
        RefreshSessions   = 'Refresh Chats'
        SessionsAutoName  = 'Select authorized chat session'
        AllowCloudASR     = 'Allow enabled Cloud ASR for this selected local file only'
        CopyGrant         = 'Copy Request'
        SelectMedia       = 'Select Media'
        GrantAutoName     = 'Local media grant token'
        LocalGrantHint    = 'Paste the copied request into the selected chat. Each grant binds to one message within 24 hours; unchecked defaults to Local ASR.'
        SiteNames         = @{ bilibili = 'Bilibili'; youtube = 'YouTube'; douyin = 'Douyin (Experimental, Disabled by Default)' }
        StatusNames       = @{
            'unconfigured'          = 'Not configured'
            'configured'            = 'Configured'
            'configured-unverified' = 'Imported (site login unverified)'
            'expired'               = 'Cookie file expired'
            'unavailable'           = 'Local storage unavailable'
        }
        SessionsUnavailable = 'Session list unavailable. Open DSH NEXT Desktop and click Refresh Chats.'
        SessionsEmpty       = 'No eligible chat sessions yet. Open a video-enabled DSH chat and refresh.'
        ConfirmDisableTitle = 'Disable Credential'
        ConfirmDisableMsg   = 'Disable {0}? Future tasks will no longer use this credential.'
        CookieDialogTitle   = 'Select {0} Netscape Cookie File'
        CookieDialogFilter  = 'Netscape Cookie Files (*.txt;*.cookies)|*.txt;*.cookies|All Files (*.*)|*.*'
        CookieImported      = '{0} cookie imported.'
        CookieExpired       = 'Import failed: all cookies in the file are expired.'
        CookieWrongSite     = 'Import failed: Netscape file may only contain cookies for the target site.'
        CookieBadFormat     = 'Import failed: empty or invalid Netscape cookie format.'
        CookieOtherErr      = 'Import failed: choose a local Netscape cookie file and check local storage.'
        CookieDisabled      = '{0} cookie disabled.'
        DisableErr          = 'Failed to disable credential. Check local storage.'
        KeyName             = 'Cloud ASR API Key'
        KeyWorkspaceSaved   = 'Workspace label updated; no new key entered, existing key preserved.'
        KeyNoChange         = 'No new key entered; current configuration preserved.'
        KeySaved            = 'Cloud ASR API Key saved securely via DPAPI.'
        KeySaveErr          = 'Save failed: check workspace label, API key format, and local storage.'
        KeyDisabled         = 'Cloud ASR API Key disabled.'
        BudgetSaved         = 'Daily Cloud ASR budget ceiling saved and enabled.'
        BudgetSaveErr       = 'Save failed: enter an amount of at least 0.05 CNY.'
        BudgetTurnedOff     = 'Daily Cloud ASR disabled for new dispatches.'
        BudgetOffErr        = 'Failed to disable daily Cloud ASR. Check local policy storage.'
        MediaDialogTitle    = 'Select local media to authorize for the chosen chat'
        MediaDialogFilter   = 'Supported Media|*.mp4;*.m4v;*.mov;*.mkv;*.webm;*.avi;*.mp3;*.m4a;*.wav;*.flac;*.ogg;*.opus;*.aac'
        MediaSaving         = 'Creating isolated local snapshot of selected media...'
        MediaGranted        = 'Authorized. Copy and send the request in the chosen chat.'
        MediaGrantErr       = 'Authorization failed. Refresh chats and check media format, size (<= 1 GiB), and disk space.'
        GrantPrefixCloud    = 'Please analyze this local video (Cloud ASR allowed): '
        GrantPrefixLocal    = 'Please analyze this local video using Local ASR: '
        GrantCopied         = 'Request copied. Paste it into the selected chat.'
        ClipboardErr        = 'Clipboard unavailable. Copy the grant token manually.'
        LangSwitched        = 'Interface language switched to English.'
        TemplateGroup       = 'Report Template (Markdown · Preserved on Upgrade)'
        TemplateHint        = 'Controls structure, length, and tone only; never overrides safety, privacy, or evidence rules. Falls back to default if invalid.'
        TemplateImport      = 'Import .md'
        TemplateEdit        = 'Open Editor'
        TemplateReset       = 'Reset Default'
        TemplateDefault     = 'Active: Built-in default template (clean reading flow; timestamps omitted unless asked)'
        TemplateCustom      = 'Active: Custom template enabled ({0:N1} KiB · stored in owner\report-templates\custom.md)'
        TemplateCustomLarge = 'Active: Custom template enabled ({0:N1} KiB · exceeds 16 KiB guideline; applied in full, may increase report input tokens)'
        TemplateFallback    = 'Active: Built-in default fallback (custom template invalid: {0})'
        TemplateDialogTitle = 'Select Custom Markdown Report Template (hard cap 64 KiB; <= 16 KiB recommended)'
        TemplateDialogFilter = 'Markdown / Text Templates (*.md;*.txt)|*.md;*.txt|All Files (*.*)|*.*'
        TemplateImported    = 'Custom report template imported and enabled for future reports.'
        TemplateImportedLarge = 'Custom report template imported and enabled ({0:N1} KiB; exceeds 16 KiB guideline — applied in full, may increase input token usage).'
        TemplateImportErr   = 'Import failed: choose a valid UTF-8 .md/.txt file up to 64 KiB (65,536 bytes).'
        TemplateOpened      = 'Opened custom report template; save changes to apply to future reports.'
        TemplateOpenErr     = 'Could not launch editor; edit owner\report-templates\custom.md manually.'
        TemplateResetDone   = 'Switched back to built-in default template (custom file kept on disk).'
        TemplateResetErr    = 'Failed to reset report template. Check local storage.'
    }
}

$script:lang = if ($Language) { $Language } else { Get-VideoPanelLanguage $DataRoot }
$script:grantAllowsCloud = $false

function T([string] $Key) {
    return $script:i18n[$script:lang][$Key]
}

$script:targetDisplay = if ($DshHome) {
    $DshHome
} else {
    $norm = [IO.Path]::GetFullPath($DataRoot)
    if ($norm -match '[\\/]video-v2[\\/]owner$') { Split-Path -Parent (Split-Path -Parent $norm) } else { $norm }
}

function Apply-Language {
    $window.Title = T 'WindowTitle'
    $controls.TitleHeading.Text = T 'TitleHeading'
    $controls.TargetBanner.Text = (T 'TargetBannerFmt') -f $script:targetDisplay
    $controls.LangToggle.Content = T 'LangToggle'
    $controls.CloudCredGroup.Header = T 'CloudCredGroup'
    $controls.WorkspacePrompt.Text = T 'WorkspacePrompt'
    $controls.KeyDisable.Content = T 'KeyDisable'
    $controls.KeySave.Content = T 'KeySave'
    [Windows.Automation.AutomationProperties]::SetName($controls.KeyEntry, (T 'KeyAutoName'))
    $controls.CloudCredHint.Text = T 'CloudCredHint'
    $controls.DailyBudgetGroup.Header = T 'DailyBudgetGroup'
    $controls.DailyBudgetOff.Content = T 'DailyBudgetOff'
    $controls.DailyBudgetSave.Content = T 'DailyBudgetSave'
    [Windows.Automation.AutomationProperties]::SetName($controls.DailyBudgetAmount, (T 'BudgetAutoName'))
    $controls.DailyBudgetHint.Text = T 'DailyBudgetHint'
    $controls.CookieGroup.Header = T 'CookieGroup'
    $controls.CookieHint.Text = T 'CookieHint'
    foreach ($site in 'Bilibili','Youtube','Douyin') {
        $controls[$site + 'Import'].Content = T 'CookieImport'
        $controls[$site + 'Disable'].Content = T 'CookieDisable'
    }
    $controls.LocalMediaGroup.Header = T 'LocalMediaGroup'
    $controls.LocalMediaHint.Text = T 'LocalMediaHint'
    $controls.RefreshSessions.Content = T 'RefreshSessions'
    [Windows.Automation.AutomationProperties]::SetName($controls.Sessions, (T 'SessionsAutoName'))
    $controls.AllowCloudASR.Content = T 'AllowCloudASR'
    $controls.CopyGrant.Content = T 'CopyGrant'
    $controls.SelectMedia.Content = T 'SelectMedia'
    [Windows.Automation.AutomationProperties]::SetName($controls.Grant, (T 'GrantAutoName'))
    $controls.LocalGrantHint.Text = T 'LocalGrantHint'
    $controls.ReportTemplateGroup.Header = T 'TemplateGroup'
    $controls.TemplateHint.Text = T 'TemplateHint'
    $controls.TemplateImport.Content = T 'TemplateImport'
    $controls.TemplateEdit.Content = T 'TemplateEdit'
    $controls.TemplateReset.Content = T 'TemplateReset'
}

function Update-ReportTemplate {
    try { $tpl = Get-VideoReportTemplateState $DataRoot }
    catch { $tpl = @{ mode = 'default'; active = 'default'; bytes = 0; largeTemplate = $false; fallbackReason = '' } }
    $kib = [double]$tpl.bytes / 1024.0
    $controls.TemplateState.Text = if ($tpl.active -ceq 'custom' -and $tpl.largeTemplate) {
        (T 'TemplateCustomLarge') -f $kib
    } elseif ($tpl.active -ceq 'custom') {
        (T 'TemplateCustom') -f $kib
    } elseif ($tpl.mode -ceq 'custom' -and $tpl.fallbackReason) {
        (T 'TemplateFallback') -f $tpl.fallbackReason
    } else {
        T 'TemplateDefault'
    }
    $controls.TemplateReset.IsEnabled = ($tpl.mode -ceq 'custom')
}

function Update-DailyBudget {
    try { $budget = Get-VideoDailyBudget $DataRoot } catch { $budget = @{ adjustable = $false; enabled = $false } }
    $controls.DailyBudgetStatus.Text = if (!$budget.adjustable) { T 'BudgetUnavailable' }
        elseif ($budget.enabled) { T 'BudgetEnabled' } else { T 'BudgetDisabled' }
    $controls.DailyBudgetAmount.IsEnabled = $budget.adjustable
    $controls.DailyBudgetSave.IsEnabled = $budget.adjustable
    $controls.DailyBudgetOff.IsEnabled = $budget.enabled
    $controls.DailyBudgetAmount.Text = if ($budget.adjustable) { $budget.yuan.ToString('0.##', [Globalization.CultureInfo]::InvariantCulture) } else { '' }
}

function Update-Status {
    try { $state = Get-VideoSettingsStatus $DataRoot }
    catch {
        $state = @{ bailian = 'unavailable'; sites = @{ bilibili = 'unavailable'; youtube = 'unavailable'; douyin = 'unavailable' } }
    }
    $statusNames = T 'StatusNames'
    $siteNames = T 'SiteNames'
    $controls.KeyState.Text = $statusNames[$state.bailian]
    $controls.KeyDisable.IsEnabled = $state.bailian -eq 'configured'
    foreach ($site in 'bilibili','youtube','douyin') {
        $siteState = $state.sites[$site]
        $controls[$site + 'State'].Text = $siteNames[$site] + ' · ' + $statusNames[$siteState]
        $controls[$site + 'Disable'].IsEnabled = $siteState -in 'configured-unverified','expired'
    }
}

function Update-Sessions {
    $controls.Sessions.Items.Clear()
    $controls.SelectMedia.IsEnabled = $false
    try {
        foreach ($owner in @(Get-VideoSettingsSessions $DataRoot)) {
            $display = if ($owner.label -eq $owner.sessionId) { $owner.sessionId } else { $owner.label + ' · ' + $owner.sessionId }
            $null = $controls.Sessions.Items.Add([pscustomobject]@{ Display = $display; Owner = $owner })
        }
    } catch {
        $controls.Notice.Text = T 'SessionsUnavailable'
        return
    }
    if ($controls.Sessions.Items.Count -eq 0) { $controls.Notice.Text = T 'SessionsEmpty' }
}

function Confirm-Disable([string] $Name) {
    $response = [Windows.MessageBox]::Show($window, ((T 'ConfirmDisableMsg') -f $Name),
        (T 'ConfirmDisableTitle'), 'YesNo', 'Question', 'No')
    return $response -eq 'Yes'
}

function Open-CookieFile([string] $Site) {
    $siteLabel = (T 'SiteNames')[$Site]
    $dialog = [Microsoft.Win32.OpenFileDialog]::new()
    $dialog.Title = (T 'CookieDialogTitle') -f $siteLabel
    $dialog.Filter = T 'CookieDialogFilter'
    $dialog.CheckFileExists = $true
    if ($dialog.ShowDialog($window) -ne $true) { return }
    try {
        Set-VideoSettingsCookie $DataRoot $Site $dialog.FileName
        $controls.Notice.Text = (T 'CookieImported') -f $siteLabel
    } catch {
        $controls.Notice.Text = switch ($_.Exception.Message) {
            'The selected cookie file is expired.' { T 'CookieExpired' }
            'The selected file contains another site.' { T 'CookieWrongSite' }
            { $_ -in 'Use a Netscape cookie export.', 'Use a site-specific Netscape cookie file.', 'Invalid cookie record.', 'The selected cookie file is empty.' } {
                T 'CookieBadFormat'
            }
            default { T 'CookieOtherErr' }
        }
    } finally { Update-Status }
}

function Disable-Cookie([string] $Site) {
    $siteLabel = (T 'SiteNames')[$Site]
    if (!(Confirm-Disable ($siteLabel + ' Cookie'))) { return }
    try {
        Remove-VideoSettingsCookie $DataRoot $Site
        $controls.Notice.Text = (T 'CookieDisabled') -f $siteLabel
    } catch { $controls.Notice.Text = T 'DisableErr' }
    finally { Update-Status }
}

$controls.LangToggle.Add_Click({
    $script:lang = if ($script:lang -ceq 'zh-CN') { 'en' } else { 'zh-CN' }
    Apply-Language
    Update-Status
    Update-DailyBudget
    Update-ReportTemplate
    try { Set-VideoPanelLanguage $DataRoot $script:lang } catch {}
    $controls.Notice.Text = T 'LangSwitched'
})

$controls.KeySave.Add_Click({
    $secure = $controls.KeyEntry.SecurePassword
    try {
        $label = $controls.WorkspaceLabel.Text.Trim()
        $wsUpdated = $false
        if ($label) {
            Set-VideoBeijingWorkspace $DataRoot $label
            $controls.WorkspaceLabel.Text = Get-VideoBeijingWorkspace $DataRoot
            $wsUpdated = $true
        }
        if ($secure.Length -eq 0) {
            $controls.Notice.Text = if ($wsUpdated) { T 'KeyWorkspaceSaved' } else { T 'KeyNoChange' }
            return
        }
        if (!$label -and !(Get-VideoBeijingWorkspace $DataRoot)) {
            $controls.Notice.Text = T 'WorkspacePrompt'
            return
        }
        Set-VideoSettingsBailian $DataRoot $secure
        $controls.Notice.Text = T 'KeySaved'
    } catch { $controls.Notice.Text = T 'KeySaveErr' }
    finally {
        $secure.Dispose()
        $controls.KeyEntry.Clear()
        Update-Status
    }
})
$controls.KeyDisable.Add_Click({
    if (!(Confirm-Disable (T 'KeyName'))) { return }
    try {
        Remove-VideoSettingsBailian $DataRoot
        $controls.KeyEntry.Clear()
        $controls.Notice.Text = T 'KeyDisabled'
    } catch { $controls.Notice.Text = T 'DisableErr' }
    finally { Update-Status }
})
$controls.BilibiliImport.Add_Click({ Open-CookieFile 'bilibili' })
$controls.BilibiliDisable.Add_Click({ Disable-Cookie 'bilibili' })
$controls.YoutubeImport.Add_Click({ Open-CookieFile 'youtube' })
$controls.YoutubeDisable.Add_Click({ Disable-Cookie 'youtube' })
$controls.DouyinImport.Add_Click({ Open-CookieFile 'douyin' })
$controls.DouyinDisable.Add_Click({ Disable-Cookie 'douyin' })
$controls.DailyBudgetSave.Add_Click({
    try {
        Set-VideoDailyBudget $DataRoot $controls.DailyBudgetAmount.Text.Trim()
        $controls.Notice.Text = T 'BudgetSaved'
        Update-DailyBudget
    } catch { $controls.Notice.Text = T 'BudgetSaveErr' }
})
$controls.DailyBudgetOff.Add_Click({
    try {
        Set-VideoDailyBudget $DataRoot -Disable
        $controls.Notice.Text = T 'BudgetTurnedOff'
        Update-DailyBudget
    } catch { $controls.Notice.Text = T 'BudgetOffErr' }
})
$controls.RefreshSessions.Add_Click({ $controls.Notice.Text = ''; Update-Sessions })
$controls.Sessions.Add_SelectionChanged({ $controls.SelectMedia.IsEnabled = $null -ne $controls.Sessions.SelectedItem })
$controls.SelectMedia.Add_Click({
    $session = $controls.Sessions.SelectedItem
    if ($null -eq $session) { return }
    $dialog = [Microsoft.Win32.OpenFileDialog]::new()
    $dialog.Title = T 'MediaDialogTitle'
    $dialog.Filter = T 'MediaDialogFilter'
    $dialog.CheckFileExists = $true
    if ($dialog.ShowDialog($window) -ne $true) { return }
    $controls.CopyGrant.IsEnabled = $false
    $controls.Grant.Clear()
    $script:grantAllowsCloud = $false
    $allowCloud = $controls.AllowCloudASR.IsChecked -eq $true
    $controls.AllowCloudASR.IsChecked = $false
    $controls.Notice.Text = T 'MediaSaving'
    $controls.Notice.Dispatcher.Invoke([Action]{}, [Windows.Threading.DispatcherPriority]::Render)
    try {
        $controls.Grant.Text = New-VideoLocalGrant $DataRoot $session.Owner $dialog.FileName -AllowCloudASR:$allowCloud
        $script:grantAllowsCloud = $allowCloud
        $controls.CopyGrant.IsEnabled = $true
        $controls.Notice.Text = T 'MediaGranted'
    } catch { $controls.Notice.Text = T 'MediaGrantErr' }
})
$controls.CopyGrant.Add_Click({
    try {
        $prefix = if ($script:grantAllowsCloud) { T 'GrantPrefixCloud' } else { T 'GrantPrefixLocal' }
        [Windows.Clipboard]::SetText($prefix + $controls.Grant.Text)
        $controls.Notice.Text = T 'GrantCopied'
    } catch { $controls.Notice.Text = T 'ClipboardErr' }
})

$controls.TemplateImport.Add_Click({
    $dialog = [Microsoft.Win32.OpenFileDialog]::new()
    $dialog.Title = T 'TemplateDialogTitle'
    $dialog.Filter = T 'TemplateDialogFilter'
    $dialog.CheckFileExists = $true
    if ($dialog.ShowDialog($window) -ne $true) { return }
    try {
        $null = Import-VideoReportTemplate $DataRoot $dialog.FileName
        $tplAfter = Get-VideoReportTemplateState $DataRoot
        if ($tplAfter.largeTemplate) {
            $controls.Notice.Text = (T 'TemplateImportedLarge') -f ([double]$tplAfter.bytes / 1024.0)
        } else {
            $controls.Notice.Text = T 'TemplateImported'
        }
    } catch { $controls.Notice.Text = T 'TemplateImportErr' }
    finally { Update-ReportTemplate }
})
$controls.TemplateEdit.Add_Click({
    try {
        $path = Initialize-VideoReportTemplate $DataRoot
        Start-Process -FilePath $path | Out-Null
        $controls.Notice.Text = T 'TemplateOpened'
    } catch { $controls.Notice.Text = T 'TemplateOpenErr' }
    finally { Update-ReportTemplate }
})
$controls.TemplateReset.Add_Click({
    try {
        Reset-VideoReportTemplate $DataRoot
        $controls.Notice.Text = T 'TemplateResetDone'
    } catch { $controls.Notice.Text = T 'TemplateResetErr' }
    finally { Update-ReportTemplate }
})

Apply-Language
try { $controls.WorkspaceLabel.Text = Get-VideoBeijingWorkspace $DataRoot } catch {}
Update-Status
Update-DailyBudget
Update-ReportTemplate
Update-Sessions
if ($VerifyLayout) {
    if ($controls.KeyEntry -isnot [Windows.Controls.PasswordBox]) { throw 'The credential input is not masked.' }
    if ($controls.LangToggle -isnot [Windows.Controls.Button]) { throw 'The language toggle button is missing.' }
    $measureSize = [Windows.Size]::new($window.Width, $window.Height)
    $window.Content.Measure($measureSize)
    $window.Content.Arrange([Windows.Rect]::new(0, 0, $window.Width, $window.Height))
    'panel-layout-ok'
} else {
    $null = $window.ShowDialog()
}
