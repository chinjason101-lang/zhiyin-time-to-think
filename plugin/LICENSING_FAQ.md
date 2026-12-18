# Licensing FAQ / 授权常见问题

> **Disclaimer / 重要声明**：This FAQ is provided for convenience and general
> understanding only. It is **not** legal advice and does **not** modify,
> expand, or supersede the formal legal terms in [`LICENSE`](./LICENSE)
> (`SUL-1.0`) or applicable third-party licenses. In the event of any
> inconsistency, the official English text of `LICENSE` governs.
>
> 本 FAQ 仅用于帮助普通用户和开发者快速理解知音的授权意图，不构成法律意见，亦不修改、扩大或限缩 [`LICENSE`](./LICENSE)（`SUL-1.0`）及第三方开源许可证的正式法律条款。如理解有歧义，一律以英文正式条款为准。

---

## English

### 1. Is Zhiyin "Open Source" or "Source Available"?
Zhiyin's original code is **Source Available** under the **Sustainable Use License v1.0 (`SUL-1.0`)**, not an OSI-approved Open Source license. Third-party and upstream-derived modules (`plugin/upstream/*`, `plugin/audio/transcript-file.mjs`, `native/crispasr-patch/*`, `scripts/convert_fp32.py`) retain their original open-source licenses (`Apache-2.0` / `MIT`).

### 2. What is allowed for free under `SUL-1.0`?
- **Personal use, learning, research, and self-modification**: Completely free.
- **Internal business use**: Companies and teams may install and run Zhiyin internally to analyze videos, summarize meetings/lectures, or improve internal productivity—even if the company is for-profit.
- **Creator & freelancer productivity**: Content creators, bloggers, researchers, and independent professionals may use Zhiyin on their own machines to assist content production, scripting, or consulting work and earn normal business income from their outputs.
- **Consulting & dedicated client setup**: Consultants may help a client install and configure Zhiyin on the client's own machine/environment and charge for their labor, provided the client uses it within `SUL-1.0` and you are not operating a hosted multi-tenant service or reselling Zhiyin.
- **Free non-commercial forks & sharing**: You may fork, modify, and redistribute copies **free of charge for non-commercial purposes**, provided you keep all copyright/license notices and clearly mark your modifications.

### 3. What is NOT allowed without a separate commercial license?
- Repackaging, white-labeling, or selling Zhiyin (or modified versions of Zhiyin's `SUL-1.0` code) as a paid desktop app, paid plugin, or commercial product.
- Bundling or embedding Zhiyin's `SUL-1.0` code inside a commercial product sold or distributed to external customers.
- Offering Zhiyin to third parties as a paid SaaS, hosted web service, mini-program, or commercial API.
- Distributing a "free" rebranded wrapper monetized through ads, paid memberships, or commercial lead generation.

### 4. What does `SUL-1.0` NOT restrict?
- Independent clean-room implementations of similar ideas without copying Zhiyin's protected code.
- Direct use of upstream open-source projects (`dsh-video-storyboard`, `CrispASR`, `ggml`, `FireRedASR2-AED`, `FireRedVAD`) under their original Apache-2.0 / MIT licenses.

### 5. Commercial Licensing Inquiries
Zhiyin is currently in Public Beta with no commercial sales system yet. If you require a commercial license for OEM embedding, commercial redistribution, or hosted services, please contact: `<PENDING_AUTHOR_CONTACT_EMAIL>` (or open a private inquiry as directed in repository metadata).

---

## 简体中文

### 1. 知音是“传统开源”还是“源码公开（Source Available）”？
知音自研核心代码采用 **Sustainable Use License v1.0（SPDX：`SUL-1.0`）**，定位为 **源码公开（Source Available）**，而非 OSI 定义下的传统开源软件。同时，知音所复用的第三方组件及上游衍生适配文件（`plugin/upstream/*`、`plugin/audio/transcript-file.mjs`、`native/crispasr-patch/*`、`scripts/convert_fp32.py`）完整保留其原始开源许可证（`Apache-2.0` / `MIT`）。

### 2. 哪些常见使用场景是免费允许的？
- **个人免费使用、学习、研究与自用修改**：完整保留核心功能，不削减 Public Beta 能力。
- **企业内部使用**：公司和团队可以在内部部署知音，用于培训学习、资料整理、会议或竞品分析等内部业务流程，即使公司本身是营利性企业也完全允许。
- **创作者与个人提效变现**：UP 主、博主、讲师、研究者或自由职业者在本机使用知音拆解视频、整理素材、辅助创作，并借此获得正常的广告、商单、课程或内容收入，完全允许。
- **收费咨询与代部署**：服务商可帮客户在客户自有设备/环境安装、配置知音并收取合理人工服务费，但不得由服务商统一托管向外部客户提供多租户服务或转售软件本身。
- **免费非商业 Fork 与分享**：在免费且非商业目的的前提下，可 Fork、修改和分享，但必须保留 `SUL-1.0` 条款与版权声明，并在修改副本中显著标注修改说明。

### 3. 哪些行为未经另行商业许可不被允许？
- 将知音受 `SUL-1.0` 保护的代码换皮包装、去品牌化后，作为收费桌面软件、收费插件或商业产品出售。
- 将知音受 `SUL-1.0` 保护的代码打包集成进面向外部客户的商业软件中一并分发或售卖。
- 搭建对外提供的收费 SaaS、托管网页、小程序或商业 API 服务。
- 以“免费换壳”名义对外分发，但通过贴片广告、会员解锁或商业引流变现。

### 4. `SUL-1.0` 不会限制哪些合法行为？
- 不限制第三方在不抄袭知音受保护代码的前提下独立开发类似理念的产品。
- 不限制任何人直接按原始 `Apache-2.0` / `MIT` 协议获取和使用上游开源项目（`dsh-video-storyboard`、`CrispASR`、`ggml`、`FireRedASR2-AED`、`FireRedVAD` 等）。

### 5. 商业授权联系
知音当前处于公开 Beta 阶段，短期内不开展商业运营或收费系统。如确有商业分发、商业集成或托管服务授权需求，请联系：`<待作者填写正式联系邮箱>`。
