<p align="center">
  <img src="./assets/5c3bbc32e8ce45a7f67779c35912da63.png" alt="知音 · Time to Think" width="520" />
</p>

<h1 align="center">知音 · Time to Think</h1>

<p align="center">
  <strong>把时间还给自己。</strong><br/>
  不止于听见，更在于理解。<br/>
  让信息获取更快，让思考慢下来。<br/>
  让技术为生活留白。
</p>

<p align="center">
  <em>Save time.</em> &nbsp;·&nbsp; <em>It's time to think.</em>
</p>

<p align="center">
  <a href="./README.md">English</a> &nbsp;|&nbsp;
  <a href="./docs/FIRST_RUN.zh-CN.md">新手指南</a> &nbsp;|&nbsp;
  <a href="./AGENTS.md">AI Agent 安装</a> &nbsp;|&nbsp;
  <a href="./docs/QUICKSTART.md">手动安装</a> &nbsp;|&nbsp;
  <a href="./docs/LOCAL_ASR.md">可选本地 ASR</a> &nbsp;|&nbsp;
  <a href="./docs/PRIVACY_AND_COST.md">隐私与费用</a> &nbsp;|&nbsp;
  <a href="./docs/KNOWN_LIMITS.md">已知限制</a> &nbsp;|&nbsp;
  <a href="https://github.com/chinjason101-lang/zhiyin-time-to-think/releases/tag/v1.0.0-beta.1">版本下载</a> &nbsp;|&nbsp;
  <a href="https://github.com/chinjason101-lang/zhiyin-time-to-think/issues">问题反馈</a>
</p>

---

## 第一次使用

在已能正常聊天的 DSH NEXT Desktop 里发送下面这句话。

> 请帮我安装知音 https://github.com/chinjason101-lang/zhiyin-time-to-think 。先按根目录 AGENTS.md 检查环境，安装已发布的固定版本，再打开本机设置。

选择云端转写时，请在设置面板填写百炼北京业务空间、专用 Key 和每日预算。选择本地转写时，请让 Agent 先检查硬件，再安装可选模型。**不要把密钥发到聊天里。**

[跟着面板按钮完成首次配置与视频试用](docs/FIRST_RUN.zh-CN.md) · [安装与修复](docs/QUICKSTART.md) · [本地 ASR](docs/LOCAL_ASR.md)

## 为什么做知音？

常见视频理解流程往往在尚未定位重点前就对整条视频密集抽帧，既容易增加不必要的多模态 Token 开销，也可能遗漏口播细节。

**知音 · Time to Think**（插件包名：`dsh-video-v2`，公开 Beta：`v1.0.0-beta.1`）面向 **DSH NEXT Desktop（Windows x64）**，坚持 **“音频优先、按需看图、证据可溯源”**：

- **音频优先 + 字幕智能复用**：优先复用内嵌字幕与已验证 L0 缓存；默认走**云端 ASR**（当前已验证并推荐的服务商：**阿里云百炼北京**，体验稳定且成本较低），并支持独立可选安装**本地离线 ASR（CrispASR + FireRedASR2-AED FP32 + FireRedVAD）**。
- **时间轴可溯源的 L0 证据体系**：提供 `video_locate`、`video_subtitles`、`video_storyboard`、`video_zoom`、`video_probe`、`video_report` 等 9 个工具，所有引用与画面均锚定到精确秒数。
- **按需视觉取证与四级隐私边界**：仅在问题确实需要阅读 PPT、图表或屏幕文字时才触发抽帧；严格区分“仅口播”、“禁止取图”、“禁止图片外发（仍可本地抽帧核验）”和“全程本地”。
- **内建安全与费用护栏**：支持**公网直连**与可选本机代理，具备 IPv4/IPv6 双栈 SSRF 防护、DNS Pinning 防重绑定与强制 TLS 1.2+ 校验；API Key 经 Windows DPAPI 保护；日常云端 ASR 带北京时间自然日预算上限与 SQLite 防重发账本。
- **宿主内独立插件**：仅依赖 **DSH NEXT Desktop** 宿主即可运行，无需任何外部记忆库、个人人格插件或历史缓存。

---

## 公开 Beta 支持范围

| 维度 | `v1.0.0-beta.1` 实际状态 |
| :--- | :--- |
| **适配宿主** | DSH NEXT Desktop（**已在 `2.0.24-next` 验证**；尚未验证的未来宿主版本不做兼容性承诺） |
| **操作系统** | Windows x64 *（ARM64 等非 x64 平台在 `v1.0.0-beta.1` 尚未验收）* |
| **默认语音转写** | **默认采用云端 ASR**，用户配置有效凭据与每日预算后即可使用（当前已支持并推荐**阿里云百炼北京**；知音不与单一云服务商长期绑定） |
| **本地离线转写** | **独立可选增强**（CrispASR + FireRedASR2-AED FP32 + FireRedVAD；需约 9 GiB 可用物理内存及用户自行下载 Apache-2.0 权重） |
| **支持媒体源** | 显式授权的本地音视频（≤ 1 GiB）、**B 站（Bilibili）**、**YouTube**（**默认匿名访问，无需 Cookie**；Cookie 仅作必要时手动导入的高级选项，绝不自动读取浏览器 Cookie）。*抖音默认关闭（实验性，不纳入首发支持范围）。* |
| **网络模式** | 默认**公网直连**；支持在 `config.json` 中可选开启本机回环代理 |
| **手机 AA / Remote 桥** | **实验性 / 宿主哈希锁定**：宿主版本不匹配时自动安全降级；真实手机端联合验收已延期，**不**宣称为已验收通过 |

---

## 快速上手（AI Agent 辅助安装或手动安装）

### 方式一：AI Agent 辅助安装（推荐入口）

将下面这段提示词直接复制发给**具备本机 Windows 执行能力**的 AI Agent（完整安装与安全规范见 [`AGENTS.md`](./AGENTS.md)）：

```text
请阅读知音的官方 GitHub 仓库（https://github.com/chinjason101-lang/zhiyin-time-to-think）及 AGENTS.md，先检查我的 Windows 与 DSH NEXT 环境，并在获得我的明确授权后协助我安装知音。
```

> **重要前提（须同时满足以下三项，并非任意 AI 客户端均可直接安装或运行知音）**：
> 1. **能理解安装文档 ≠ 能自动执行安装**：仅支持网页问答或只读沙箱的 AI 客户端无法替你执行本机安装，只能提供手动命令参考。
> 2. **具备经你授权的本机操作能力**：AI Agent 须具备受控的本机 Windows 终端与文件操作能力，且不会擅自修改系统代理/DNS/安全策略或索要你的私人凭据。
> 3. **目标宿主环境实际兼容**：`v1.0.0-beta.1` 当前仅支持 **Windows x64 + DSH NEXT Desktop（已在 `2.0.24-next` 验证）**。
>
> *版本说明：当前发布版本为 Public Beta（`v1.0.0-beta.1`，预发布版）。请在安装前查阅 [已知限制](./docs/KNOWN_LIMITS.md)；切勿在聊天或公开 Issue 中发送 API Key、Cookie 或未脱敏的诊断输出。*

### 方式二：手动快速上手（默认云端 ASR 路径）

详细步骤（含阿里云百炼 API Key、北京业务空间标识与预算配置说明）见 [`docs/QUICKSTART.md`](./docs/QUICKSTART.md)。全部脚本默认自动探测 `DSH_HOME`（仅当存在多个 DSH 数据目录时才需显式传入 `-DshHome`）。

1. **准备基础依赖（Windows x64）**：
   - 安装 **DSH NEXT Desktop**（已在 `2.0.24-next` 验证）并**至少首次启动一次**以初始化数据目录（`profiles\desktop\package.json`）
   - **Node.js**（须支持无额外启动参数导入 `node:sqlite`；Node 22 系列建议 `>= 22.13`，以 `scripts/doctor.ps1` 实测为准）
   - **FFmpeg / FFprobe**：`winget install Gyan.FFmpeg`
   - **yt-dlp**：`winget install yt-dlp.yt-dlp`
   - **PowerShell 7（`pwsh.exe`）**：`winget install Microsoft.PowerShell`（用于 DPAPI 加密保存云端 ASR 凭据与本机设置面板；缺失时插件安全降级不崩溃）
   - *（说明：**Git** 仅在使用下方 `git clone` 获取源码或安装可选本地 ASR 时需要；采用源码 ZIP 下载方式无需安装 Git。）*
2. **获取完整官方源码并进入仓库根目录** *（固定版本标签 `v1.0.0-beta.1`）*：
   - **使用 Git 克隆固定版本**：
     ```powershell
     git clone --branch v1.0.0-beta.1 --depth 1 https://github.com/chinjason101-lang/zhiyin-time-to-think.git "$env:LOCALAPPDATA\Zhiyin-Source"
     cd "$env:LOCALAPPDATA\Zhiyin-Source"
     ```
   - **不使用 Git（下载源码 ZIP）**：从官方 GitHub 仓库的 `v1.0.0-beta.1` Release / Tag 页面下载源码 ZIP，解压到 `DSH_HOME` 之外的干净目录，并在终端 `cd` 进入解压后的仓库根目录。
3. **运行本机环境自检**（纯本机只读诊断，无需付费模型调用）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
   ```
   *（先首次启动一次 DSH NEXT 初始化数据目录后，如需配置便携工具 `bins` 或可选本机回环代理，建议在首次加载知音插件前写入 `<DSH_HOME>\video-v2\config.json`；若在插件已加载后修改，需重启 DSH NEXT 生效。提前说明：如已安装较早注册的 `dsh-video-storyboard`，知音的 `cordis.patch.yml` 会请求禁用它以避免工具冲突。）*
4. **持久安装插件。** 先完全退出 DSH NEXT Desktop。脚本先检查版本方向和路径冲突，再校验事务专属暂存副本，整体移入空缺的目标位置。请保留完整仓库，含 `scripts/lib/Deployment.cs`。PowerShell 通过 `Add-Type` 在本机编译这个 Windows 辅助程序。官方 CLI 更新锁文件，离线回退保持原锁状态。

   如果安装中止，保留事务目录、暂存目录、版本目录和异常链接，按[恢复说明](docs/QUICKSTART.md#transaction-recovery)核对后再重试。选择 DSH 原生 `install_bundle` 时，先运行 `doctor.ps1`，确认正在运行的宿主就是目标实例，再选择 `<repo>\plugin`。
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/install.ps1
   ```
5. **启动 DSH NEXT Desktop 并校验真实加载**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/doctor.ps1
   ```
6. **打开本机设置面板**（默认中文，右上角可切换英文并自动记住选择；云端凭据与每日预算动态生效，无需重启 DSH NEXT；多实例环境请显式传入 `-DshHome "<chosen>"`，面板顶部会显示当前操作目标）：
   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts/open-settings.ps1
   ```
   *（原生 `install_bundle` 安装后也可运行 `<DSH_HOME>\profiles\desktop\node_modules\dsh-video-v2\scripts\open-settings.ps1 -DshHome "<chosen>"`。）*
7. **开始使用**：
   - **B 站 / YouTube**：在任意普通工作区会话发送公开视频链接（默认匿名访问，无需 Cookie）即可分析。
   - **本地音视频（≤ 1 GiB）**：先打开目标 DSH 会话 → 在设置面板点击**刷新会话**并选择该目标会话 → 由你决定是否允许该文件音频发送至已启用的云端 ASR（可能产生服务商费用）：需要时**先勾选单文件云端授权**，不同意则保持关闭（未勾选且无可用本地 ASR 时任务无法转写，漏选须重新生成）→ 点击**选择媒体** → 点击**复制请求**并粘贴发回**原目标会话**（授权仅绑定该单一会话，不可跨会话通用）。

升级与卸载：
- 升级：`powershell -ExecutionPolicy Bypass -File scripts/upgrade.ps1`
- 卸载（默认保留用户凭据与本地 ASR 模型；加 `-PurgeData` 彻底清理）：`powershell -ExecutionPolicy Bypass -File scripts/uninstall.ps1`

---

## 版本下载、常见问题与问题反馈

- **版本下载（`v1.0.0-beta.1` · Pre-release）**：前往 [GitHub Release 页面](https://github.com/chinjason101-lang/zhiyin-time-to-think/releases/tag/v1.0.0-beta.1) 查看版本说明，并按需下载可选的 Windows x64 本地 ASR 原生组件包（`zhiyin-local-asr-win-x64-v1.0.0-beta.1.zip`）与 [`SHA256SUMS.txt`](https://github.com/chinjason101-lang/zhiyin-time-to-think/releases/download/v1.0.0-beta.1/SHA256SUMS.txt) *（仅使用云端 ASR 时无需下载）*。完整变更记录见 [`CHANGELOG.md`](./CHANGELOG.md)。
- **首次使用、常见问题与排障入口**：
  - 首次上手与常见故障排查（看不到工具、视频无法读取、代理配置、本地转写暂停、费用核对）：[`docs/FIRST_RUN.zh-CN.md`](./docs/FIRST_RUN.zh-CN.md)
  - 手动安装、升级、同版修复与事务恢复：[`docs/QUICKSTART.md`](./docs/QUICKSTART.md)
  - 本地离线 ASR 硬件要求、安装与校验：[`docs/LOCAL_ASR.md`](./docs/LOCAL_ASR.md)
  - 隐私边界、费用估价与核价说明：[`docs/PRIVACY_AND_COST.md`](./docs/PRIVACY_AND_COST.md)
  - 系统架构与已知限制：[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) · [`docs/KNOWN_LIMITS.md`](./docs/KNOWN_LIMITS.md)
- **问题反馈、安全漏洞与贡献**：
  - Bug 反馈与功能建议请前往 [GitHub Issues](https://github.com/chinjason101-lang/zhiyin-time-to-think/issues)（无需签署 CLA；提交日志前请务必脱敏，禁止附带密钥、Cookie 或个人路径）。
  - 疑似安全漏洞请按 [`SECURITY.md`](./SECURITY.md) 私密上报，切勿公开提交 Issue。
  - 代码与文档贡献规则请见 [`CONTRIBUTING.md`](./CONTRIBUTING.md) 与 [`LICENSING_FAQ.md`](./LICENSING_FAQ.md)。

---

## 授权说明（源码公开 · Source Available）

> **重要说明**：知音自研核心代码采用 **Sustainable Use License v1.0（SPDX：`SUL-1.0`）**，属于 **源码公开（Source Available）**，而非 OSI 定义下的传统开源软件。

- **免费允许**：个人使用、学习研究、自用修改、企业内部使用、创作者/职场人士利用知音提效并获得正常业务收入、以及免费且非商业目的的 Fork 与分享。
- **需要另行商业授权**：未经授权将受 `SUL-1.0` 保护的代码换皮出售、做成收费插件/商业桌面产品、打包嵌入商业产品对外销售、广告引流换壳、或提供收费托管 SaaS 服务。
- **完整保留上游开源权利**：`plugin/upstream/*`（18 文件）与 `plugin/audio/transcript-file.mjs` 继续遵循 **Apache-2.0**；`native/crispasr-patch/*` 与 `scripts/convert_fp32.py` 继续遵循 **MIT**；LLVM-MinGW 运行库遵循 **Apache-2.0 WITH LLVM-exception**。
- **品牌与 Logo**：产品名称“知音 · Time to Think”及 `assets/` 视觉资产保留所有权利（All Rights Reserved）。
- 详见 [`LICENSE`](./LICENSE)、[`LICENSING_FAQ.md`](./LICENSING_FAQ.md)、[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) 与 [`CONTRIBUTING.md`](./CONTRIBUTING.md)（普通 Issue 与反馈无需签署 CLA；实质性 PR 遵循 Harmony CLA v1.0 Option Five）。

---

## 版权声明

版权所有 © 2026 chinjason101-lang。
