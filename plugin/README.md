> [!TIP]
> **AI 订阅与商城** · **[立即访问 huiyan.space →](https://huiyan.space/)**
>
> 订阅 ChatGPT、Claude、Gemini 会员，以及 Muse、Telegram、Apple ID 等数字商品。

# agy for Codex 插件 2.1.3

这个 Windows 插件包专用于 **Codex**，用于调用本机 Antigravity CLI（`agy`）。解压 ZIP 后运行随包脚本即可安装。

- MCP 服务提供 `antigravity_ask`、`antigravity_code`、`antigravity_status`、`antigravity_cancel_task` 四个工具。
- 协作 Skill `antigravity-delegation` 说明何时委派任务，以及如何等待、续接和验收。
- 包内已包含服务依赖，无需保留源码仓库或运行 `npm install`。

如果已在 Codex 的 `config.toml` 中手动注册本服务，请只保留一种接入方式。已安装过插件的用户请按[升级](#升级)操作。

## 安装前准备

1. 安装 Node.js 20 或更高版本，确认 `node --version` 能正常输出。
2. 安装并登录 agy，确认 `agy --version` 输出 1.1.15 或更高版本（参见 [agy 官方文档](https://antigravity.google/docs/cli/headless/)）。
3. 把 ZIP 解压到一个**长期保留**的目录，例如 `C:\Tools\agy-for-codex-plugin-2.1.3`。

   这个目录是本地插件市场的来源，Codex 可能另存安装缓存。安装后请保留原目录。解压后，目录里应该直接能看到 `install.ps1`、`plugins`、`.agents`。

## 一键安装

在解压目录中打开 PowerShell，运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

脚本会：

1. 检查 Node.js 版本；找不到 agy 时给出提示。
2. 检查本机是否已安装 `codex` 命令，注册本地插件市场 `agy-for-codex-local`。
3. 在 Codex 中安装插件 `agy-for-codex`。

常用参数：

| 参数 | 作用 |
| --- | --- |
| `-DryRun` | 只打印将要执行的命令，不做任何修改 |

安装完成后，重启 Codex 或重新连接 MCP，确认能看到四个 `antigravity_*` 工具。

## 手动安装

不想运行脚本时，把下面命令中的 `<解压目录>` 换成实际路径。

```powershell
codex plugin marketplace add "<解压目录>"
codex plugin add agy-for-codex@agy-for-codex-local
```

## 指定 agy 路径

插件会依次从 PATH 和 `%LOCALAPPDATA%\agy\bin\agy.exe` 查找 agy。如果 agy 装在其他位置，在启动 Codex 之前设置用户环境变量 `AGY_PATH`，指向 `agy.exe` 的完整路径，然后重启 Codex。

## 模型和推理强度

**默认跟随本机 agy**，无需创建配置文件。MCP 分别选择模型和推理强度，优先使用本次调用传入的 `model` 和 `effort`，其次使用续接会话保存的值，再读取 MCP 配置。仍未指定的项由 agy 决定，任务结果中对应字段为 `null`。

要保存一份本机配置，先用 `agy models` 确认可用组合。以 Helium xHigh 为例，将下面的内容保存到插件目录之外，如 `C:\Tools\agy-for-codex\config.json`。只需固定强度时可省略 `defaultModel`。

```json
{
  "defaultModel": "gemini-helium",
  "defaultEffort": "xhigh"
}
```

在 Windows 用户环境变量中将 `ANTIGRAVITY_CONFIG_PATH` 设为该文件的绝对路径，重启 Codex。以后升级插件也可沿用这份文件，无需修改插件缓存。要恢复跟随 agy，删除对应字段或在没有其他设置时保留 `{}`。

在已设置该环境变量的新 PowerShell 窗口中，进入解压目录，运行以下命令。自检不会调用模型。

```powershell
node .\plugins\agy-for-codex\runtime\dist\index.js --doctor
```

检查 `config` 项中 `detail` 下的 `path`、`defaultModel` 和 `defaultEffort`。修改配置文件后要重新连接 MCP，并用新会话验证。续接旧会话时，已保存的模型和强度优先于新默认值。审批、只读选项和执行模式每次单独设置。

## 第一次使用

在 Codex 对话中明确要求交给 agy，例如：

> 用 agy 只读检查 C:\Projects\demo 的入口文件，先不要修改。

协作 Skill 要求用户明确授权后才委派任务。使用插件时可直接使用随包 Skill，无需另外安装同名副本。

- **普通任务默认自动审批**，agy 可以直接执行命令和写入文件。需要遵循本机 agy 权限规则时传 `auto_approve: false`，或在配置文件里设置 `"defaultAutoApprove": false`。
- 默认不保存原始输出日志。任务返回 `SUCCESS` 后，Codex 仍需检查文件改动和测试结果。
- **只读审核**请用 `antigravity_ask` 并传 `read_only: true`。守卫会限制工具使用，拒绝终端命令和写入，无法提供系统级写保护。出现 `READONLY_VIOLATION` 或 `READONLY_GUARD_UNAVAILABLE` 时，先检查工作区和守卫记录，保留只读保护。
- 使用同步等待（`timeout_minutes`），或在收到 `RUNNING` 后用 `antigravity_status` 查询结果。

## Codex 工具超时

Codex 对单次工具调用有自己的等待上限（`tool_timeout_sec`），超过后会断开这次调用（任务本身仍在后台继续，可以用 `taskId` 查询）。

请让 `timeout_minutes` 和每次查询的 `wait_ms` 都短于 Codex 的单次调用上限。例如上限为 60 秒时，可用 `timeout_minutes: 0.75` 同步等 45 秒。收到 `RUNNING` 后，用原 `taskId` 调用 `antigravity_status`，传 `wait_for: "terminal"` 和 `wait_ms: 50000` 分段等待。要限制任务本身的总时长，使用 `execution_timeout_minutes`。

任务、结果和会话保存在用户主目录的 `.gemini\` 下，不在插件目录里，所以升级或卸载插件不会丢失这些记录。失败或取消的任务会保留已有的文件改动。

## 升级

> 若此前安装过旧名称插件 `antigravity-mcp@antigravity-local`，请先确认任务结束并执行 `codex plugin remove antigravity-mcp@antigravity-local` 与 `codex plugin marketplace remove antigravity-local`，避免与 `agy-for-codex` 重复注册同一组 `antigravity_*` 工具。若之前将环境变量 `ANTIGRAVITY_CONFIG_PATH` 指向旧目录配置文件（如 `...\antigravity-mcp\config.json`），该配置可直接沿用；如需迁移路径，请先更新环境变量并重启 Codex，再删除旧文件，以免旧进程报 `INVALID_CONFIG`。

1. 等待正在运行的任务结束，或先取消它们。
2. 把新版本解压到一个**新目录**。
3. 移除旧版本插件与市场注册：

   ```powershell
   codex plugin remove agy-for-codex@agy-for-codex-local
   codex plugin marketplace remove agy-for-codex-local
   ```

4. 在新目录中重新运行 `install.ps1`。
5. 重新连接 MCP，检查四个工具和模型配置。确认新版本可用后，再删除旧目录。

如果没有先执行第 3 步（或未移除旧名称市场 `antigravity-local`），脚本检测到已注册的市场后会停止并提示，不会静默装上旧版本或重复注册工具。

## 卸载

1. 先确认相关任务已经结束（禁用插件不会自动取消后台任务）。
2. 执行卸载命令：

   ```powershell
   codex plugin remove agy-for-codex@agy-for-codex-local
   codex plugin marketplace remove agy-for-codex-local
   ```

3. 之后可以删除解压目录。`.gemini\` 下的任务记录会保留，是否删除由你决定。

## 安装包结构

```text
install.ps1                         一键安装脚本
LICENSE                            本项目版权和 MIT 许可文本
.agents/plugins/marketplace.json    Codex 插件市场清单
plugins/agy-for-codex/
  LICENSE                          安装后的插件保留本项目许可文本
  plugin.json, mcp.json             Codex 插件清单
  skills/antigravity-delegation/    协作 Skill
  runtime/                          MCP 服务、LICENSE 及其依赖
```
