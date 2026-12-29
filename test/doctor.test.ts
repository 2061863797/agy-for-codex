import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runDoctor, type DoctorReport } from '../src/utils/doctor.js';
import { ensureReadonlyGuard, READONLY_PLUGIN } from '../src/utils/readonly-guard.js';

const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-doctor-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const source = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
// 每个用例复制独立的假 CLI，避免成功版本缓存影响其他用例。
const fakeCli = (name: string) => { const file = path.join(root, name + '.mjs'); fs.copyFileSync(source, file); return file; };
const check = (report: DoctorReport, name: string) => report.checks.find(item => item.name === name)!;
async function withEnv<T>(values: Record<string, string | undefined>, action: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await action(); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

test('doctor passes every check without starting a model', async t => {
  t.mock.method(os, 'homedir', () => path.join(root, 'doctor-home'));
  const state = path.join(root, 'state-ok'), starts = path.join(root, 'models-ok'); fs.mkdirSync(state);
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: state, ANTIGRAVITY_CONFIG_PATH: undefined,
    TEST_AGY_VERSION: 'agy 1.3.0', TEST_MODEL_STARTS: starts, ANTIGRAVITY_SKIP_VERSION_CHECK: undefined }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('ok')], platform: 'win32', languageMode: () => 'FullLanguage\r\n' });
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual(report.checks.map(item => item.name), ['agy', 'readonlyGuard', 'config', 'stateDir', 'powershell']);
    assert.equal(check(report, 'readonlyGuard').skipped, true);
    assert.equal(check(report, 'readonlyGuard').detail.status, 'not_installed');
    assert.equal(check(report, 'agy').detail.version, '1.3.0');
    assert.equal(check(report, 'config').detail.defaultModel, null);
    assert.equal(check(report, 'config').detail.defaultEffort, null);
    assert.match(String(check(report, 'config').detail.note), /agy/);
    assert.equal(check(report, 'powershell').detail.languageMode, 'FullLanguage');
    assert.equal(check(report, 'stateDir').detail.atomicHardLinks, true);
    assert.equal(check(report, 'stateDir').detail.testedDirectory, fs.realpathSync.native(state));
    assert.deepEqual(fs.readdirSync(state), [], 'doctor must not create persistent state folders');
    assert(!fs.existsSync(starts));
    const posix = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('ok-posix')], platform: 'linux', languageMode: () => assert.fail('not called') });
    assert.equal(posix.ok, true); assert.equal(check(posix, 'powershell').skipped, true);
  });
});

test('doctor reports unsupported agy, constrained PowerShell and unwritable state as failures', async () => {
  const blocker = path.join(root, 'state-file'); fs.writeFileSync(blocker, 'not a directory');
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: blocker, TEST_AGY_VERSION: 'agy 1.0.0', ANTIGRAVITY_SKIP_VERSION_CHECK: undefined }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('old')], platform: 'win32', languageMode: () => 'ConstrainedLanguage' });
    assert.equal(report.ok, false);
    assert.equal(check(report, 'agy').ok, false); assert.equal(check(report, 'agy').detail.errorCode, 'AGY_VERSION_UNSUPPORTED');
    assert.equal(check(report, 'stateDir').ok, false);
    assert.equal(check(report, 'powershell').ok, false); assert.match(String(check(report, 'powershell').detail.hint), /ConstrainedLanguage/);
    assert.equal(check(report, 'config').ok, true);
    const unreadable = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('throws')], platform: 'win32', languageMode: () => { throw new Error('blocked'); } });
    assert.equal(check(unreadable, 'powershell').ok, false); assert.match(String(check(unreadable, 'powershell').detail.error), /blocked/);
  });
});

test('doctor retries one timed-out PowerShell probe with isolated stdio and module loading', async t => {
  t.mock.method(os, 'homedir', () => path.join(root, 'timeout-home'));
  const state = path.join(root, 'state-powershell-timeout'); fs.mkdirSync(state);
  const calls: { file: string; args: readonly string[]; options: { stdio?: unknown; env?: NodeJS.ProcessEnv } }[] = [];
  let attempts = 0;
  t.mock.method(childProcess, 'execFileSync', ((file: string, args: readonly string[], options: { stdio?: unknown; env?: NodeJS.ProcessEnv }) => {
    calls.push({ file, args, options });
    attempts++;
    if (attempts === 1) throw Object.assign(new Error('PowerShell timed out'), { code: 'ETIMEDOUT' });
    return 'FullLanguage\r\n';
  }) as typeof childProcess.execFileSync);
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: state, TEST_AGY_VERSION: 'agy 1.3.0', ANTIGRAVITY_SKIP_VERSION_CHECK: undefined }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('powershell-timeout')], platform: 'win32' });
    assert.equal(check(report, 'powershell').ok, true, JSON.stringify(report));
  });
  assert.equal(attempts, 2);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].options.stdio, ['ignore', 'pipe', 'ignore']);
  assert.deepEqual(calls[1].options.stdio, ['ignore', 'pipe', 'ignore']);
  assert.match(String(calls[0].args[3]), /\$PSModuleAutoLoadingPreference='None'/);
  assert.equal(calls[0].options.env?.SystemRoot, process.env.SystemRoot ?? 'C:\\Windows');
  assert.equal(typeof calls[0].options.env?.ComSpec, 'string');
});

test('doctor does not retry a non-timeout PowerShell probe failure', async t => {
  t.mock.method(os, 'homedir', () => path.join(root, 'error-home'));
  const state = path.join(root, 'state-powershell-error'); fs.mkdirSync(state);
  let attempts = 0;
  t.mock.method(childProcess, 'execFileSync', (() => {
    attempts++;
    throw Object.assign(new Error('PowerShell access denied'), { code: 'EACCES' });
  }) as typeof childProcess.execFileSync);
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: state, TEST_AGY_VERSION: 'agy 1.3.0', ANTIGRAVITY_SKIP_VERSION_CHECK: undefined }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('powershell-error')], platform: 'win32' });
    assert.equal(check(report, 'powershell').ok, false);
    assert.match(String(check(report, 'powershell').detail.error), /access denied/);
  });
  assert.equal(attempts, 1);
});

test('doctor fails after two consecutive PowerShell timeouts', async t => {
  t.mock.method(os, 'homedir', () => path.join(root, 'two-timeouts-home'));
  const state = path.join(root, 'state-powershell-two-timeouts'); fs.mkdirSync(state);
  let attempts = 0;
  t.mock.method(childProcess, 'execFileSync', (() => {
    attempts++;
    throw Object.assign(new Error('PowerShell timed out'), { code: 'ETIMEDOUT' });
  }) as typeof childProcess.execFileSync);
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: state, TEST_AGY_VERSION: 'agy 1.3.0', ANTIGRAVITY_SKIP_VERSION_CHECK: undefined }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('powershell-two-timeouts')], platform: 'win32' });
    assert.equal(check(report, 'powershell').ok, false);
    assert.match(String(check(report, 'powershell').detail.error), /timed out/);
  });
  assert.equal(attempts, 2);
});

test('doctor inspects the managed guard and CLI hook status without installing, repairing or invoking a model', async t => {
  const home = path.join(root, 'guard-home'), starts = path.join(root, 'guard-starts');
  fs.mkdirSync(home); t.mock.method(os, 'homedir', () => home);
  const cli = fakeCli('guard');
  const probe = (plugins: string) => withEnv({ ANTIGRAVITY_MCP_STATE_HOME: home, TEST_MODEL_STARTS: starts, TEST_AGY_PLUGINS: plugins },
    () => runDoctor({ cliPath: process.execPath, cliArgsPrefix: [cli], platform: 'linux' }));
  assert.equal(check(await probe('[]'), 'readonlyGuard').detail.status, 'not_installed');
  assert.deepEqual(fs.readdirSync(home), []);
  const dir = ensureReadonlyGuard(), plugin = { name: READONLY_PLUGIN, enabled: true, path: dir, hooks: [READONLY_PLUGIN] };
  const enabled = await probe(JSON.stringify([plugin]));
  assert.equal(enabled.ok, true); assert.equal(check(enabled, 'readonlyGuard').detail.status, 'enabled');
  for (const [status, entry] of [
    ['disabled', { ...plugin, enabled: false }], ['missing_hook', { ...plugin, hooks: [] }],
    ['not_listed', { ...plugin, path: path.join(home, 'other') }]
  ] as const) {
    const report = await probe(JSON.stringify([entry]));
    assert.equal(report.ok, false); assert.equal(check(report, 'readonlyGuard').detail.status, status);
  }
  const unsupported = check(await probe('unsupported'), 'readonlyGuard');
  assert.equal(unsupported.skipped, true); assert.equal(unsupported.detail.status, 'unknown');
  const script = path.join(dir, 'guard.mjs');
  fs.writeFileSync(script, 'changed');
  const invalid = check(await probe(JSON.stringify([plugin])), 'readonlyGuard');
  assert.equal(invalid.ok, false); assert.equal(invalid.detail.status, 'invalid_files');
  assert.equal(fs.readFileSync(script, 'utf8'), 'changed');
  assert(!fs.existsSync(starts));
});

test('doctor reports a missing agy path', async () => {
  await withEnv({ AGY_PATH: path.join(root, 'missing-agy.exe'), ANTIGRAVITY_MCP_STATE_HOME: path.join(root, 'state-missing') }, async () => {
    const report = await runDoctor({ platform: 'linux' });
    assert.equal(report.ok, false); assert.equal(check(report, 'agy').detail.errorCode, 'AGY_NOT_FOUND');
  });
});

test('--doctor prints JSON, exits non-zero for invalid config and registers no MCP tools', async () => {
  const config = path.join(root, 'invalid-config.json'); fs.writeFileSync(config, '{"defaultModel":"Bad Model"}');
  const state = path.join(root, 'state-cli'); fs.mkdirSync(state);
  const env = { ...process.env, ANTIGRAVITY_CONFIG_PATH: config, ANTIGRAVITY_MCP_STATE_HOME: state, AGY_PATH: path.join(root, 'missing-agy.exe') };
  const failure = await promisify(execFile)(process.execPath, [path.resolve('dist/index.js'), '--doctor'], { env, windowsHide: true, timeout: 30000 })
    .then(() => assert.fail('doctor must exit non-zero'), (error: { code: number; stdout: string }) => error);
  assert.equal(failure.code, 1);
  const report = JSON.parse(failure.stdout) as DoctorReport;
  assert.equal(report.ok, false); assert.equal(check(report, 'config').ok, false);
  assert.match(String(check(report, 'config').detail.error), /INVALID_CONFIG/); assert.equal(check(report, 'config').detail.path, config);
  assert.equal(check(report, 'stateDir').ok, true);
  assert.equal(check(report, 'stateDir').detail.atomicHardLinks, true);
  assert.deepEqual(fs.readdirSync(state), []);
  assert(!/"jsonrpc"/.test(failure.stdout));
});


test('doctor probes the existing lease directory and diagnoses unavailable hard links without residue', async t => {
  const state = path.join(root, 'state-no-links'), leases = path.join(state, '.gemini', 'antigravity-mcp-leases');
  fs.mkdirSync(leases, { recursive: true });
  let probed: string | undefined;
  t.mock.method(fs, 'linkSync', (_source: string, target: string) => {
    probed = path.dirname(path.dirname(target));
    throw Object.assign(new Error('state volume refused a hard link'), { code: 'EPERM' });
  });
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: state }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('no-links')], platform: 'linux' });
    assert.equal(probed, fs.realpathSync.native(leases));
    const stateCheck = check(report, 'stateDir');
    assert.equal(stateCheck.ok, false);
    assert.equal(stateCheck.detail.errorCode, 'STATE_HARDLINK_UNAVAILABLE');
    assert.deepEqual(fs.readdirSync(leases), []);
  });
});


test('doctor does not ignore an invalid task-record directory even if the lease directory is usable', async () => {
  const state = path.join(root, 'state-bad-task-dir'), gemini = path.join(state, '.gemini');
  const leases = path.join(gemini, 'antigravity-mcp-leases');
  fs.mkdirSync(leases, { recursive: true });
  fs.writeFileSync(path.join(gemini, 'antigravity-mcp-jobs-v1'), 'not a directory');
  await withEnv({ ANTIGRAVITY_MCP_STATE_HOME: state }, async () => {
    const report = await runDoctor({ cliPath: process.execPath, cliArgsPrefix: [fakeCli('bad-job-dir')], platform: 'linux' });
    assert.equal(check(report, 'stateDir').ok, false);
    assert.equal(check(report, 'stateDir').detail.errorCode, 'STATE_DIR_UNAVAILABLE');
    assert.deepEqual(fs.readdirSync(leases), []);
  });
});
