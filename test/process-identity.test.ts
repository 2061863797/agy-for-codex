import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import childProcess, { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const temporary = fs.realpathSync.native(os.tmpdir()), suite = fs.mkdtempSync(path.join(temporary, 'antigravity-identity-'));
process.env.ANTIGRAVITY_MCP_STATE_HOME = suite;
const { captureCreatedAt, identityState, requireSelfIdentity } = await import('../src/utils/process-identity.js');
const { TaskTracker } = await import('../src/utils/task-tracker.js');
const { saveTask, readTask, taskFile, writeJson } = await import('../src/utils/task-store.js');
const { normalizeResult, summarizeTask } = await import('../src/utils/register-tool.js');
const { acquireWorkspaceLease, releaseWorkspaceLease } = await import('../src/utils/workspace-lease.js');
const { killProcessTree, isProcessAlive } = await import('../src/utils/process-killer.js');
const leases = path.join(suite, '.gemini', 'antigravity-mcp-leases');
const fixture = (name: string) => { const directory = path.join(suite, name); fs.mkdirSync(directory); return directory; };
const record = (id: string, workspace: string, pid = process.pid, createdAt = requireSelfIdentity()) => {
  const startedAt = Date.now() - 3600000;
  return { version: 1 as const, result: normalizeResult({ taskId: id, workspaceDir: workspace, executionWorkspaceDir: workspace,
    status: 'RUNNING', executionStatus: 'RUNNING', currentPhase: 'CODING', executionStarted: true, elapsedSeconds: 7,
    startedAt: new Date(startedAt).toISOString(), lastObservedAt: new Date(startedAt + 7000).toISOString() }),
  startedAt, ownerPid: pid, workerPid: pid, ownerCreatedAt: createdAt, workerCreatedAt: createdAt,
  childPids: [], childCreatedAt: {}, token: crypto.randomUUID(), ready: true, heartbeatAt: startedAt + 7000, lease: null };
};
const lease = (id: string, workspace: string, pid: number, createdAt?: string) => {
  const token = crypto.randomUUID(), file = path.join(leases, token + '.json');
  writeJson(file, { token, taskId: id, workspace: workspace.toLowerCase(), ownerPid: pid, ownerCreatedAt: createdAt, children: [], childCreatedAt: {} });
  return file;
};
const sleeper = async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  return child;
};
const stop = async (child: ReturnType<typeof spawn>) => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve())); child.kill('SIGKILL'); await exited;
};
after(() => {
  assert.equal(path.dirname(path.resolve(suite)), path.resolve(temporary));
  assert(path.basename(suite).startsWith('antigravity-identity-'));
  fs.rmSync(suite, { recursive: true, force: true });
});

// 每个场景使用独立模块，避免缓存的自身创建时间影响其他用例。
function freshIdentity(name: string): Promise<typeof import('../src/utils/process-identity.js')> {
  const url = new URL('../src/utils/process-identity.ts', import.meta.url);
  url.searchParams.set('case', name);
  return import(url.href);
}

for (const { name, probes, failure } of [
  { name: 'recovers after one timeout', probes: ['ETIMEDOUT', '12345'], failure: null },
  { name: 'stops after two timeouts', probes: ['ETIMEDOUT', 'ETIMEDOUT'], failure: 'ETIMEDOUT -> ETIMEDOUT' },
  { name: 'reports the final failure', probes: ['ETIMEDOUT', 'EACCES'], failure: 'ETIMEDOUT -> EACCES' },
  { name: 'does not retry access denial', probes: ['EACCES'], failure: 'EACCES' },
  { name: 'does not retry malformed output', probes: ['not a timestamp'], failure: 'INVALID_OUTPUT' }
]) {
  test('Windows self identity ' + name, { skip: process.platform !== 'win32' }, async t => {
    const identity = await freshIdentity(name);
    let calls = 0;
    t.mock.method(childProcess, 'execFileSync', () => {
      const result = probes[calls++];
      if (result === 'ETIMEDOUT' || result === 'EACCES') throw Object.assign(new Error('private command'), { code: result });
      return result;
    });
    if (failure) {
      assert.throws(identity.requireSelfIdentity, {
        message: 'PROCESS_IDENTITY_UNAVAILABLE: cannot read this process creation time (' + failure + ')'
      });
    } else {
      assert.equal(identity.requireSelfIdentity(), '12345');
      assert.equal(identity.requireSelfIdentity(), '12345');
    }
    assert.equal(calls, probes.length);
  });
}

test('Windows worker self check retries a timeout and still verifies the expected timestamp', { skip: process.platform !== 'win32' }, async t => {
  const identity = await freshIdentity('worker');
  const probe = t.mock.method(childProcess, 'execFileSync', () => '12345');
  probe.mock.mockImplementationOnce(() => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); });
  assert.equal(identity.identityState(process.pid, '54321'), 'EXITED');
  assert.equal(identity.identityState(process.pid, '12345'), 'ALIVE');
  assert.equal(probe.mock.callCount(), 2);
});

test('Windows identity checks for another process do not retry timeouts', { skip: process.platform !== 'win32' }, t => {
  const probe = t.mock.method(childProcess, 'execFileSync', () => {
    throw Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT' });
  });
  assert.equal(identityState(process.ppid, '12345', undefined, true), 'UNKNOWN');
  assert.equal(probe.mock.callCount(), 1);
});

test('a reused owner PID still needs Windows Job proof before ending the old task and allowing directory reuse', { skip: process.platform !== 'win32' }, () => {
  const workspace = fixture('reused-owner'), wrong = String(BigInt(requireSelfIdentity()!) + 1n);
  const file = lease('reused-owner', workspace, process.pid, wrong);
  const token = path.basename(file, '.json');
  saveTask({ ...record('reused-owner', workspace, process.pid, wrong), lease: { file, token } });
  const tracker = new TaskTracker();
  assert.equal(identityState(process.pid, wrong), 'EXITED');
  const pending = tracker.get('reused-owner')!;
  assert.equal(pending.result.status, 'RUNNING');
  assert.equal(pending.result.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
  assert.equal(pending.result.elapsedSeconds, 7, 'recovery time is not execution time');
  assert.throws(() => acquireWorkspaceLease('reused-successor', workspace), /PROCESS_TERMINATION_UNCONFIRMED/);
  assert(fs.existsSync(file));
  assert.equal(process.kill(process.pid, 0), true, 'the recycled PID still belongs to this live process');
  fs.writeFileSync(file + '.job-stopped', token); // Simulate the already verified native Job receipt.
  const task = tracker.get('reused-owner')!;
  assert.equal(task.result.status, 'ERROR'); assert.equal(task.result.errorCode, 'WORKER_INTERRUPTED');
  assert.equal(tracker.report(task).elapsedSeconds, 7); assert.equal(identityState(process.pid, wrong), 'EXITED');
  assert.equal(acquireWorkspaceLease('reused-successor', workspace), true); releaseWorkspaceLease('reused-successor');
});
test('mismatched native process identity never kills the new process', { skip: process.platform !== 'win32' }, async () => {
  const child = await sleeper();
  try {
    const stamp = captureCreatedAt(child.pid!)!; assert(stamp);
    assert.equal(identityState(child.pid!, stamp, undefined, true), 'ALIVE');
    assert.equal(identityState(child.pid!, String(BigInt(stamp) + 1n), undefined, true), 'EXITED');
    assert.equal(await isProcessAlive(child.pid!), true);
    const wrong = await killProcessTree(child.pid!, String(BigInt(stamp) + 1n));
    assert.equal(wrong.verifiedTerminated, true); assert.equal(await isProcessAlive(child.pid!), true);
    const correct = await killProcessTree(child.pid!, stamp);
    assert.equal(correct.verifiedTerminated, true); assert.equal(await isProcessAlive(child.pid!), false);
  } finally { await stop(child); }
});
for (const mode of ['missing', 'mismatch']) {
  test(`CIM root ${mode} keeps cancellation unconfirmed and the lease held until a verified retry`, { skip: process.platform !== 'win32' }, async () => {
    const state = fixture('cim-' + mode), workspace = path.join(state, 'workspace');
    const { stdout } = await promisify(childProcess.execFile)(process.execPath,
      ['--import', 'tsx', fileURLToPath(new URL('./fixtures/cim-enumeration-fault.mjs', import.meta.url)), mode, workspace],
      { windowsHide: true, timeout: 60000, maxBuffer: 65536, env: { ...process.env, ANTIGRAVITY_MCP_STATE_HOME: state } });
    const value = JSON.parse(stdout) as { mode: string; duringFault: { native: { success: boolean; verifiedTerminated: boolean }; aliveAfterNative: boolean;
      cancellationStatus: string; errorCode: string; managedProcess: string; aliveAfterCancel: boolean; leaseBlocked: boolean; injectedQueries: number };
      afterRecovery: { status: string; alive: boolean; leaseAvailable: boolean } };
    assert.equal(value.mode, mode); assert.equal(value.duringFault.injectedQueries, 2);
    assert.deepEqual(value.duringFault.native, { success: false, verifiedTerminated: false });
    assert.equal(value.duringFault.aliveAfterNative, true); assert.equal(value.duringFault.aliveAfterCancel, true);
    assert.equal(value.duringFault.cancellationStatus, 'RUNNING'); assert.equal(value.duringFault.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
    assert.equal(value.duringFault.managedProcess, 'UNKNOWN'); assert.equal(value.duringFault.leaseBlocked, true);
    assert.deepEqual(value.afterRecovery, { status: 'CANCELLED', alive: false, leaseAvailable: true });
  });
}
test('identity read failure remains unknown, freezes elapsed time and holds the lease without killing', { skip: process.platform !== 'win32' }, async () => {
  const workspace = fixture('unknown-owner'), child = await sleeper(), original = childProcess.execFileSync;
  let file: string | undefined;
  try {
    const stamp = captureCreatedAt(child.pid!)!; assert(stamp); requireSelfIdentity();
    saveTask(record('unknown-owner', workspace, child.pid!, stamp)); file = lease('unknown-owner', workspace, child.pid!, stamp);
    const bytes = fs.readFileSync(taskFile('unknown-owner'), 'utf8');
    childProcess.execFileSync = (() => { throw Object.assign(new Error('identity denied'), { code: 'EACCES' }); }) as typeof childProcess.execFileSync;
    assert.equal(identityState(child.pid!, stamp, undefined, true), 'UNKNOWN');
    const tracker = new TaskTracker(), task = tracker.get('unknown-owner')!, report = tracker.report(task);
    assert.equal(report.status, 'RUNNING'); assert.equal(report.errorCode, 'PROCESS_TERMINATION_UNCONFIRMED');
    assert.equal(report.managedProcess, 'UNKNOWN'); assert.equal(report.elapsedSeconds, 7);
    assert.equal(fs.readFileSync(taskFile('unknown-owner'), 'utf8'), bytes);
    assert.equal(acquireWorkspaceLease('unknown-contender', workspace), false); assert(fs.existsSync(file));
    assert.equal((await killProcessTree(child.pid!, stamp)).verifiedTerminated, false); assert.equal(await isProcessAlive(child.pid!), true);
  } finally { childProcess.execFileSync = original; await stop(child); if (file && fs.existsSync(file)) fs.unlinkSync(file); }
});
test('child identity diagnostic survives unchanged summaries without retrying or rewriting the task', { skip: process.platform !== 'win32' }, async () => {
  const id = 'unknown-child', workspace = fixture(id), child = await sleeper(), original = childProcess.execFileSync;
  try {
    const pid = child.pid!, stamp = captureCreatedAt(pid)!; assert(stamp);
    saveTask({ ...record(id, workspace), childPids: [pid], childCreatedAt: { [pid]: stamp } });
    const before = fs.readFileSync(taskFile(id), 'utf8');
    const tracker = new TaskTracker(), task = tracker.get(id)!;
    assert.deepEqual(summarizeTask(tracker.report(task, true)),
      { summary: true, taskId: id, status: 'RUNNING', revision: 0, unchanged: true });
    let probes = 0;
    childProcess.execFileSync = (() => {
      probes++; throw Object.assign(new Error('do not expose the command line'), { code: 'EACCES' });
    }) as typeof original;
    assert.equal(identityState(pid, stamp, undefined, true), 'UNKNOWN');
    const summary = summarizeTask(tracker.report(task, true));
    assert('summary' in summary); assert.equal(summary.managedProcess, 'UNKNOWN');
    assert.equal(summary.executionStatus, 'RUNNING'); assert.equal(summary.errorCode, undefined);
    assert.match(summary.identityDiagnostic!, /child.*EACCES/);
    assert.doesNotMatch(summary.identityDiagnostic!, /command line/);
    assert.equal(probes, 1); assert.equal(fs.readFileSync(taskFile(id), 'utf8'), before);
    childProcess.execFileSync = original;
    assert.equal(identityState(pid, stamp, undefined, true), 'ALIVE');
    assert.equal(tracker.report(task).identityDiagnostic, undefined);
  } finally { childProcess.execFileSync = original; await stop(child); }
});

test('fresh worker heartbeats reuse a confirmed identity without spawning probes on every poll', { skip: process.platform !== 'win32' }, async () => {
  const workspace = fixture('healthy-owner'), child = await sleeper(), original = childProcess.execFileSync;
  try {
    const stamp = captureCreatedAt(child.pid!)!; assert(stamp);
    const saved = record('healthy-owner', workspace, child.pid!, stamp); saved.heartbeatAt = Date.now(); saveTask(saved);
    let probes = 0;
    childProcess.execFileSync = ((...args: Parameters<typeof childProcess.execFileSync>) => { probes++; return original(...args); }) as typeof childProcess.execFileSync;
    const tracker = new TaskTracker();
    for (let count = 0; count < 30; count++) assert.equal(tracker.report(tracker.get('healthy-owner')!).errorCode, null);
    assert.equal(probes, 0);
  } finally { childProcess.execFileSync = original; await stop(child); }
});
test('legacy active records retain their bytes and use the original worker control channel', { skip: process.platform !== 'win32' }, async () => {
  const workspace = fixture('legacy-active'), id = 'legacy-active', child = spawn(process.execPath, ['-e',
    "const fs=require('fs');const task=process.argv[1],control=process.argv[2];setInterval(()=>{if(!fs.existsSync(control)||!fs.existsSync(task))return;const record=JSON.parse(fs.readFileSync(task)),request=JSON.parse(fs.readFileSync(control));if(request.token!==record.token)return;record.result.status='CANCELLED';record.result.executionStatus='CANCELLED';record.result.errorCode='CANCELLED';record.result.revision++;record.result.currentPhase='IDLE';fs.writeFileSync(task+'.tmp',JSON.stringify(record));fs.renameSync(task+'.tmp',task);process.exit(0)},20);",
    taskFile(id), taskFile(id, 'cancel')], { stdio: 'ignore', windowsHide: true });
  await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  try {
    const saved = record(id, workspace, child.pid!);
    delete saved.ownerCreatedAt; delete saved.workerCreatedAt;
    const legacy: Record<string, unknown> = { ...saved }; delete legacy.childCreatedAt; saveTask(legacy as unknown as Parameters<typeof saveTask>[0]);
    const bytes = fs.readFileSync(taskFile(id), 'utf8'), tracker = new TaskTracker(), before = tracker.get(id)!;
    assert.equal(before.result.status, 'RUNNING'); assert.equal(tracker.report(before).managedProcess, 'UNKNOWN');
    assert.equal(fs.readFileSync(taskFile(id), 'utf8'), bytes);
    const cancelled = await tracker.cancel(id);
    assert.equal(cancelled?.result.status, 'CANCELLED'); assert.equal(readTask(id)?.result.status, 'CANCELLED');
  } finally { await stop(child); }
});
