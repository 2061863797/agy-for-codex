import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getAgyExecutablePath } from './paths.js';
import { ensureAgyVersion, MIN_AGY_VERSION } from './agy-version.js';
import { localWorkspaceStateDirectory, publishNewJson, stateHome, taskStateDirectory, workspaceLeaseDirectory } from './task-store.js';
import { failureCode } from './task-result.js';
import { powershellPath } from './process-identity.js';
import { checkWorkspaceRecords } from './workspace-lease.js';
import { READONLY_PLUGIN, readonlyDirectory, verifyReadonlyGuard } from './readonly-guard.js';
import { windowsEnvironment } from './windows-job.js';

export interface DoctorCheck { name: 'agy' | 'config' | 'stateDir' | 'powershell' | 'readonlyGuard'; ok: boolean; skipped?: boolean; detail: Record<string, unknown> }
export interface DoctorReport { ok: boolean; checks: DoctorCheck[] }
export interface DoctorOptions {
  cliPath?: string; cliArgsPrefix?: string[]; platform?: NodeJS.Platform; languageMode?: () => string;
}
const message = (error: unknown) => String(error instanceof Error ? error.message : error).slice(0, 4096);

// Probe the actual local state volume, preferring the lease directory if already present.
function existingStateDirectory(directory: string, home: string): string {
  let parent = directory;
  for (;;) {
    try {
      if (!fs.statSync(parent).isDirectory()) throw new Error('STATE_DIR_UNAVAILABLE: 不是目录：' + parent);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (parent === home) throw new Error('STATE_DIR_UNAVAILABLE: 状态目录不存在：' + home);
      parent = path.dirname(parent); // Never probe a different directory outside configured state home.
    }
  }
  return localWorkspaceStateDirectory(parent);
}
function probeWorkspaceState(parent: string): void {
  const scratch = fs.mkdtempSync(path.join(parent, '.antigravity-doctor-'));
  const file = path.join(scratch, 'probe.json');
  try {
    if (!publishNewJson(file, { check: true }) || publishNewJson(file, { check: false })
        || fs.readFileSync(file, 'utf8') !== '{"check":true}') {
      throw new Error('STATE_HARDLINK_UNAVAILABLE: 硬链接未能无覆盖地发布记录：' + parent);
    }
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(scratch);
  }
}

function probeTaskRecordState(parent: string): void {
  const scratch = fs.mkdtempSync(path.join(parent, '.antigravity-doctor-'));
  const file = path.join(scratch, 'probe.json');
  try { fs.writeFileSync(file, '{}', { flag: 'wx', mode: 0o600 }); }
  finally { fs.rmSync(file, { force: true }); fs.rmdirSync(scratch); }
}

// 首次只读任务才安装守卫。这里仅核对文件和 CLI 列表，不安装、启用或触发钩子。
function checkReadonlyGuard(executable: string | undefined, prefix: string[]): DoctorCheck {
  const name = 'readonlyGuard', directory = readonlyDirectory();
  try {
    if (!fs.lstatSync(directory, { throwIfNoEntry: false })) {
      return { name, ok: true, skipped: true, detail: { status: 'not_installed', path: directory, note: '首次只读任务时自动准备守卫。' } };
    }
    verifyReadonlyGuard();
  } catch (error) {
    return { name, ok: false, detail: { status: 'invalid_files', path: directory, error: message(error),
      hint: '检查文件及目录权限。版本不一致时，下次只读任务会重新生成守卫。' } };
  }
  const unknown: DoctorCheck = { name, ok: true, skipped: true, detail: { status: 'unknown', path: directory,
    note: '守卫文件有效，无法从 agy plugin list --json 确认启用状态。' } };
  if (!executable) return unknown;
  try {
    const plugins: unknown = JSON.parse(childProcess.execFileSync(executable, [...prefix, 'plugin', 'list', '--json'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }));
    if (!Array.isArray(plugins)) return unknown;
    const plugin = plugins.find(item => item?.name === READONLY_PLUGIN && typeof item.path === 'string'
      && path.relative(directory, item.path) === '');
    if (plugin && typeof plugin.enabled !== 'boolean') return unknown;
    const status = !plugin ? 'not_listed' : !plugin.enabled ? 'disabled'
      : Array.isArray(plugin.hooks) && plugin.hooks.includes(READONLY_PLUGIN) ? 'enabled' : 'missing_hook';
    return { name, ok: status === 'enabled', detail: { status, path: directory, note: status === 'enabled'
      ? 'agy 已启用守卫并列出钩子，实际执行仍由只读任务核对。' : '在 agy /plugin 中检查守卫路径、启用状态和待审核的钩子。' } };
  } catch { return unknown; }
}

// Preflight never calls a model or creates a task/session or persistent state directory.
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  let checkedCli: string | undefined;
  try {
    const executable = options.cliPath ?? getAgyExecutablePath();
    try {
      const version = await ensureAgyVersion(executable, options.cliArgsPrefix ?? []);
      checkedCli = executable;
      checks.push({ name: 'agy', ok: true, detail: { path: executable, version: version ?? null, minimum: MIN_AGY_VERSION,
        versionCheckSkipped: version === undefined } });
    } catch (error) {
      checks.push({ name: 'agy', ok: false, detail: { path: executable, minimum: MIN_AGY_VERSION,
        errorCode: (error as { code?: string }).code ?? 'AGY_VERSION_UNREADABLE', error: message(error) } });
    }
  } catch (error) { checks.push({ name: 'agy', ok: false, detail: { errorCode: 'AGY_NOT_FOUND', error: message(error) } }); }
  checks.push(checkReadonlyGuard(checkedCli, options.cliArgsPrefix ?? []));

  const configPath = process.env.ANTIGRAVITY_CONFIG_PATH ?? fileURLToPath(new URL('../../config.json', import.meta.url));
  try {
    // 配置在模块加载时解析；动态导入使无效配置成为检查结果而不是启动崩溃。
    const { configManager } = await import('./config-manager.js');
    const { defaultModel, defaultEffort, defaultAutoApprove } = configManager.getConfig();
    checks.push({ name: 'config', ok: true, detail: { path: configPath, exists: fs.existsSync(configPath),
      defaultModel: defaultModel ?? null, defaultEffort: defaultEffort ?? null, defaultAutoApprove: defaultAutoApprove ?? true,
      note: '模型或强度为 null 表示该项未配置，默认由 agy 选择。此检查不调用模型。' } });
  } catch (error) { checks.push({ name: 'config', ok: false, detail: { path: configPath, error: message(error) } }); }

  let leaseDirectory: string | undefined;
  let atomicHardLinks = false;
  try {
    leaseDirectory = path.resolve(workspaceLeaseDirectory());
    const home = path.resolve(stateHome());
    const testedDirectory = existingStateDirectory(leaseDirectory, home);
    const taskDirectory = existingStateDirectory(path.resolve(taskStateDirectory()), home);
    probeWorkspaceState(testedDirectory);
    atomicHardLinks = true;
    if (taskDirectory !== testedDirectory) probeTaskRecordState(taskDirectory);
    checkWorkspaceRecords();
    checks.push({ name: 'stateDir', ok: true, detail: { path: leaseDirectory, testedDirectory, taskDirectory, atomicHardLinks: true } });
  } catch (error) {
    const errorCode = failureCode(error, 'STATE_DIR_UNAVAILABLE');
    checks.push({ name: 'stateDir', ok: false, detail: { path: leaseDirectory ?? null, atomicHardLinks, errorCode,
      error: message(error), hint: errorCode.startsWith('LEASE_') ? '稍后复查协调记录及相关进程。未确认停止前不要移除记录。'
        : '将 ANTIGRAVITY_MCP_STATE_HOME 指向已有且可写、支持原子硬链接的本机目录（Windows 例如 NTFS），不使用同步目录或网络盘。' } });
  }

  if ((options.platform ?? process.platform) !== 'win32') {
    checks.push({ name: 'powershell', ok: true, skipped: true, detail: { reason: '仅 Windows 的 Job 启动器需要 PowerShell FullLanguage' } });
  } else {
    try {
      const probe = options.languageMode ?? (() => {
        const probeOptions = {
          encoding: 'utf8' as const,
          timeout: 10000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
          env: windowsEnvironment(process.env),
        };
        for (let attempt = 0; ; attempt++) {
          try {
            return String(childProcess.execFileSync(powershellPath, ['-NoProfile', '-NonInteractive', '-Command',
              "$PSModuleAutoLoadingPreference='None'; $ExecutionContext.SessionState.LanguageMode"], probeOptions));
          } catch (error) {
            if (attempt === 0 && (error as NodeJS.ErrnoException).code === 'ETIMEDOUT') continue;
            throw error;
          }
        }
      });
      const mode = probe().trim();
      checks.push({ name: 'powershell', ok: mode === 'FullLanguage', detail: { path: powershellPath, languageMode: mode,
        ...(mode === 'FullLanguage' ? {} : { hint: 'ConstrainedLanguage 等受限模式会让 Add-Type 编译的 Job 启动器失败；需由管理员调整 AppLocker/WDAC 策略后才能运行任务。' }) } });
    } catch (error) { checks.push({ name: 'powershell', ok: false, detail: { path: powershellPath, error: message(error) } }); }
  }
  return { ok: checks.every(check => check.ok), checks };
}
