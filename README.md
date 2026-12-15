<p align="center"><img src="assets/brand/text-inline.png" width="320" alt="SuperOne"></p>

<h1 align="center">SuperOne · Personal Edition</h1>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <a href="CHANGELOG.md#personal">更新记录 / Changes</a> · <a href="https://github.com/WHQ25/super-one">Upstream</a>
</p>

<p align="center">
  <a href="https://github.com/Mickey0227/super-one/tree/personal"><img src="https://img.shields.io/badge/branch-personal-206754" alt="personal"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1-475569" alt="BUSL-1.1"></a>
</p>

**把同一个项目里的 Codex 和 DeepSeek 会话拉进一个群。** 例如，发布前让 Codex 核对改动，再让 DeepSeek 根据讨论补一份测试清单。你可以回到各自的会话继续追问。

这是 [Mickey0227](https://github.com/Mickey0227) 基于 [SuperOne](https://github.com/WHQ25/super-one) 维护的个人分支。上游提供多 Agent 桌面工作台，个人版主要改进项目群协作和会话管理。[查看上游中文版介绍](README.zh-CN.md)

![项目群里并列显示 Codex 和 DeepSeek，用户正在请 Codex 核对发布清单](docs/assets/personal/group.png)

## 组建第一个项目群

1. 打开本地项目，新建项目群聊，取名为“发布准备”。
2. 在「已有会话」里搜索并勾选成员。切换搜索词后，右侧的已选成员会保留。要从外部工具找会话，点「导入原生会话」并选择对应工具。
3. 调整成员顺序，选择串行或并行，设置 Agent 轮次上限后保存。需要先后交接任务时选串行。
4. 试着发送 `@codex 请核对这次发布的改动，列出需要回归测试的部分`。请用群里实际显示的成员名。

![搜索 Codex 时，右侧仍保留之前选中的 DeepSeek 和 Codex 会话](docs/assets/personal/members.png)

## 个人版改了什么

以下对比以分叉时的 [上游提交 9e6c820f9](https://github.com/WHQ25/super-one/tree/9e6c820f9) 为准。上游后续版本可能也已包含部分改进。

| 场景 | 上游基础 | personal 的改动 |
| --- | --- | --- |
| 项目协作 | 项目、独立会话和机器人群聊 | 把项目会话作为群成员，可搜索、多选、排序和导入支持的原生会话 |
| 机器人群聊 | 按成员列表匹配提及 | 按首次出现的顺序通知明确 @ 的成员，重复提及只算一次。@all 沿用成员顺序，回复可能并行 |
| 切换群聊 | 富文本输入框 | 按群在本地保存草稿与提及，发送失败可重试，成功后清除已发草稿 |
| 浏览器与设备 | 画中画预览 | 展开时为窗口控件留出空间，避免遮挡预览 |
| 工具接入 | Codex、DeepSeek 和 Antigravity | 管理 Codex 空闲连接，跟踪 DeepSeek 路由和推理选项，支持共享 Antigravity 会话目录 |

<details>
<summary>查看设备画中画顶部控件</summary>

![预览窗口上方独立的控件栏](docs/assets/personal/control.png)

橙色区域是演示组件的设备占位画面。

</details>

以上截图来自桌面端 Storybook，使用演示数据。原生会话能否导入取决于对应工具的配置和登录状态。

## 从源码运行

准备好 [Git](https://git-scm.com/)、[Bun 1.4.5](https://bun.sh/) 和 [Node.js 20 或更高版本](https://nodejs.org/)。要体验个人版，请使用下面的分支。上游安装包对应上游代码。

```sh
git clone --branch personal https://github.com/Mickey0227/super-one.git
cd super-one
bun install
bun run dev
```

首次安装会下载 Electron 并构建原生模块。启动后，请登录你打算使用的 Agent。群聊草稿保存在本机，不跨设备同步。

## 后续计划与上游贡献

接下来计划验证应用重启后的原生会话归组，并补充 Windows 下的画中画窗口测试。

已向上游提交三份独立 PR，审核与合并进度以 GitHub 为准。

[Mentions #492](https://github.com/WHQ25/super-one/pull/492) · [Picture-in-picture #493](https://github.com/WHQ25/super-one/pull/493) · [Room drafts #494](https://github.com/WHQ25/super-one/pull/494)

## 致谢与许可

感谢 Hangqi Wu 和所有 [SuperOne 贡献者](https://github.com/WHQ25/super-one/graphs/contributors)。SuperOne © 2026 Hangqi Wu。本分支沿用 [Business Source License 1.1](LICENSE)。许可允许个人、教育及其他非商业生产用途。商业生产使用需另行取得许可，具体条款和变更日期见许可证原文。
