<p align="center">
  <a href="https://huiyan.space/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="assets/huiyan-card-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="assets/huiyan-card-light.svg" />
      <img alt="AI 订阅与商城（huiyan.space）" src="assets/huiyan-card-light.svg" width="100%" />
    </picture>
  </a>
</p>

# agy for Codex

让 Codex 通过本地插件或 stdio MCP 调用本机 Antigravity CLI（`agy`）做分析、编码和代码审核。任务在指定目录中执行，Codex 断开后仍可用 `taskId` 查询或取消。

**2.1.3 · Codex 插件与本地 stdio MCP · 结果协议 `schemaVersion: 3`**

[快速开始](#快速开始) · [下载插件包](https://github.com/2061863797/agy-for-codex/releases) · [Windows 插件安装](plugin/README.md) · [调用示例](#使用示例) · [模型与配置](#配置) · [常见问题](#常见问题) · [更新](#更新)

- **模型和推理强度**默认跟随本机 agy。可单独指定其中一项，也可为不同任务选择不同组合。
- **普通任务默认自动审批**，agy 可以执行命令和改写文件。审核代码时建议用 `antigravity_ask` 并传 `read_only: true`。[只读模式](#安全与运行边界)会限制工具使用，无法提供系统级写保护。
- **验收由 Codex 负责**。MCP 管理进程、进度和结果，失败或取消时保留已有改动。Codex 仍需核对差异并运行测试。
- **平滑兼容**：仓库、包名、插件名与本地市场名已统一为 `agy-for-codex`；为保留既有配置、历史会话与调用习惯，MCP 工具名（`antigravity_*`）、环境变量（`AGY_PATH` / `ANTIGRAVITY_*`）、状态目录（`~/.gemini/antigravity-mcp-*`）及只读守卫目录（`antigravity-mcp-readonly`）保持不变。

服务使用 agy 自己的登录状态，不直接调用 Gemini API，也不保存账号凭据。升级前请先结束正在运行的任务。

## 提供的工具

| 工具 | 用途 |
| --- | --- |
| `antigravity_ask` | 问答、分析、调研、代码审核 |
| `antigravity_code` | 在指定目录完成编码 |
| `antigravity_status` | 传 `task_id` 查询进度和结果，传 `{}` 查询 agy 原生额度 |
| `antigravity_cancel_task` | 停止任务及其所有子进程，保留已有文件改动。若执行已完成但收尾失败，则重试收尾并返回原执行结果 |

## 快速开始

在 Windows 上使用 Codex 时，可直接从 [GitHub Releases](https://github.com/2061863797/agy-for-codex/releases) 下载最新插件 ZIP，按[插件说明](plugin/README.md)一键安装。如需从源码手动接入 Codex，按以下步骤操作。同一台机器上的 Codex 只需保留一种接入方式。

### 1. 准备环境

- Node.js 20 或更高版本。
- agy CLI 1.1.15 或更高版本，已按 [官方文档](https://antigravity.google/docs/cli/headless/) 安装并登录。

```powershell
node --version
agy --version
```

本服务不负责安装 agy，也不代替登录。

### 2. 下载并构建

```powershell
git clone https://github.com/2061863797/agy-for-codex.git
cd agy-for-codex
npm ci
npm run build
```

构建产物是 `dist/index.js`，由 Codex 按需启动。不需要全局安装，也不要用 `npm start` 常驻运行。

### 3. 自检

```powershell
node dist/index.js --doctor
```

输出 JSON。有失败项时退出码为 1，否则为 0。自检会检查 `agy --version`，守卫已安装且文件校验通过时还会查询 `agy plugin list --json`。自检不调用模型、不创建任务，也不会安装或修复插件。

| 检查项 | 内容 |
| --- | --- |
| `agy` | 能否找到 agy，版本是否满足最低要求 |
| `readonlyGuard` | 核对守卫文件、插件路径、启用状态和钩子。首次只读任务前可能为 `not_installed`，CLI 无法列出插件时为 `unknown`，这两种情况会标为跳过。实际钩子执行情况由只读任务核对 |
| `config` | 显示配置路径、文件是否存在、MCP 的默认模型、推理强度和自动审批设置。模型或强度为 `null` 表示 MCP 未固定该项 |
| `stateDir` | 状态目录能否写入并支持原子硬链接 |
| `powershell` | 仅 Windows：语言模式是否为 `FullLanguage`（受限模式下无法启动任务；冷启动超时时会自动重试一次） |

如果 Codex 配置里设置了环境变量（如 `AGY_PATH`），自检时也要带上同样的变量，结果才有参考价值。

### 4. 接入 Codex（`config.toml` 手动接入）

在 Codex 的 `config.toml` 中注册本地 stdio MCP 服务，将路径替换为你的 `dist/index.js` **绝对路径**：

```toml
[mcp_servers.agy-for-codex]
command = "node"
args = ["C:/Projects/agy-for-codex/dist/index.js"]
```

重新连接 MCP，确认 Codex 能看到四个 `antigravity_*` 工具。如果找不到 agy，在服务环境变量 `AGY_PATH` 中填写可执行文件的绝对路径。需要指定模型时见[配置](#配置)。

### 另一种方式：Codex 插件（Windows）

插件包自带运行时、依赖和协作 Skill，不需要保留源码仓库。在仓库目录生成插件包（使用纯 Node UTF-8 ZIP 打包，并在排他锁内对已有同版本产物执行双向条目与 CRC32 内容核验、单文件原子非覆盖发布及失败回滚保护）：

```powershell
npm run package:plugin
```

产物在 `release/` 下（`agy-for-codex-plugin-2.1.3.zip`）。把 ZIP 解压到长期保留的目录，然后在解压目录中运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会为本机 Codex 注册本地插件市场并安装 `agy-for-codex`。参数、升级和卸载方法见[插件说明](plugin/README.md)。插件自带[协作 Skill](plugin/skills/antigravity-delegation/SKILL.md)，在对话中明确要求 Codex 委派给 agy 后才会调用。

## 使用示例

下面的调用由 Codex 提交。请把 `C:/Projects/example` 换成已存在的工作目录，把 `task_example` 和 `conversation_example` 分别换成实际返回的 `taskId` 和 `conversationId`。

### 分析或审核

```json
{
  "name": "antigravity_ask",
  "arguments": {
    "prompt": "审核保存流程，说明问题的触发条件、调用路径和复现方法。",
    "workspace_dir": "C:/Projects/example",
    "read_only": true,
    "timeout_minutes": 0.75
  }
}
```

示例只允许 agy 使用原生读取、搜索和进度工具。`timeout_minutes: 0.75` 表示同步等 45 秒。若到时任务仍在执行，保留返回的 `taskId`，按下文[等待结果](#等待结果)继续查询。若要限制任务本身的总时长，使用 `execution_timeout_minutes`。

### 后台编码

```json
{
  "name": "antigravity_code",
  "arguments": {
    "prompt": "修复 src/sum.ts 的输入校验，只改相关文件，不安装依赖。完成后说明改动和未验证范围。",
    "workspace_dir": "C:/Projects/example",
    "async_mode": true
  }
}
```

返回结果里有 `taskId`，之后用它查询或取消。

### 等待结果

MCP 在任务完成时**不会**主动通知 Codex。需要结果时：

```json
{
  "name": "antigravity_status",
  "arguments": { "task_id": "task_example", "wait_for": "terminal", "wait_ms": 50000, "view": "summary" }
}
```

`wait_for` 决定什么时候提前返回：

| 值 | 提前返回的时机 | 适合 |
| --- | --- | --- |
| `terminal` | 任务结束，或出现需要处理的错误 | 等结果；普通工具调用不会打断等待 |
| `progress` | 上面两种情况，或阶段变化、每多读 10 个文件、每多跑 5 条命令 | 想看粗粒度进度 |
| `revision`（默认，兼容旧用法） | 配合 `after_revision`，记录有任何变化 | 逐事件观察；agy 每读一个文件就会返回，不适合长时间等待 |

仍在运行时，`progress` 汇总已读文件数、命令数、工具调用数、耗时和阶段，`progressRevision` 标记进度变化。用同一个 `taskId` 再查即可，结束时会返回完整结果。示例每次最多等 50 秒，请让等待时间短于 Codex 单次工具调用的超时限制（`tool_timeout_sec`）。

Windows 上如果无法确认进程身份，`managedProcess` 会显示 `UNKNOWN`。即使进度没有变化，摘要也会保留进度和可用的 `identityDiagnostic`，区分 worker 与子进程，标明缺少创建时间或探测失败原因。此时请继续查询原任务。

### 取消

```json
{ "name": "antigravity_cancel_task", "arguments": { "task_id": "task_example" } }
```

### 续接会话

```json
{
  "name": "antigravity_code",
  "arguments": {
    "prompt": "基于现有成果完成剩余输入校验，不重复已完成的修改。",
    "workspace_dir": "C:/Projects/example",
    "conversation_id": "conversation_example"
  }
}
```

`taskId` 用于查询或取消一次执行，`conversationId` 用于续接对话。续接前先确认旧任务已停止，并使用原来的工作目录。模型和推理强度可以继承，审批设置、只读选项和执行模式每次单独决定。续接只读审核时仍需调用 `antigravity_ask` 并传 `read_only: true`。

### 查询额度

```json
{ "name": "antigravity_status", "arguments": {} }
```

返回各模型组的剩余比例（`remaining_fraction`）或剩余次数（`remaining_amount`）和重置时间。比例低至 10% 或剩余次数为 0 时会提示。两项均缺失或查询失败时额度未知。不启动模型，也不创建任务。

任务失败时优先看 agy 的正式错误。单独的 HTTP 429 或每分钟限流不会被判为额度耗尽。只有正式错误缺少明确判断依据时，才参考标准错误输出中最后一条相关诊断。

## 参数

`antigravity_ask` 和 `antigravity_code` 必填 `prompt`（最多 24,000 字符），以及 `workspace_dir`（已存在目录的绝对路径）。

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `context` | 无 | 补充上下文，最多 20,000 字符 |
| `model` | 跟随 agy，可由会话或配置覆盖 | 指定的模型不可用时直接失败，不自动替换 |
| `effort` | 跟随 agy，可由会话或配置覆盖 | `low` / `medium` / `high` / `xhigh` / `max` |
| `cli_mode` | `accept-edits` | 需要规划流程时传 `plan` |
| `auto_approve` | 取 `defaultAutoApprove`，缺省为 `true` | 自动批准命令和文件写入，传 `false` 时遵循本机 agy 的权限配置 |
| `read_only` | `false` | 仅 `antigravity_ask`：只允许原生读取、搜索及进度工具；终端和编辑不可用 |
| `async_mode` | `false` | `true` 时立即返回 `taskId`，之后按 ID 查询 |
| `timeout_minutes` | 不限 | 只限制同步等待时长；到期返回 `taskId`，任务继续运行。建议设为略小于 Codex 工具超时（`tool_timeout_sec`） |
| `execution_timeout_minutes` | 不限 | 限制任务本身的执行时长；到期停止任务 |
| `conversation_id` | 无 | 续接已有会话 |
| `debug_log` | `false` | 保存最多 5 MiB 原始输出，用于排错 |

两个时长参数的范围都是大于 0 分钟、不超过 1440 分钟。Windows 上，转义后的整条命令行不能超过 30,000 字符。

**同步还是异步？** 只等结果时用同步并设置 `timeout_minutes`。还有其他工作要并行处理时用异步。收到 `RUNNING` 后用 `wait_for: "terminal"` 等待，避免频繁轮询。Codex 请求超时后，先查原任务，避免重复提交。

## 配置

### 模型和推理强度

仓库自带的 [config.json](config.json) 是 `{}`。直接使用时，**新会话默认跟随本机 agy**。MCP 分别为 `model` 和 `effort` 取值，每一项都按下表从上往下取第一个已设置的值。

| 优先级 | 来源 | 模型 | 推理强度 |
| --- | --- | --- | --- |
| 1 | 本次工具调用 | `model` | `effort` |
| 2 | 通过 `conversation_id` 续接的会话 | 已保存的模型 | 已保存的强度 |
| 3 | MCP 配置文件 | `defaultModel` | `defaultEffort` |
| 4 | 本机 agy | 省略 `--model` | 省略 `--effort` |

例如，只配置 `{"defaultEffort":"high"}` 时，新会话仍然由 agy 选模型。若某个旧会话保存了 `high`，把本机默认值改成 `xhigh` 后，续接该会话仍会使用 `high`。想在这次续接中改用新强度，可显式传 `"effort": "xhigh"`。

### 仅在本机指定 Helium xHigh

先用 `agy models` 确认账号可用的模型和强度。下面以 Helium xHigh 为例，模型名和强度分开填写。把这段 JSON 保存到仓库和插件目录之外，例如 `C:\Tools\agy-for-codex\config.json`。

```json
{
  "defaultModel": "gemini-helium",
  "defaultEffort": "xhigh"
}
```

将 MCP 服务的 `ANTIGRAVITY_CONFIG_PATH` 设为该文件的绝对路径。使用上面的 Codex 手动接入示例时，在 `config.toml` 加入这一段：

```toml
[mcp_servers.agy-for-codex.env]
ANTIGRAVITY_CONFIG_PATH = "C:/Tools/agy-for-codex/config.json"
```

使用 Windows Codex 插件时见[插件配置](plugin/README.md#模型和推理强度)。指定的文件须存在且包含有效的 JSON 对象。外部配置会替代随包配置，两个文件不会合并。

### 检查配置是否生效

1. 保存后重新连接 MCP。若修改了系统或用户环境变量，先重启 Codex。运行中的任务保留提交时的设置。
2. 在与 Codex 相同的环境下运行 `node dist/index.js --doctor`。检查 `config` 项中 `detail` 下的 `path`、`defaultModel` 和 `defaultEffort`。自检不会调用模型，模型能否使用取决于当前 agy 账号。
3. 用新会话验证，省略 `conversation_id`、`model` 和 `effort`。任务结果中的 `null` 表示对应参数交给 agy 选择。

要恢复跟随 agy，删除相应字段。若没有其他偏好，保留 `{}` 即可。`defaultAutoApprove` 独立控制审批，未配置时为 `true`，仅在本次调用未传 `auto_approve` 时生效。

### 环境变量

| 变量 | 作用 |
| --- | --- |
| `AGY_PATH` | agy 可执行文件的路径；不设置时依次查找 PATH 和 Windows 默认安装目录 |
| `ANTIGRAVITY_CONFIG_PATH` | 配置文件的绝对路径 |
| `ANTIGRAVITY_MCP_STATE_HOME` | 状态目录的上级目录，默认为用户主目录 |
| `ANTIGRAVITY_SKIP_VERSION_CHECK` | 设为 `1` 时跳过 agy 版本预检（仅在确认兼容时使用） |
| `DEBUG` | 设为 `1` 时向 stderr 输出调试日志 |

## 结果与进度

- 任务结果中的 `model` 和 `effort` 记录 MCP 传给 agy 的值。`null` 表示该项由 agy 选择。MCP 不会猜测实际选择，也不会把猜测写入会话。
- 任务状态共五种：`RUNNING`、`SUCCESS`、`ERROR`、`CANCELLED`、`TIMEOUT`。
- **`SUCCESS` 只表示 agy 调用成功，不代表成果正确。** Codex 仍需检查改动并运行测试。
- 失败时结果附带 `errorCode`、`failureStage`、`errorMessage` 和建议操作 `nextAction`，已取得的响应和会话都会保留。
- `exitReason` 用人话说明失败原因，例如 `0x40010004`（1073807364）表示 agy 被外部强制结束、`0xC000013A` 表示收到 Ctrl+C 或窗口被关闭、`TIMEOUT` 表示执行期限到期；`errorMessage` 同时保留原始退出码。
- 适合续接的失败任务会返回 `resumeExample`，包含原工作目录和 `conversation_id`。只读违规或核验失败时不提供续接示例，请先检查工作区和守卫。
- **中断后保留成果**：运行期间 agy 输出的全部文字会持续写入状态目录下的 `<taskId>.partial.md`。进程被结束、没有正式回答时，结果在 `partialResponse` 中给出最后约 8000 字（含已读文件和已运行命令清单），`partialOutputPath` 指向完整文件。agy 只读文件、还没写出文字时，部分结论可能很少，这时靠续接恢复。
- 运行中的结果显示当前阶段、正在使用的工具、文件和命令、最近 5 次工具操作、累计进度（`progress`）以及模型输出的最新片段（`latestText`）。完整回答在 `response` 中；任务结束后 `latestText` 不再重复返回。
- 同步调用时，如果 Codex 请求了进度通知，服务会在阶段变化时发送，并每 60 秒重复发送一次（消息含 `taskId` 和已用时间）。Codex 中断等待时，可以用这个 `taskId` 继续查询。
- `antigravity_status` 返回 `{ "schemaVersion": 3, "kind": "task" | "quota", "data": ... }`，另外三个工具直接返回任务结果。

## 安全与运行边界

- **默认自动审批**。MCP 会传递 `--dangerously-skip-permissions` 和 `--sandbox`。若要遵循本机 agy 的权限规则，传 `auto_approve: false`，或在配置中设置 `defaultAutoApprove: false`。
- **只读模式**仅用于 `antigravity_ask`。传入 `read_only: true` 后，只允许 AGY 原生读取、搜索和进度工具。MCP 在 `~/.gemini/config/plugins/antigravity-mcp-readonly/` 准备守卫。守卫只在这类任务中生效，`PreToolUse` 钩子会拒绝全部终端命令（包括 `git status`、`rg` 和 `Get-Content`）、编辑、写入和未明确允许的工具。
- **只读结果核验**会检查工具事件和守卫日志。agy 明确报告禁止工具执行成功时，即使同一步骤先前被拒绝，或任务随后被取消、超时，确认进程停止后仍会报 `READONLY_VIOLATION`。同一步骤的名称或结果相互矛盾、工具无法识别、守卫记录缺失或损坏、禁止步骤无法对应到明确拒绝时，任务不能以只读成功结束（`READONLY_GUARD_UNAVAILABLE`）。宿主可能跳过钩子或在钩子出错后继续执行，MCP 不会自动回滚。必须强制禁止写入时，请使用操作系统的只读挂载或写保护。
- **不传 `read_only` 的 `ask` 不是只读保护**：它只靠提示词要求 agent 不改文件。能完整取得 git 快照时，结果会附带 `workspaceChanged`；有变化时，`workspaceChangeSummary` 列出最多 20 个仓库根目录相对路径。检查包括 HEAD、暂存内容，以及已有脏文件和未跟踪文件的内容变化；Git 忽略的文件不在检查范围内。无法完整读取时省略这些字段，不能据此认为目录没有变化。这只说明运行期间工作区有变化，不能确定是 agent 改的（你或编辑器也可能同时在改）。这项检查不拦截也不回滚。
- **直接在真实目录执行**：同一目录及其父子目录同一时间只能跑一个任务，不同目录可以并行。Codex 和外部编辑器仍可写入。委派期间请避免同时修改相同的文件，任务结束后再核对差异和运行测试。
- **禁止作为工作目录**：磁盘根目录、用户主目录本身（子目录可以）、Windows 系统目录和 Program Files，以及 POSIX 的 `/etc`、`/usr`、`/bin`、`/sbin`、`/lib`、`/var`、`/System`、`/Library`、`/private` 及其子目录。临时目录位于这些目录下时同样禁止；例如 macOS 的 `/private/var`。判断基于真实路径，符号链接无法绕过。
- **失败也保留改动**：失败、取消和超时都不回滚文件。Windows 在启动前持久登记可能开始执行，独立见证确认该次 Job 的活动进程为零后才允许回收已启动的工作区租约。交接、启动登记和回收会核对同一租约的世代；过期观测不授权删除当前记录。PID 消失、任务终态和经过一段时间都不是退出凭据；若缺失或不匹配，保留占用并报告 `PROCESS_TERMINATION_UNCONFIRMED`。
- **任务独立于 Codex**：任务由独立的 worker 进程执行，Codex 断开或重启后，仍能用原 `taskId` 查询和取消。电脑重启后任务不会自动恢复。
- **进程清理**：
  - Windows：用 Job Object 清理整个进程树，并核对进程身份，避免误杀复用了同一 PID 的进程。
  - Linux/macOS：先发 SIGTERM，宽限 5 秒后再强制结束。
  - 只有 Linux 能找回已脱离进程树的后代进程；按完整环境变量条目匹配本任务的清理令牌，其他变量名或变量值中的相同文本不会被选中。取消重试、重连后的状态查询及目录占用检查继续核对这些后代；根 PID 退出不足以证明全部停止，无法扫描 `/proc` 时继续保留占用。
  - worker 本身崩溃后的自动清理只在 Windows 上支持。旧 Linux 任务记录如果没有清理令牌，执行已启动时需要人工核对遗留进程，不能自动确认停止或接管目录。
- **识别假成功**：agy 退出时如果终止了仍在运行的后台命令，结果标为 `CLI_BACKGROUND_ABORTED`，并把已有回答作为部分结果保留。

**不提供的功能**：HTTP/SSE 传输、工作区隔离或备份、自动回滚、自动重试、自动换模型、异步任务完成通知、运行中回答 agy 的交互提问。

## 数据存放位置

所有状态都在用户主目录下的 `.gemini/` 中（可用 `ANTIGRAVITY_MCP_STATE_HOME` 修改），不会写进你的项目：

| 目录 | 内容 |
| --- | --- |
| `antigravity-mcp-jobs-v1/` | 任务记录和完整结果；运行中的任务全部保留，已完成的保留最近 100 个 |
| `antigravity-mcp-conversations-v3/` | 会话与工作目录的绑定关系 |
| `antigravity-mcp-leases/` | 工作区租约、短期协调记录与 Windows Job 退出凭据；`--doctor` 会在配置的本机状态目录实际验证原子硬链接并清理探测文件 |
| `antigravity-mcp-logs/` | 开启 `debug_log` 时的原始输出 |
| `antigravity-mcp-bin/` | Windows 任务启动脚本（自动生成，内容校验后才使用） |

## 常见问题

| 现象 / 错误码 | 处理 |
| --- | --- |
| `AGY_NOT_FOUND` | 安装 agy，或用 `AGY_PATH` 指向它的可执行文件 |
| `AGY_VERSION_UNSUPPORTED` | 把 agy 升级到 1.1.15 或更高版本 |
| `AGY_VERSION_UNREADABLE` | 检查 `agy --version` 能否正常输出；确认兼容后可设置 `ANTIGRAVITY_SKIP_VERSION_CHECK=1` |
| `INVALID_CONFIG` | 检查 `ANTIGRAVITY_CONFIG_PATH` 是否为已存在文件的绝对路径，确认 JSON 只包含支持的字段。恢复默认值时删除字段，避免写入 `null` |
| 改了模型或强度仍使用旧值 | 重连 MCP，检查 Codex 实际读取的配置路径，再核对本次调用参数和续接会话保存值，详见[配置](#配置) |
| `LEASE_RECORD_INVALID` | 保留出错的租约记录并核查路径、权限和进程状态。无法确认所属目录时会阻止其他提交，可用 `--doctor` 复查记录 |
| `WORKSPACE_BUSY` | 该目录（或其父子目录）已有任务占用，等它结束或先取消 |
| `LEASE_COORDINATION_BUSY` / `WORKSPACE_LEASE_GENERATION_CHANGED` | 租约正在交接或状态已更新。先查询已有任务，再决定是否重试 |
| `STATE_HARDLINK_UNAVAILABLE` | 在与 MCP 相同的环境下运行 `--doctor`。状态目录必须在可写的本机卷上并支持原子硬链接（Windows 如 NTFS）；不要用别的状态目录绕过正在占用的工作区 |
| `PROCESS_TERMINATION_UNCONFIRMED` | 无法确认进程已停止，再次调用取消；确认停止前不要重新提交 |
| `CLI_QUOTA_EXHAUSTED` | 额度用完，等额度恢复后用原会话续接，或改由 Codex 自己完成 |
| `CLI_CONTENT_FILTERED` | Gemini 内容过滤拒绝了本次请求，正文是拒绝通知，不能算任务完成。保留结果、文件和会话，由用户决定是否调整任务后重新提交，不自动重试或换模型 |
| `CLI_BACKGROUND_ABORTED` | 让 agent 在前台运行验证命令，不要用后台命令 |
| `TASK_NOT_FOUND` | 核对 `taskId`；已完成的记录只保留最近 100 个 |
| 请求超时但任务仍在运行 | 用 `taskId` 查询，不要重复提交 |
| 任务长时间停在等待后台命令（stderr 有 `waiting up to 30m0s for ... background task(s)`） | agy 把命令放到了后台，退出前最多等 30 分钟，最终会报 `CLI_BACKGROUND_ABORTED`。可以直接取消；委派时要求 agent 在前台运行验证命令，或用 `execution_timeout_minutes` 限制总时长 |
| Linux 上升级前创建的任务一直显示 `PROCESS_TERMINATION_UNCONFIRMED`，目录一直被占用 | 旧任务记录缺少清理令牌，无法自动确认已停止，见下方“Linux：手动清理升级前的任务” |
| `--doctor` 提示 PowerShell 不是 `FullLanguage` | 系统策略限制了 PowerShell，需要管理员调整 AppLocker/WDAC 策略 |

当整段 `response` 是已验证的 Gemini 固定过滤拒绝通知时，MCP 返回 `status: "ERROR"`、`errorCode: "CLI_CONTENT_FILTERED"`、`failureStage: "RESULT"` 和 `isError: true`；仍保留上游的 `cliStatus`、退出码和原始正文，所以它们可能继续显示 `SUCCESS` 和 `0`。识别只容忍空白和换行差异，报告中引用或讨论这段通知不会被误判。其他格式的拒绝和一般任务成果仍须由 Codex 验收，不能只看 `SUCCESS`。已有历史任务记录不改写，修复对加载新版本后执行的任务生效。

### Linux：手动清理升级前的任务

当前版本会给每个 Linux 任务分配一个清理令牌，用来找回已经脱离进程树的后代进程。升级前创建的任务没有这个令牌：如果它的 worker 意外退出，服务无法确认是否还有残留进程，就会一直保持“停止未确认”并占用目录。这是有意的保守设计，需要人工确认后清理。该清理令牌和下列步骤仅适用于 Linux；Windows 请看下节。

1. 确认没有正在运行的 agy 进程仍在使用该目录（把 `<工作目录>` 换成任务的实际执行目录）：

   ```bash
   for p in $(pgrep -f agy); do echo "$p $(readlink /proc/$p/cwd) $(tr '\0' ' ' < /proc/$p/cmdline)"; done
   ```

   如果有进程的工作目录位于 `<工作目录>` 内，先确认它属于这个旧任务，再执行 `kill <PID>`。几秒后仍未退出的，再用 `kill -9 <PID>`。

2. 删除该任务的目录占用记录和任务记录（把 `<taskId>` 换成实际的任务 ID；设置过 `ANTIGRAVITY_MCP_STATE_HOME` 时，把 `~` 换成该目录）：

   ```bash
   grep -l '"taskId":"<taskId>"' ~/.gemini/antigravity-mcp-leases/*.json | xargs -r rm --
   rm -f ~/.gemini/antigravity-mcp-jobs-v1/<taskId>.*.json
   ```

清理后，该目录可以重新提交任务，再查询这个旧 `taskId` 会返回 `TASK_NOT_FOUND`。已经产生的文件改动和会话记录都会保留；需要续接时，用原 `conversationId` 和原工作目录。

### Windows Job 停止凭据与异常恢复

若创建方明确收到启动器创建失败，且原租约世代未变，会直接报告启动错误并释放占用。已确认 worker 退出而证据仍不足时，取消会直接返回诊断。若 CLI 已完成但释放租约或写入终态失败，先用原任务 ID 查询，修复存储问题后重试取消。收尾成功时会恢复原执行状态、回答和用量，不重复执行模型。正式结果保存成功后才清理成功任务的部分结论。

- 升级前请先在 Codex 中停止并确认所有任务结束，然后更换包、重连。
- 达到准备阶段且确认未尝试启动时，租约可以正常释放。已经尝试启动但没有有效凭据，或突然断电/见证进程一起终止都不会自动放行。可先查询、重试取消；重启不会凭空生成 Job 停止凭据。若 Windows 在创建挂起进程和加入 Job 之间被强制中断，未执行的进程需要人工核对；没有充分证据仍不自动解锁。
- 若因异常断电等极端情况无法产出凭据，只能由操作者确认所有相关执行进程均已停止后，备份并单独移出与该任务 ID 对应的工作区租约记录。保留任务、会话和项目文件。不要仅凭 PID 不存在、等待超时或状态显示失败直接清理占用。

## 更新

先等活动任务结束或将其取消。插件用户按[插件升级步骤](plugin/README.md#升级)操作。源码用户若改过仓库里的 `config.json`，建议先将个人设置移到[外部配置](#配置)，再在仓库目录执行以下命令。

```powershell
git pull --ff-only
npm ci
npm run build
node dist/index.js --doctor
```

更新后重新连接 MCP。已启动的服务不会自动加载新版本。更新会保留已有任务和会话记录，不会重新执行任务。

### 从旧仓库名 `antigravity-mcp` 迁移

- **Git 远端地址**：GitHub 会自动重定向旧仓库地址，建议手动更新远端 URL：
  ```powershell
  git remote set-url origin https://github.com/2061863797/agy-for-codex.git
  ```
- **源码手动接入**：若 `config.toml` 中原配置节为 `[mcp_servers.antigravity-mcp]`，改用新版示例时请替换原配置节（如修改了本地目录名，同步更新 `args` 路径）；不要同时保留 `[mcp_servers.antigravity-mcp]` 和 `[mcp_servers.agy-for-codex]`，以免重复注册同一组 `antigravity_*` 工具。
- **Windows 插件用户**：请先结束活动任务，执行 `codex plugin remove antigravity-mcp@antigravity-local` 与 `codex plugin marketplace remove antigravity-local` 卸载旧插件，再安装新版 `agy-for-codex`。
- **外部配置路径**：环境变量 `ANTIGRAVITY_CONFIG_PATH` 指向旧目录（如 `...\antigravity-mcp\config.json`）时无需修改即可继续生效；如需迁移至新目录，请先更新环境变量并重启 Codex，确认生效后再删除旧文件，避免旧进程报 `INVALID_CONFIG`。

## 开发

```powershell
npm ci
npm run check
```

用 `npm test -- --test-name-pattern "关键词"` 跑定向测试。测试入口会为 worker 创建临时主目录，隔离 agy 插件、任务状态和用户的 `ANTIGRAVITY_CONFIG_PATH`。直接用 `node --test` 调用测试文件会绕过这一层隔离。插件 ZIP 仅裁剪运行时内的 TypeScript 文件和源码映射，本地构建及 npm 包仍保留声明和映射。

`check` 依次执行构建、测试代码类型检查和全部回归测试。测试使用假的 agy，不调用真实模型。Windows 是主要验证平台，部分仅适用于 POSIX 的用例在 Windows 上会跳过。

工作区测试夹具遵守相同的目录规则；系统临时目录受到保护时，改用项目内已忽略的 `.verify-out/test-workspaces/`，不为测试放宽生产规则。

`scripts/` 下有三个需要真实 agy 的脚本，会消耗模型额度，只能在设置 `ANTIGRAVITY_LIVE_TESTS=1` 后手动运行：

- `live-cli-compat.mjs`：端到端兼容性验收。
- `live-print-timeout.mjs`：`--print-timeout` 取值实验。
- `live-usability.mjs`：终态等待、中断后部分结论/续接与只读守卫验收。

### 为什么保留 `--print-timeout 0`

在 agy 1.3.3 的验证中，`--print-timeout` 控制整个 print 模式的运行时长，正数会截断长任务。agy 等待后台命令另有上限，曾观察到 `waiting up to 30m0s`。因此执行器保留 `0`，Codex 可用 `execution_timeout_minutes` 限制任务总时长。

若要在其他版本复核，`live-print-timeout.mjs` 会比较 `0` 和正数期限（默认 `60s`），报告位于 `audit/print-timeout-*/report.json`。解读时请注意以下几点。

- 两组都应实际启动同一条后台命令，预期 90 秒后写入 `background-done.txt`。仅回复 `STARTED` 或改为前台执行时，无法比较。
- `backgroundFinished` 只记录 CLI 退出时文件是否存在。请核对工具记录，等满 90 秒后复查两处工作区，结合终止诊断判断进程是否被提前停止。
- 启动失败、非零退出、结果缺失或达到 15 分钟实验上限时，请保留报告并排查原因。单次结果不足以判断是否应调整生产参数。

## 许可证

[MIT](LICENSE)。本项目是独立工具，不隶属于 Google、OpenAI 或 Antigravity。

插件 ZIP 的根目录、插件目录和运行时目录均保留本项目的版权及 MIT 许可文本；运行时依赖的许可证也随包保留。
