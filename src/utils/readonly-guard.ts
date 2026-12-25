import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { CliProgressEvent } from './cli-events.js';

// 只读任务在 agy 正常执行 PreToolUse 钩子时拒绝写入及终端。钩子装在 agy 全局插件目录，
// 只有 MCP 启动的只读任务在 agy 环境中带 READONLY_ENV 时才会启动判定脚本，其他 agy 会话不受影响。
// 实测 agy 1.3.4：钩子没有任何输出才是中性放行；输出 {}、空 decision 或钩子报错都会被当作拒绝。
// agy 1.5+ 将用户/工作区 PreToolUse 钩子执行错误改为 fail-open，因此本守卫拒绝时始终以退出码 0 输出 {"decision": "deny", "reason": ...}。
export const READONLY_ENV = 'ANTIGRAVITY_MCP_READONLY';
export const READONLY_PLUGIN = 'antigravity-mcp-readonly';
const READ_TOOLS = ['read_file', 'view_file', 'view_file_outline', 'view_code_item', 'list_dir', 'grep_search', 'find_by_name', 'codebase_search',
  'search_in_file', 'read_url_content', 'search_web', 'command_status', 'read_terminal', 'read_resource', 'list_resources', 'task_boundary', 'notify_user',
  'update_focus', 'update_steps'];

// 只嵌入数据，避免不同转译器的函数字符串导致开发版和发布版相互覆盖守卫。
const guardScript = `// 由 antigravity-mcp 自动生成，用于只读任务；请勿手工修改。
import fs from 'node:fs';
const READ_TOOLS = ${JSON.stringify(READ_TOOLS)};
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { data += chunk; });
process.stdin.on('end', () => {
  let reason;
  let record = { tool: null, denied: true };
  try {
    const hook = JSON.parse(data || '{}'), call = hook.toolCall ?? {};
    reason = READ_TOOLS.includes(call.name) ? null
      : 'read_only mode: only native reading and search tools are allowed; terminal commands, edits and other tools are blocked.';
    record = { tool: typeof call.name === 'string' ? call.name : null, denied: reason !== null,
      conversationId: typeof hook.conversationId === 'string' ? hook.conversationId : undefined,
      stepIdx: Number.isSafeInteger(hook.stepIdx) && hook.stepIdx >= 0 ? hook.stepIdx : undefined,
      callId: typeof call.id === 'string' && call.id.length ? call.id : undefined };
  } catch (error) { reason = 'read_only mode: guard could not parse the tool call, so it was blocked.'; }
  const append = () => fs.appendFileSync(process.env.${READONLY_ENV}, JSON.stringify(record) + '\\n', { mode: 0o600 });
  if (reason !== null) {
    // A denial is evidence only after stdout has accepted the explicit decision.
    process.stdout.write(JSON.stringify({ decision: 'deny', reason }), error => {
      if (!error) try { append(); } catch {}
    });
  } else {
    try { append(); }
    catch { process.stdout.write(JSON.stringify({ decision: 'deny', reason: 'READONLY_GUARD_UNAVAILABLE: cannot record guard decision' })); }
  }
});
`;

const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
// agy 在 Windows 上用 cmd /c 执行钩子命令，并会把命令里的引号转义坏；命令里不能带引号或空格。
function windowsCommand(file: string): string {
  if (!/[\s"&^%!()]/.test(file)) return file;
  // 路径通过 cwd 传入。Node 为命令行转义的引号会被 cmd 当作路径的一部分。
  const directory = path.dirname(file);
  const short = execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    ['/d', '/v:off', '/c', 'for %I in (.) do @echo %~fsI'], { cwd: directory, encoding: 'utf8', windowsHide: true }).trim();
  if (!path.isAbsolute(short) || /[\s"&^%!()]/.test(short)
      || path.relative(fs.realpathSync.native(short), fs.realpathSync.native(directory)) !== '') {
    throw new Error('guard directory has no usable 8.3 short name: ' + directory);
  }
  return path.join(short, path.basename(file));
}
function writeIfChanged(file: string, content: string): void {
  try { if (fs.readFileSync(file, 'utf8') === content) return; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o755 });
  try { fs.renameSync(temporary, file); } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

// Generate the same expected files for early preparation and worker verification.
export function readonlyDirectory() { return path.join(os.homedir(), '.gemini', 'config', 'plugins', READONLY_PLUGIN); }
function readonlyWrapper(directory: string, node: string) {
  const windows = process.platform === 'win32';
  const file = path.join(directory, windows ? 'guard.cmd' : 'guard.sh');
  const deny = JSON.stringify({ decision: 'deny', reason: 'READONLY_GUARD_UNAVAILABLE: cannot start ' + READONLY_PLUGIN });
  const wrapper = windows
    ? ['@echo off', 'if not defined ' + READONLY_ENV + ' (more >nul & exit /b 0)', '"' + node + '" "%~dp0guard.mjs"',
      'if errorlevel 1 echo ' + deny, 'exit /b 0', ''].join('\r\n')
    : ['#!/bin/sh', 'if [ -z "$' + READONLY_ENV + '" ]; then cat >/dev/null; exit 0; fi', quote(node) + ' "$(dirname "$0")/guard.mjs"',
      'if [ "$?" != 0 ]; then printf "%s\\n" ' + quote(deny) + '; fi', 'exit 0', ''].join('\n');
  return { file, wrapper, windows };
}
function manifestFor(file: string, windows: boolean) {
  const command = windows ? windowsCommand(file) : 'sh ' + quote(file);
  return JSON.stringify({ [READONLY_PLUGIN]: { PreToolUse: [{ matcher: '*',
    hooks: [{ type: 'command', command, timeout: 30 }] }] } }, null, 2) + '\n';
}
function guardFiles(directory: string, node: string): [string, string][] {
  const { file, wrapper, windows } = readonlyWrapper(directory, node);
  return [
    [path.join(directory, 'plugin.json'), JSON.stringify({ name: READONLY_PLUGIN, version: '1.0.0' }) + '\n'],
    [path.join(directory, 'guard.mjs'), guardScript],
    [file, wrapper],
    [path.join(directory, 'hooks.json'), manifestFor(file, windows)],
  ];
}
function checkDirectory(directory: string) {
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('guard plugin directory must not be a link or non-directory');
}
function guardUnavailable(error: unknown): Error { return new Error('READONLY_GUARD_UNAVAILABLE: ' + String(error), { cause: error }); }

export function ensureReadonlyGuard(node = process.execPath): string {
  try {
    const directory = readonlyDirectory();
    fs.mkdirSync(directory, { recursive: true }); checkDirectory(directory);
    for (const [file, content] of guardFiles(directory, node)) writeIfChanged(file, content);
    return directory;
  } catch (error) { throw guardUnavailable(error); }
}

// A direct file check cannot prove the host actually executes the hook.
export function verifyReadonlyGuard(node = process.execPath): void {
  try {
    const directory = readonlyDirectory(); checkDirectory(directory);
    for (const [filename, expected] of guardFiles(directory, node)) {
      if (!fs.lstatSync(filename).isFile() || fs.readFileSync(filename, 'utf8') !== expected) throw new Error('guard file changed: ' + filename);
    }
  } catch (error) { throw guardUnavailable(error); }
}

// The documented hook conversationId+stepIdx and stream conversation_id+step_index
// identify the trajectory step. The hook call ID separates multiple tool calls logged for it.
function stepKey(conversationId: unknown, stepIdx: unknown, tool: string): string | undefined {
  if (typeof conversationId === 'string' && conversationId && Number.isSafeInteger(stepIdx) && Number(stepIdx) >= 0) {
    return JSON.stringify([conversationId, stepIdx, tool]);
  }
}
type AuditStep = { tool: string; key?: string; success?: boolean };
type Denials = { callIds: Set<string>; complete: boolean };

export class ReadonlyAudit {
  private violation?: string;
  private unidentified = false;
  private readonly unnamed = new Set<string>();
  // 进度缓存会淘汰旧步骤，审计只保留核对整次任务所需的名称、关联键和结果。
  private readonly steps = new Map<string, AuditStep>();
  private prohibitedCount = 0;

  observe(event: CliProgressEvent): void {
    if (!event.kind.startsWith('tool_')) return;
    const previous = event.stepId ? this.steps.get(event.stepId) : undefined;
    const tool = event.tool ?? previous?.tool;
    const read = tool && READ_TOOLS.includes(tool);
    if (tool && !read && event.success === true) this.violation ??= tool;
    if (!event.stepId || event.kind === 'tool_unidentified') { this.unidentified = true; return; }
    if (!tool) {
      if (event.kind === 'tool_end') this.unidentified = true;
      else this.unnamed.add(event.stepId);
      return;
    }
    this.unnamed.delete(event.stepId);
    if (previous) {
      if (previous.tool !== tool || previous.success !== undefined && event.success !== undefined && previous.success !== event.success) {
        this.unidentified = true;
      }
      previous.success ??= event.success;
      return;
    }
    if (!read && ++this.prohibitedCount > 512) { this.unidentified = true; return; }
    this.steps.set(event.stepId, { tool, key: stepKey(event.toolConversationId, event.stepIndex, tool), success: event.success });
  }

  assertNoWrite(): void {
    if (this.violation) throw new Error(
      'READONLY_VIOLATION: 只读任务中报告了不允许的工具 ' + this.violation + ' 执行成功；核对工作区变更。'
    );
  }

  verify(file: string): void {
    if (this.unidentified || this.unnamed.size) throw new Error('READONLY_GUARD_UNAVAILABLE: tool activity could not be identified');
    if (!this.steps.size && !fs.existsSync(file)) return;
    const denials = new Map<string, Denials>();
    const allowed = new Map<string, number>();
    try {
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (!lines.length) throw new Error('empty hook audit');
      for (const line of lines) {
        const record = JSON.parse(line) as Record<string, unknown>;
        const { tool, denied, conversationId, stepIdx, callId } = record;
        if (typeof tool !== 'string' || typeof denied !== 'boolean') throw new Error('invalid hook record');
        const key = stepKey(conversationId, stepIdx, tool);
        if (READ_TOOLS.includes(tool)) {
          if (!denied) allowed.set(key ?? tool, (allowed.get(key ?? tool) ?? 0) + 1);
          continue;
        }
        if (!denied) throw new Error('prohibited tool allowed by hook');
        if (!key) continue;
        const item = denials.get(key) ?? { callIds: new Set<string>(), complete: true };
        if (typeof callId === 'string' && callId.length > 0) item.callIds.add(callId);
        else item.complete = false;
        denials.set(key, item);
      }
    } catch (error) { throw new Error('READONLY_GUARD_UNAVAILABLE: missing or invalid hook audit', { cause: error }); }
    for (const { tool, key, success } of this.steps.values()) {
      if (READ_TOOLS.includes(tool)) {
        const count = allowed.get(key ?? tool);
        if (!count) throw new Error('READONLY_GUARD_UNAVAILABLE: 缺少对应读取步骤的守卫记录。');
        allowed.set(key ?? tool, count - 1);
        continue;
      }
      const match = key ? denials.get(key) : undefined;
      // Ordinary errors, missing terminal events and ambiguous/reused guard records are
      // not proof of a PreToolUse denial. A completed successful tool is rejected separately.
      if (success !== false || !match?.complete || match.callIds.size !== 1) {
        throw new Error('READONLY_GUARD_UNAVAILABLE: 无法确认不允许的工具 ' + tool + ' 在执行前被钩子拒绝。');
      }
    }
  }
}
