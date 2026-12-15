<p align="center"><img src="assets/brand/text-inline.png" width="320" alt="SuperOne"></p>

<h1 align="center">SuperOne · Personal Edition</h1>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <a href="CHANGELOG.md#personal">更新记录 / Changes</a> · <a href="https://github.com/WHQ25/super-one">Upstream</a>
</p>

<p align="center">
  <a href="https://github.com/Mickey0227/super-one/tree/personal"><img src="https://img.shields.io/badge/branch-personal-206754" alt="personal"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1-475569" alt="BUSL-1.1"></a>
</p>

**Bring Codex and DeepSeek sessions from one project into a shared conversation.** Before a release, ask Codex to review the changes, then have DeepSeek turn the discussion into a test checklist. Open either session to follow up individually.

This is [Mickey0227’s](https://github.com/Mickey0227) personal fork of [SuperOne](https://github.com/WHQ25/super-one). The [upstream desktop app](README.upstream.md) brings multiple agents together. This branch focuses on project groups and session management.

![A release planning group with Codex and DeepSeek](docs/assets/personal/group.png)

## Set up a project group

1. Open a local project and create a group called “Release Planning”.
2. Search existing sessions and check the ones you want. Your selections stay on the right when the search changes. To find external sessions, choose native session import and select a supported tool.
3. Arrange the members, choose serial or parallel execution, set the agent turn limit and save. Use serial execution for handoffs.
4. Try `@codex Review the release changes and list the regression checks`, using the actual handle in your group.

![Filtering for Codex keeps both selected sessions on the right](docs/assets/personal/members.png)

## What changed

The comparison uses [upstream commit 9e6c820f9](https://github.com/WHQ25/super-one/tree/9e6c820f9) as the baseline. Later upstream versions may include similar changes.

| Area | Upstream baseline | Changes on personal |
| --- | --- | --- |
| Collaboration | Projects, sessions and bot rooms | Group project sessions, search, select multiple members, reorder them and import supported native sessions |
| Bot room mentions | Roster order | Notify explicitly mentioned members once in first appearance order. @all keeps roster order. Replies can still run concurrently |
| Room composer | Rich text input | Keep local drafts and mentions per room, retain failed sends and clear sent drafts on success |
| Browser and device previews | Picture-in-picture | Reserve space for window controls in expanded previews |
| Agent integrations | Codex, DeepSeek and Antigravity | Manage idle Codex connections, track DeepSeek routes and reasoning options, and support shared Antigravity session directories |

<details>
<summary>Expanded device preview controls</summary>

![Window controls above a simulated device display](docs/assets/personal/control.png)

The orange block stands in for the device display.

</details>

Screenshots use desktop Storybook fixtures. Native session availability depends on local configuration and sign-in.

## Run from source

Install [Git](https://git-scm.com/), [Bun 1.4.5](https://bun.sh/) and [Node.js 20+](https://nodejs.org/). Upstream installers ship upstream code. To try this fork, run the following commands.

```sh
git clone --branch personal https://github.com/Mickey0227/super-one.git
cd super-one
bun install
bun run dev
```

Installation downloads Electron and builds native modules. Sign in to the agents you want to use. Room drafts stay on this device.

## Roadmap and contributions

Planned checks cover native session grouping after restart and expanded preview controls on Windows.

Follow the individual pull requests for review and merge status.

[Mentions #492](https://github.com/WHQ25/super-one/pull/492) · [Picture-in-picture #493](https://github.com/WHQ25/super-one/pull/493) · [Room drafts #494](https://github.com/WHQ25/super-one/pull/494)

## Credits and license

Thanks to Hangqi Wu and the [SuperOne contributors](https://github.com/WHQ25/super-one/graphs/contributors). SuperOne © 2026 Hangqi Wu. This fork retains the [Business Source License 1.1](LICENSE). Personal, educational and other non-commercial production use is permitted. Commercial production use requires a separate license. See the license for full terms and the change date.
