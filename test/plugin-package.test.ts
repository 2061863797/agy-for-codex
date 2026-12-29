import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { TaskResult, TaskSummary } from '../src/utils/register-tool.js';

const { createUtf8Zip, extractUtf8Zip, listZipEntries, parseZipEntries, crc32 } =
  await import(new URL('../scripts/zip.mjs', import.meta.url).href);
const { replaceBundle, verifyExistingBundle } =
  await import(new URL('../scripts/package-plugin.mjs', import.meta.url).href);

const root = fileURLToPath(new URL('../', import.meta.url));
const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
const execute = (command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) => execFileSync(command, args, {
  cwd, env, encoding: 'utf8', windowsHide: true, timeout: 90000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
});
const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
async function until(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 30000;
  while (!await predicate()) {
    assert(Date.now() < deadline, '包装验收等待超时');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

function makeBundle(parent: string, name: string, version = '1.0.0') {
  const directory = path.join(parent, name);
  const plugin = path.join(directory, 'plugins/agy-for-codex');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ name: 'agy-for-codex', version }) + '\n');
  fs.writeFileSync(path.join(directory, 'payload.txt'), 'payload 中文');
  const zip = path.join(parent, `${name}.zip`);
  createUtf8Zip(parent, name, zip);
  return { directory, zip, manifest: { name: 'agy-for-codex', version } };
}

test('pure Node UTF-8 ZIP validates headers, CRC32, path conflicts, and links', () => {
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-zip-'));
  try {
    const name = '插件 中文';
    const directory = path.join(temporary, name);
    fs.mkdirSync(path.join(directory, '目录'), { recursive: true });
    fs.writeFileSync(path.join(directory, '目录', '文件.txt'), 'hello 中文');
    const zip = path.join(temporary, 'bundle.zip');
    createUtf8Zip(temporary, name, zip);
    const bytes = fs.readFileSync(zip);
    assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'local file header missing');
    const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert(eocd >= 0, 'EOCD missing');
    assert(bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) > 0, 'central directory missing');
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
    const parsed = parseZipEntries(zip);
    assert(parsed.entries.some((entry: { name: string }) => entry.name === `${name}/目录/文件.txt`));
    assert.deepEqual([...listZipEntries(zip)], parsed.entries.map((entry: { name: string }) => entry.name));
    const extracted = path.join(temporary, 'extract');
    extractUtf8Zip(zip, extracted);
    assert.equal(fs.readFileSync(path.join(extracted, name, '目录', '文件.txt'), 'utf8'), 'hello 中文');

    const unsafe = Buffer.from(bytes);
    const rootEntry = parsed.entries[0];
    const central = unsafe.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    const unsafeName = Buffer.from('../evil');
    unsafeName.copy(unsafe, rootEntry.localOffset + 30);
    unsafeName.copy(unsafe, central + 46);
    const unsafeZip = path.join(temporary, 'unsafe.zip');
    fs.writeFileSync(unsafeZip, unsafe);
    assert.throws(() => listZipEntries(unsafeZip), /不安全的 ZIP 路径/);

    const linkZipBytes = Buffer.from(bytes);
    const linkCentral = linkZipBytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    linkZipBytes.writeUInt32LE(0xa0000000, linkCentral + 38);
    const linkZip = path.join(temporary, 'link.zip');
    fs.writeFileSync(linkZip, linkZipBytes);
    assert.throws(() => listZipEntries(linkZip), /拒绝 ZIP 链接/);
    assert.throws(() => createUtf8Zip(temporary, 'a/../b', path.join(temporary, 'bad.zip')), /不安全的 ZIP 路径/);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test('ZIP parser accepts legacy tar.exe bit-3 data descriptors', { skip: process.platform !== 'win32' }, () => {
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-tar-zip-'));
  try {
    const name = 'legacy';
    const plugin = path.join(temporary, name, 'plugins/agy-for-codex');
    fs.mkdirSync(path.join(temporary, name, 'nested'), { recursive: true });
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'plugin.json'), JSON.stringify({ name: 'agy-for-codex', version: '1.0.0' }) + '\n');
    fs.writeFileSync(path.join(temporary, name, 'nested', 'file.txt'), 'legacy');
    const zip = path.join(temporary, `${name}.zip`);
    execute(tar, ['-a', '-cf', zip, '-C', temporary, name], temporary);
    const parsed = parseZipEntries(zip);
    assert(parsed.entries.some((entry: { descriptor: boolean }) => entry.descriptor), 'tar.exe archive must contain a data descriptor');
    assert.equal(verifyExistingBundle(temporary, name, { name: 'agy-for-codex', version: '1.0.0' }), true);
    const extracted = path.join(temporary, 'out');
    extractUtf8Zip(zip, extracted);
    assert.equal(fs.readFileSync(path.join(extracted, name, 'nested', 'file.txt'), 'utf8'), 'legacy');
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test('bundle verification and replacement enforce content parity, locks, atomic file publish, EXDEV cleanup, and rollback backups', t => {
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-replace-'));
  try {
    const output = path.join(temporary, '发布'); fs.mkdirSync(output);
    const source = path.join(temporary, 'source'); fs.mkdirSync(source);
    const first = makeBundle(source, 'bundle');
    const destination = path.join(output, 'bundle');
    replaceBundle(first.zip, destination);
    assert.equal(verifyExistingBundle(output, 'bundle', first.manifest), true);

    // 1. 新增未打包文件 -> 拒绝
    fs.writeFileSync(path.join(destination, 'extra.txt'), 'extra');
    assert.throws(() => verifyExistingBundle(output, 'bundle', first.manifest), /目录项不在 ZIP/);
    fs.rmSync(path.join(destination, 'extra.txt'));

    // 2. 人工修改已有文件内容（即便长度相同）-> 拒绝覆盖并保留原改动
    const payloadFile = path.join(destination, 'payload.txt');
    const originalPayload = fs.readFileSync(payloadFile, 'utf8');
    fs.writeFileSync(payloadFile, 'PAYLOAD 中文');
    assert.throws(() => verifyExistingBundle(output, 'bundle', first.manifest), /内容与 ZIP 不一致/);
    const editedSource = path.join(temporary, 'edited'); fs.mkdirSync(editedSource);
    const edited = makeBundle(editedSource, 'bundle');
    assert.throws(() => replaceBundle(edited.zip, destination), /内容与 ZIP 不一致/);
    assert.equal(fs.readFileSync(payloadFile, 'utf8'), 'PAYLOAD 中文');
    fs.writeFileSync(payloadFile, originalPayload);

    // 3. 已有目录缺失 ZIP 中的文件条目 -> 反向核验拒绝
    fs.rmSync(payloadFile);
    assert.throws(() => verifyExistingBundle(output, 'bundle', first.manifest), /缺少 ZIP 条目/);
    fs.writeFileSync(payloadFile, originalPayload);

    // 4. 锁内复检发现竞态新增文件 -> 拒绝
    const recheckSource = path.join(temporary, 'recheck'); fs.mkdirSync(recheckSource);
    const recheck = makeBundle(recheckSource, 'bundle');
    assert.throws(() => replaceBundle(recheck.zip, destination, () => {
      fs.writeFileSync(path.join(destination, 'race-extra.txt'), 'race');
    }), /目录项不在 ZIP/);
    fs.rmSync(path.join(destination, 'race-extra.txt'));
    assert.equal(verifyExistingBundle(output, 'bundle', first.manifest), true);

    // 5. 锁冲突 -> 拒绝且不删除他人锁
    const lockedSource = path.join(temporary, 'locked'); fs.mkdirSync(lockedSource);
    const locked = makeBundle(lockedSource, 'bundle');
    const lock = path.join(output, '.bundle.lock'); fs.writeFileSync(lock, 'held');
    assert.throws(() => replaceBundle(locked.zip, destination), /EEXIST|已存在|lock/i);
    assert.equal(fs.readFileSync(lock, 'utf8'), 'held');
    fs.rmSync(lock);

    // 6. 单文件发布（ZIP）失败触发完整回滚并保留可恢复备份
    const failingSource = path.join(temporary, 'failing'); fs.mkdirSync(failingSource);
    const failing = makeBundle(failingSource, 'bundle');
    const archive = path.join(output, 'bundle.zip');
    const originalLink = fs.linkSync;
    const linkMock = t.mock.method(fs, 'linkSync', (sourcePath: fs.PathLike, targetPath: fs.PathLike) => {
      if (path.resolve(String(targetPath)) === path.resolve(archive)) throw Object.assign(new Error('injected link failure'), { code: 'EIO' });
      return originalLink(sourcePath, targetPath);
    });
    let failure: unknown;
    try { replaceBundle(failing.zip, destination); } catch (error) { failure = error; }
    finally { linkMock.mock.restore(); }
    assert(failure, 'replacement must fail');
    assert.match(String(failure), /可恢复备份路径/);
    assert.equal(fs.readFileSync(payloadFile, 'utf8'), originalPayload);
    assert.equal(fs.readFileSync(archive).length > 0, true);
    const backups = fs.readdirSync(output).filter(entry => entry.includes('.unpack-') && entry.includes('.backup'));
    assert(backups.length >= 2, 'rollback should retain recoverable backup paths');
    for (const backup of backups) fs.rmSync(path.join(output, backup), { recursive: true, force: true });

    // 7. EXDEV 跨设备回退中途复制失败时不遗留半成品目录
    const exdevOutput = path.join(temporary, 'exdev-out'); fs.mkdirSync(exdevOutput);
    const exdevSource = path.join(temporary, 'exdev-src'); fs.mkdirSync(exdevSource);
    const exdevBundle = makeBundle(exdevSource, 'fresh');
    const exdevDest = path.join(exdevOutput, 'fresh');
    const originalRename = fs.renameSync;
    const originalCopyFile = fs.copyFileSync;
    const renameExdev = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (path.resolve(String(to)) === path.resolve(exdevDest)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return originalRename(from, to);
    });
    const copyFail = t.mock.method(fs, 'copyFileSync', (from: fs.PathLike, to: fs.PathLike, mode?: number) => {
      if (String(to).endsWith('payload.txt')) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return originalCopyFile(from, to, mode);
    });
    try {
      assert.throws(() => replaceBundle(exdevBundle.zip, exdevDest), /disk full/);
    } finally {
      renameExdev.mock.restore();
      copyFail.mock.restore();
    }
    assert.equal(fs.existsSync(exdevDest), false, 'EXDEV copy failure must not leave a partial target directory');
    assert.equal(fs.existsSync(path.join(exdevOutput, 'fresh.zip')), false);

    // 8. EXDEV 跨设备复制成功后若删源失败，应触发已创建目标回滚，不留孤立目录
    const rmFailOutput = path.join(temporary, 'exdev-rm-out'); fs.mkdirSync(rmFailOutput);
    const rmFailSource = path.join(temporary, 'exdev-rm-src'); fs.mkdirSync(rmFailSource);
    const rmFailBundle = makeBundle(rmFailSource, 'fresh2');
    const rmFailDest = path.join(rmFailOutput, 'fresh2');
    const originalRm = fs.rmSync;
    const renameExdev2 = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (path.resolve(String(to)) === path.resolve(rmFailDest)) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return originalRename(from, to);
    });
    const rmFail = t.mock.method(fs, 'rmSync', (targetPath: fs.PathLike, options?: fs.RmOptions) => {
      if (String(targetPath).includes('.unpack-') && path.basename(String(targetPath)) === 'fresh2') {
        throw Object.assign(new Error('source busy'), { code: 'EBUSY' });
      }
      return originalRm(targetPath, options);
    });
    try {
      assert.throws(() => replaceBundle(rmFailBundle.zip, rmFailDest), /source busy/);
    } finally {
      renameExdev2.mock.restore();
      rmFail.mock.restore();
    }
    assert.equal(fs.existsSync(rmFailDest), false, 'EXDEV source-cleanup failure must roll back the newly created target');
    assert.equal(fs.existsSync(path.join(rmFailOutput, 'fresh2.zip')), false);
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test('package script entry guard accepts invocation through a Junction', { skip: process.platform !== 'win32', timeout: 120000 }, () => {
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-junction-'));
  try {
    const junction = path.join(temporary, 'repo-link');
    fs.symlinkSync(root, junction, 'junction');
    const output = path.join(temporary, '发布');
    const result = JSON.parse(execute(process.execPath,
      [path.join(junction, 'scripts/package-plugin.mjs'), '--output-dir', output], temporary));
    assert.equal(path.resolve(result.directory), path.join(output, `agy-for-codex-plugin-${read(path.join(root, 'package.json')).version}`));
    assert(fs.statSync(result.zip).isFile());
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test('Windows plugin ZIP relocates with metadata, production dependencies and original Skill', { skip: process.platform !== 'win32', timeout: 120000 }, async t => {
  const temporaryRoot = fs.realpathSync.native(os.tmpdir());
  const temporary = fs.mkdtempSync(path.join(temporaryRoot, 'agy 插件 包装-'));
  t.after(() => {
    const resolved = fs.realpathSync.native(temporary);
    assert.equal(path.dirname(resolved), temporaryRoot);
    assert(path.basename(resolved).startsWith('agy 插件 包装-'));
    const noLinks = (directory: string) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const target = path.join(directory, entry.name);
        assert(!fs.lstatSync(target).isSymbolicLink());
        if (entry.isDirectory()) noLinks(target);
      }
    };
    noLinks(resolved); fs.rmSync(resolved, { recursive: true, force: true });
  });
  const release = path.join(temporary, '发布 空格');
  const packed = JSON.parse(execute(process.execPath, ['scripts/package-plugin.mjs', '--output-dir', release], root));
  const { version } = read(path.join(root, 'package.json'));
  const name = 'agy-for-codex-plugin-' + version;
  const relocated = path.join(temporary, '解压 中文'); fs.mkdirSync(relocated);
  fs.copyFileSync(packed.zip, path.join(relocated, `${name}.zip`));
  const listing = execute(tar, ['-tf', `${name}.zip`], relocated).trim().split(/\r?\n/);
  assert(listing.includes(`${name}/.agents/plugins/marketplace.json`));
  assert(listing.includes(`${name}/install.ps1`));
  assert(listing.includes(`${name}/LICENSE`), 'ZIP root LICENSE missing');
  assert(listing.includes(`${name}/plugins/agy-for-codex/LICENSE`), 'installed plugin LICENSE missing');
  assert(listing.includes(`${name}/plugins/agy-for-codex/runtime/LICENSE`), 'runtime LICENSE missing');
  assert(listing.includes(`${name}/plugins/agy-for-codex/runtime/dist/task-worker.js`));
  assert(listing.every(entry => entry.startsWith(name + '/')));
  // 仅运行代码与依赖可进入 runtime，不夹带开发源码、用户状态或诊断目录。
  const prefix = `${name}/plugins/agy-for-codex/runtime/`;
  assert(!listing.some(entry => entry.startsWith(prefix) && /\.(?:[cm]?ts|map)$/.test(entry)), 'runtime contains build-only files');
  for (const entry of listing.filter(entry => entry.startsWith(prefix) && entry !== prefix)) {
    assert(['package.json', 'config.json', 'LICENSE', 'dist', 'node_modules'].includes(entry.slice(prefix.length).split('/')[0]), entry);
  }
  for (const dev of ['tsx', 'typescript', 'esbuild', '@esbuild']) {
    assert(!listing.some(entry => entry.startsWith(`${prefix}node_modules/${dev}/`)), dev);
  }
  assert(!listing.some(entry => /\/(audit|\.verify-out|\.gemini|\.codegraph|logs|\.env)(\/|$)/.test(entry)));
  execute(tar, ['-xf', `${name}.zip`], relocated);
  const directory = path.join(relocated, name), plugin = path.join(directory, 'plugins/agy-for-codex');
  const license = fs.readFileSync(path.join(root, 'LICENSE'));
  for (const target of [directory, plugin, path.join(plugin, 'runtime')]) {
    assert.deepEqual(fs.readFileSync(path.join(target, 'LICENSE')), license, 'each distributable scope retains the original license text');
  }
  const marketplace = read(path.join(directory, '.agents/plugins/marketplace.json'));
  const manifest = read(path.join(plugin, 'plugin.json'));
  assert.equal(path.resolve(directory, marketplace.plugins[0].source.path), plugin);
  assert.equal(manifest.name, 'agy-for-codex'); assert.equal(manifest.version, version);
  assert.equal(manifest.extensions['com.openai'].interface.displayName, 'agy for Codex');
  assert(!('hooks' in manifest.extensions['com.openai']));
  assert.deepEqual(fs.readFileSync(path.join(directory, 'install.ps1')), fs.readFileSync(path.join(root, 'plugin/install.ps1')));
  // DryRun 只打印命令，不调用任何客户端，也不要求本机已安装 codex；正式安装缺少 codex 时必须报错。
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const nodeShim = path.join(temporary, 'node-only-bin'); fs.mkdirSync(nodeShim);
  fs.writeFileSync(path.join(nodeShim, 'node.cmd'), `@echo off\r\n"${process.execPath}" %*\r\n`);
  const envWithoutCodex: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path')),
    PATH: [nodeShim, path.join(systemRoot, 'System32'), path.join(systemRoot, 'System32/WindowsPowerShell/v1.0')].join(';'),
  };
  const plan = execute(powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(directory, 'install.ps1'), '-DryRun'],
    directory, envWithoutCodex);
  assert.equal(plan.match(/> codex plugin marketplace add /g)?.length, 1, plan);
  assert.match(plan, /> codex plugin add agy-for-codex@agy-for-codex-local/);
  assert.throws(() => execute(powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(directory, 'install.ps1')],
    directory, envWithoutCodex), /Codex CLI/);
  assert.deepEqual(fs.readFileSync(path.join(plugin, 'skills/antigravity-delegation/SKILL.md')),
    fs.readFileSync(path.join(root, 'plugin/skills/antigravity-delegation/SKILL.md')));
  assert.deepEqual(read(path.join(plugin, 'runtime/config.json')), read(path.join(root, 'config.json')));
  for (const dependency of ['@modelcontextprotocol/sdk', 'zod']) {
    const target = path.join(plugin, 'runtime/node_modules', dependency);
    assert(fs.existsSync(path.join(target, 'package.json')));
    assert(fs.readdirSync(target).some(file => /^licen[cs]e/i.test(file)), `${dependency} license`);
  }
  assert.equal(read(path.join(plugin, 'runtime/package.json')).engines.node, '>=20');
  assert(!fs.readdirSync(release).some(entry => entry.startsWith('.plugin-build-')));

  await t.test('relocated MCP executes, resumes, reconnects and cancels without source/global runtime', { timeout: 90000 }, async () => {
    const fakeDirectory = path.join(temporary, '假 CLI'); fs.mkdirSync(fakeDirectory);
    for (const file of ['fake-agy.mjs', 'fake-agy-launcher.mjs', 'fake-agy-launcher.cs']) {
      fs.copyFileSync(path.join(root, 'test/fixtures', file), path.join(fakeDirectory, file));
    }
    const executable = path.join(fakeDirectory, 'fake-agy.exe');
    const compiler = path.join(fakeDirectory, 'compile.ps1');
    fs.writeFileSync(compiler, '$ErrorActionPreference="Stop"; Add-Type -Path $args[0] -OutputAssembly $args[1] -OutputType ConsoleApplication');
    execute(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-File', compiler, path.join(fakeDirectory, 'fake-agy-launcher.cs'), executable], temporary);
    const home = path.join(temporary, '用户 状态'), workspace = path.join(temporary, '项目 中文');
    fs.mkdirSync(path.join(home, 'AppData', 'Local'), { recursive: true }); fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'a.txt'), 'source');
    const starts = path.join(temporary, 'starts.txt');
    const server = read(path.join(plugin, 'mcp.json')).mcpServers['agy-for-codex'];
    assert.equal(server.command, 'node'); assert.equal(server.type, 'stdio');
    assert.deepEqual(server.args, ['${PLUGIN_ROOT}/runtime/dist/index.js']);
    const connect = async () => {
      const client = new Client({ name: 'relocated-plugin-test', version: '1' });
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
        TEMP: temporary, TMP: temporary, HOME: home, USERPROFILE: home, ANTIGRAVITY_MCP_STATE_HOME: home,
        AGY_PATH: executable, PLUGIN_TEST_NODE: process.execPath,
        PLUGIN_TEST_FAKE_SCRIPT: path.join(fakeDirectory, 'fake-agy-launcher.mjs'), TEST_MODEL_STARTS: starts,
      };
      const transport = new StdioClientTransport({ command: process.execPath,
        args: server.args.map((arg: string) => arg.replaceAll('${PLUGIN_ROOT}', plugin)), cwd: plugin, env, stderr: 'pipe' });
      let stderr = ''; transport.stderr?.on('data', chunk => { stderr += String(chunk); });
      try { await client.connect(transport); } catch (error) { await client.close(); throw new Error(`${error}: ${stderr}`); }
      return client;
    };
    const data = (result: unknown): TaskResult & Partial<TaskSummary> => {
      const response = result as { content: { text: string }[]; structuredContent: Record<string, unknown> };
      assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
      return (response.structuredContent.kind === 'task' ? response.structuredContent.data : response.structuredContent) as TaskResult & Partial<TaskSummary>;
    };
    const prompt = (options: unknown) => 'FIXTURE:' + JSON.stringify(options);
    const call = async (client: Client, name: string, args: Record<string, unknown>) => {
      const diagnostics = process.env.ANTIGRAVITY_TEST_DIAGNOSTICS === '1';
      if (diagnostics) console.error('[CI_PACKAGE_CALL_BEGIN]', name, args.task_id ?? '');
      const output = await client.callTool({ name, arguments: args });
      if (diagnostics) {
        const result = data(output);
        console.error('[CI_PACKAGE_CALL_END]', JSON.stringify({ tool: name, taskId: result.taskId, status: result.status,
          phase: result.currentPhase, managedProcess: result.managedProcess, errorCode: result.errorCode, errorMessage: result.errorMessage,
          ...(result.errorCode ? { stderrTail: result.stderrTail } : {}) }));
      }
      return output;
    };
    let client = await connect(); let activeId: string | undefined;
    try {
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(),
        ['antigravity_ask', 'antigravity_code', 'antigravity_status', 'antigravity_cancel_task'].sort());
      const ask = data(await call(client, 'antigravity_ask', { prompt: prompt({ response: '中文答案' }), workspace_dir: workspace }));
      assert.equal(ask.status, 'SUCCESS', JSON.stringify(ask)); assert.equal(ask.response, '中文答案');
      assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'source');
      const code = data(await call(client, 'antigravity_code', {
        prompt: prompt({ writes: { 'a.txt': 'generated' }, response: '已完成编码' }), workspace_dir: workspace,
      }));
      assert.equal(code.status, 'SUCCESS', JSON.stringify(code)); assert(code.conversationId);
      assert.equal(code.model, null); assert.equal(code.effort, null); assert.equal(code.autoApprove, true);
      assert.equal(code.rawLog, null); assert.deepEqual(code.usage, { input_tokens: 12, output_tokens: 4 });
      assert.equal(code.executionWorkspaceDir, workspace);
      const resumed = data(await call(client, 'antigravity_ask', {
        prompt: prompt({ response: '续接完成' }), workspace_dir: workspace, conversation_id: code.conversationId,
      }));
      assert.equal(resumed.status, 'SUCCESS'); assert.equal(resumed.conversationId, code.conversationId);
      assert.equal(resumed.model, null); assert.equal(resumed.effort, null);
      assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'generated');
      const active = data(await call(client, 'antigravity_code', {
        prompt: prompt({ hang: true, descendants: true, writes: { 'kept.txt': '保留改动' } }), workspace_dir: workspace, async_mode: true,
      }));
      activeId = active.taskId!; assert.equal(active.status, 'RUNNING');
      await until(() => fs.existsSync(path.join(workspace, 'descendant.pid')));
      const childPid = Number(fs.readFileSync(path.join(workspace, 'descendant.pid'), 'utf8'));
      await client.close(); client = await connect();
      const recovered = data(await call(client, 'antigravity_status', { task_id: activeId }));
      assert.equal(recovered.status, 'RUNNING'); assert(recovered.conversationId);
      const quiet = data(await call(client, 'antigravity_status', { task_id: activeId, after_revision: recovered.revision, view: 'summary' }));
      assert.equal(quiet.status, 'RUNNING'); assert.equal(quiet.summary, true);
      const cancelled = data(await call(client, 'antigravity_cancel_task', { task_id: activeId }));
      assert.equal(cancelled.status, 'CANCELLED'); assert.equal(cancelled.managedProcess, 'EXITED');
      assert.throws(() => process.kill(childPid, 0), (error: NodeJS.ErrnoException) => error.code === 'ESRCH');
      assert.equal(fs.readFileSync(path.join(workspace, 'kept.txt'), 'utf8'), '保留改动');
      const complete = data(await call(client, 'antigravity_status', { task_id: code.taskId! }));
      assert.equal(complete.response, code.response); assert.equal(complete.status, 'SUCCESS');
      assert.equal(fs.readFileSync(starts, 'utf8').trim().split('\n').length, 4, '重连和查询不重跑模型');
      assert(fs.readdirSync(path.join(home, '.gemini/antigravity-mcp-jobs-v1')).some(file => file.endsWith('.task.json')));
      assert(!fs.existsSync(path.join(home, '.gemini/config/plugins')), '普通任务不应安装任何 AGY 守卫插件');
      assert.deepEqual(fs.readdirSync(plugin).sort(), ['LICENSE', 'mcp.json', 'plugin.json', 'runtime', 'skills']);
      assert.deepEqual(fs.readdirSync(workspace).sort(), ['a.txt', 'descendant.pid', 'kept.txt']);
    } finally {
      if (activeId) await call(client, 'antigravity_cancel_task', { task_id: activeId });
      await client.close();
    }
  });
});

test('install.ps1 blocks legacy and existing marketplaces without mutating Codex', t => {
  if (process.platform !== 'win32') return t.skip('仅验证 Windows 插件安装脚本');
  const temporary = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'agy-install-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const bundle = path.join(temporary, 'bundle');
  fs.mkdirSync(path.join(bundle, 'plugins/agy-for-codex/runtime/dist'), { recursive: true });
  fs.writeFileSync(path.join(bundle, 'plugins/agy-for-codex/runtime/dist/index.js'), '');
  fs.copyFileSync(path.join(root, 'plugin/install.ps1'), path.join(bundle, 'install.ps1'));
  const bin = path.join(temporary, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node.cmd'), `@echo off\r\n"${process.execPath}" %*\r\n`);
  const fakeCodexScript = path.join(bin, 'fake-codex.mjs');
  fs.writeFileSync(fakeCodexScript, [
    'import fs from "node:fs";',
    'const args = process.argv.slice(2);',
    'if (args[0] === "plugin" && args[1] === "marketplace" && args[2] === "list") {',
    '  process.stdout.write(process.env.FAKE_CODEX_LIST || "MARKETPLACE ROOT\\n");',
    '  process.exit(0);',
    '}',
    'fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(args) + "\\n");',
  ].join('\n'));
  fs.writeFileSync(path.join(bin, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${fakeCodexScript}" %*\r\n`);
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const baseEnv: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'path')),
    PATH: [bin, path.join(systemRoot, 'System32'), path.join(systemRoot, 'System32/WindowsPowerShell/v1.0')].join(';'),
  };
  const runInstall = (listOutput: string, logFile: string) => execute(powershell,
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(bundle, 'install.ps1')],
    bundle, { ...baseEnv, FAKE_CODEX_LIST: listOutput, FAKE_CODEX_LOG: logFile });

  const legacyLog = path.join(temporary, 'legacy.log');
  assert.throws(
    () => runInstall('MARKETPLACE ROOT\nantigravity-local C:\\old\n', legacyLog),
    /antigravity-mcp@antigravity-local[\s\S]*codex plugin marketplace remove antigravity-local/,
  );
  assert(!fs.existsSync(legacyLog), '检测到旧市场时不得执行安装');

  const existingLog = path.join(temporary, 'existing.log');
  assert.throws(
    () => runInstall('MARKETPLACE ROOT\nagy-for-codex-local C:\\existing\n', existingLog),
    /agy-for-codex@agy-for-codex-local[\s\S]*codex plugin marketplace remove agy-for-codex-local/,
  );
  assert(!fs.existsSync(existingLog), '检测到同名市场时不得执行安装');

  const cleanLog = path.join(temporary, 'clean.log');
  runInstall('MARKETPLACE ROOT\nopenai-bundled C:\\bundled\n', cleanLog);
  const calls = fs.readFileSync(cleanLog, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(calls, [
    ['plugin', 'marketplace', 'add', bundle],
    ['plugin', 'add', 'agy-for-codex@agy-for-codex-local'],
  ]);
});
