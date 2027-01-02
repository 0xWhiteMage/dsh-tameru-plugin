# dsh-tameru

<p align="center">
  <img src="docs/assets/hero.png" alt="Tameru (ためる): big tool outputs, kept small." width="100%"><br><br>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-v0.1.0-blue.svg" alt="Version 0.1.0"></a>
  <a href="https://github.com/deepseek-ai/deepseek-harness"><img src="https://img.shields.io/badge/Harness-0.2%2F0.3-8A2BE2.svg" alt="Tested on DeepSeek Harness 0.2.2-rc.5, 0.2.3-alpha.2 and 0.2.3-alpha.3"></a>
  <a href="https://github.com/0xWhiteMage/tameru-compaction-system"><img src="https://img.shields.io/badge/engine-tameru_1.10.0-orange.svg" alt="Tameru engine 1.10.0"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="Apache 2.0 licence"></a>
  <a href="https://x.com/0xWhiteMage"><img src="https://img.shields.io/badge/X-@0xWhiteMage-000000?logo=x&logoColor=white" alt="Follow 0xWhiteMage on X"></a>
  <a href="https://ko-fi.com/0xwhitemage"><img src="https://img.shields.io/badge/Ko--fi-support-FF5E5B?logo=ko-fi&logoColor=white" alt="Support on Ko-fi"></a>
</p>

[Tameru](https://github.com/0xWhiteMage/tameru-compaction-system) 的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：在庞大的工具输出占满上下文之前将其缩短，保留错误信息，并支持固定、保留和恢复。全程本地运行、结果确定、不额外调用模型。

> **状态：v0.1.0 Beta — 标签内置引擎 v1.10.0（`d37fd43`）；当前 `main` 跟踪后续 1.10.0 修复（具体提交见 `VENDORED_FROM`）。** v0.1.0 Beta 版本已作为 GitHub 预发布（prerelease）发布。默认使用稳定通道的既有策略（`every-step`、置信度 0.7、激活点 0.75）；`at-trigger` 因保留事实指标的守门检查未通过而只留在 Beta 通道。已用真实 Harness 包和真实网页客户端检查，但**尚未用真实模型验证**。完整说明、限制和测量口径见[英文 README](README.md)。

## 安装

需要 DeepSeek Harness **0.2.2-rc.5**、**0.2.3-alpha.2** 或 **0.2.3-alpha.3**（只接受这三个已测试版本）以及 Python 3.10+（通常使用 Harness 自带版本）：

```bash
npm install -g "github:0xWhiteMage/dsh-tameru-plugin#v0.1.0"     # 然后在 Harness 插件设置中启用
```

![在 DeepSeek Harness 中真实操作 Tameru：输入 pin 命令、更新数量、打开固定卡片和强度菜单](docs/images/real/dsh-tameru-ui.gif)

*这是在一次性 Harness 0.2.2-rc.5 网页客户端中的真实捕获。固定和强度画面只操作本地界面；下面的压缩画面由本机确定性 OpenAI 兼容 mock 模型驱动真实的 Harness `pwsh` 工具结果，并经真实插件和引擎压缩。未使用外部模型或凭据。为了让短演示适应窗口，捕获配置使用 `activation: 0.3` 和 `protectRecent: 1`，并非出厂默认值。*

## 功能

- **缩短**：超过 Harness 自身压缩触发点 75% 后，只在引擎接受且重写值得时，用查询感知摘录替换较大的旧工具结果；形似凭据的内容不会被应用。
- **读回原文**：每条被缩短的结果都有 `ref=N`；模型可用 `tameru_read_original` 读回或用 `grep` 取匹配行，你可用 `/tameru view N` 查看。
- **保留与恢复**：`/tameru keep N` 让模型持续看到完整原文；`/tameru restore N` 让它在接下来的 3 次回复中看到完整原文。
- **固定**：`/tameru pin 文字` 将你写的话逐字放在系统提示中（最多 5 条）；形似凭据的内容会被拒绝。
- **Artifact Trail**：压缩后列出涉及文件、运行命令和不同错误，帮助代理避免重复工作。
- **统一栏**：与 Hermes 插件共享图标和用词，支持中英文、明暗主题和键盘操作。
- **失败时保持原状**：引擎在隔离的 Python worker 中运行；Python 缺失、引擎超时或崩溃时，聊天内容不变。

## 限制与测量

引擎 1.10.0 的数字是回放结果，不是真实模型、账单或回答质量测量。插件自身针对引擎 1.9.0 的测量没有按 1.10.0 重做；请阅读[每次输出测量](docs/MEASURED-VS-STOCK.md)、[整会话回放](docs/REPLAY-VS-STOCK.md)和[兼容性说明](docs/COMPATIBILITY.md)。不要把这些数字理解为降低成本或提升回答质量的承诺。

## 缩短结果界面

![真实缩短结果卡片：六个被压缩的工具输出、字符缩减和 Keep 控件](docs/images/real/compaction-card.png)

![真实查看器：模型实际看到的压缩文本，包括保留的数据库错误行和原文引用编号](docs/images/real/compaction-viewer.png)

许可证：Apache-2.0。
