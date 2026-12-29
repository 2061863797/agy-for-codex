import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { crc32, createUtf8Zip, extractUtf8Zip, parseZipEntries } from './zip.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const PLUGIN_NAME = 'agy-for-codex';

function existingStat(target) {
  return fs.lstatSync(target, { throwIfNoEntry: false });
}

function rejectLink(target, label = target) {
  const stat = existingStat(target);
  if (stat?.isSymbolicLink()) throw new Error(`不处理链接：${label}`);
  return stat;
}

function checkTree(target) {
  const stat = rejectLink(target);
  if (!stat) throw new Error(`缺少文件或目录：${target}`);
  if (stat.isDirectory()) for (const entry of fs.readdirSync(target)) checkTree(path.join(target, entry));
  else if (!stat.isFile()) throw new Error(`不处理特殊文件：${target}`);
}

function copy(source, target, runtimeOnly = false) {
  const stat = rejectLink(source, source);
  if (!stat) throw new Error(`缺少复制源：${source}`);
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source)) copy(path.join(source, entry), path.join(target, entry), runtimeOnly);
  } else if (stat.isFile()) {
    // 插件只运行已构建的 JS；保留依赖的代码、数据和许可证，省去 TS 源码、声明和调试映射。
    if (!runtimeOnly || !/\.(?:[cm]?ts|map)$/.test(source)) fs.copyFileSync(source, target);
  } else throw new Error(`不复制特殊文件：${source}`);
}

function copyExclusive(source, target) {
  const stat = rejectLink(source, source);
  if (!stat) throw new Error(`缺少复制源：${source}`);
  if (stat.isDirectory()) {
    fs.mkdirSync(target);
    for (const entry of fs.readdirSync(source)) copyExclusive(path.join(source, entry), path.join(target, entry));
  } else if (stat.isFile()) {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  } else throw new Error(`不复制特殊文件：${source}`);
}

function removePath(target) {
  const stat = existingStat(target);
  if (!stat) return;
  if (stat.isSymbolicLink()) throw new Error(`不删除链接：${target}`);
  if (!stat.isDirectory() && !stat.isFile()) throw new Error(`不删除特殊文件：${target}`);
  fs.rmSync(target, { recursive: stat.isDirectory(), force: true });
}

function removeOwned(target, output) {
  const relative = path.relative(output, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('清理目标超出发布目录');
  removePath(target);
}

function ensureDirectory(target, label = target) {
  const stat = rejectLink(target, label);
  if (!stat || !stat.isDirectory()) throw new Error(`要求普通目录：${label}`);
  return stat;
}

function ensureFile(target, label = target) {
  const stat = rejectLink(target, label);
  if (!stat || !stat.isFile()) throw new Error(`要求普通文件：${label}`);
  return stat;
}

function zipEntryPath(relative) {
  return relative.split(path.sep).join('/');
}

function verifyDirectoryEntries(directory, output, parsedEntries) {
  const rootName = path.basename(directory);
  const entryMap = new Map(parsedEntries.map(entry => [entry.name, entry]));
  const seen = new Set();
  const walk = target => {
    const stat = rejectLink(target, target);
    if (!stat) throw new Error(`缺少插件目录项：${target}`);
    const relative = path.relative(output, target);
    const zipName = zipEntryPath(relative) + (stat.isDirectory() ? '/' : '');
    const expected = entryMap.get(zipName);
    if (!expected) throw new Error(`已有目录项不在 ZIP 中：${zipName}`);
    seen.add(zipName);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(target)) walk(path.join(target, entry));
    } else if (stat.isFile()) {
      const content = fs.readFileSync(target);
      if (content.length !== expected.size || crc32(content) !== expected.crc) {
        throw new Error(`已有文件内容与 ZIP 不一致：${zipName}`);
      }
    } else throw new Error(`已有目录含特殊文件：${target}`);
  };
  if (!entryMap.has(rootName + '/')) throw new Error('已有 ZIP 缺少插件根目录：' + rootName);
  walk(directory);
  for (const zipName of entryMap.keys()) {
    if (!seen.has(zipName)) throw new Error(`已有目录缺少 ZIP 条目：${zipName}`);
  }
}

/** Verify an existing directory/archive pair before it can be replaced. */
export function verifyExistingBundle(output, name, manifest) {
  const directory = path.join(output, name);
  const archive = path.join(output, `${name}.zip`);
  const directoryStat = existingStat(directory);
  const archiveStat = existingStat(archive);
  if (!directoryStat && !archiveStat) return false;
  if (!directoryStat || !archiveStat) throw new Error('已有插件目录与 ZIP 不成对，拒绝覆盖');
  ensureDirectory(directory);
  ensureFile(archive);
  const manifestFile = path.join(directory, 'plugins', PLUGIN_NAME, 'plugin.json');
  ensureFile(manifestFile);
  let existing;
  try { existing = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
  catch (error) { throw new Error('已有插件 manifest 无法读取：' + manifestFile, { cause: error }); }
  if (existing?.name !== manifest?.name || existing?.version !== manifest?.version) {
    throw new Error('已有目录不是本版本发布产物');
  }
  verifyDirectoryEntries(directory, output, parseZipEntries(archive).entries);
  return true;
}

function movePath(source, target, directory, onTargetCreated) {
  if (directory) {
    ensureDirectory(source);
    if (existingStat(target)) throw new Error(`替换目标已存在：${target}`);
    try {
      fs.renameSync(source, target);
      onTargetCreated?.();
      return;
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error;
    }
    let createdTarget = false;
    try {
      fs.mkdirSync(target);
      createdTarget = true;
      for (const entry of fs.readdirSync(source)) copyExclusive(path.join(source, entry), path.join(target, entry));
      checkTree(target);
    } catch (copyError) {
      if (createdTarget) {
        try { removePath(target); } catch { /* 保留原始跨设备复制错误。 */ }
      }
      throw copyError;
    }
    onTargetCreated?.();
    fs.rmSync(source, { recursive: true, force: true });
    return;
  }

  ensureFile(source);
  if (existingStat(target)) throw new Error(`替换目标已存在：${target}`);
  let createdTarget = false;
  try {
    // 单文件优先用硬链接做内核级原子非覆盖发布，避免外部并发创建目标时被静默覆盖。
    fs.linkSync(source, target);
    createdTarget = true;
  } catch (error) {
    if (!['EXDEV', 'ENOTSUP', 'ENOSYS', 'EPERM'].includes(error?.code ?? '')) throw error;
    try {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      createdTarget = true;
      ensureFile(target);
    } catch (copyError) {
      if (createdTarget) {
        try { removePath(target); } catch { /* 保留原始跨设备复制错误。 */ }
      }
      throw copyError;
    }
  }
  onTargetCreated?.();
  fs.unlinkSync(source);
}

function restorePath(backup, target, directory) {
  if (!existingStat(backup)) return;
  if (existingStat(target)) removePath(target);
  // Copying leaves the backup available to the operator when replacement fails.
  if (directory) copy(backup, target);
  else fs.copyFileSync(backup, target);
  if (directory) checkTree(target);
  else ensureFile(target);
}

function sameFileIdentity(left, right) {
  return left?.dev === right?.dev && left?.ino === right?.ino;
}

function aggregateErrors(errors, message) {
  if (!errors.length) return undefined;
  if (errors.length === 1) return errors[0];
  return new AggregateError(errors, message);
}

/** Replace a bundle while holding a sibling lock and retaining rollback copies on failure. */
export function replaceBundle(sourceZip, directory, beforeReplace) {
  const output = path.dirname(directory);
  const name = path.basename(directory);
  const archive = path.join(output, `${name}.zip`);
  const sourceResolved = path.resolve(sourceZip);
  const archiveResolved = path.resolve(archive);
  if (sourceResolved === archiveResolved) throw new Error('源 ZIP 不能与发布 ZIP 相同');
  ensureFile(sourceZip, sourceZip);
  fs.mkdirSync(output, { recursive: true });
  ensureDirectory(output, output);

  const temporary = fs.mkdtempSync(path.join(output, '.unpack-'));
  const extracted = path.join(temporary, name);
  const backup = temporary + '.backup';
  const backupZip = backup + '.zip';
  const lock = path.join(output, `.${name}.lock`);
  let lockFd;
  let lockIdentity;
  let movedOldDirectory = false;
  let movedOldArchive = false;
  let placedDirectory = false;
  let placedArchive = false;
  let mainError;
  let result;
  const cleanupErrors = [];
  try {
    extractUtf8Zip(sourceZip, temporary);
    const top = fs.readdirSync(temporary);
    if (top.length !== 1 || top[0] !== name) throw new Error('源 ZIP 必须只包含同名插件根目录');
    ensureDirectory(extracted, extracted);
    checkTree(extracted);
    const stagedManifestFile = path.join(extracted, 'plugins', PLUGIN_NAME, 'plugin.json');
    ensureFile(stagedManifestFile);
    let stagedManifest;
    try { stagedManifest = JSON.parse(fs.readFileSync(stagedManifestFile, 'utf8')); }
    catch (error) { throw new Error('源 ZIP manifest 无法读取', { cause: error }); }
    if (stagedManifest?.name !== PLUGIN_NAME || typeof stagedManifest?.version !== 'string') {
      throw new Error('源 ZIP manifest 无效');
    }

    lockFd = fs.openSync(lock, 'wx', 0o600);
    lockIdentity = fs.fstatSync(lockFd, { bigint: true });
    beforeReplace?.();
    const oldDirectory = existingStat(directory);
    const oldArchive = existingStat(archive);
    if (oldDirectory || oldArchive) verifyExistingBundle(output, name, stagedManifest);

    if (oldDirectory) movePath(directory, backup, true, () => { movedOldDirectory = true; });
    if (oldArchive) movePath(archive, backupZip, false, () => { movedOldArchive = true; });
    movePath(extracted, directory, true, () => { placedDirectory = true; });
    movePath(sourceZip, archive, false, () => { placedArchive = true; });

    try { removePath(backup); } catch (error) { console.error('清理插件旧目录备份失败：', error); }
    try { removePath(backupZip); } catch (error) { console.error('清理插件旧 ZIP 备份失败：', error); }
    result = { directory, zip: archive };
  } catch (error) {
    mainError = error;
    const rollbackErrors = [];
    try { if (placedArchive) removePath(archive); } catch (cause) { rollbackErrors.push(cause); }
    try { if (placedDirectory) removePath(directory); } catch (cause) { rollbackErrors.push(cause); }
    try { if (movedOldDirectory) restorePath(backup, directory, true); } catch (cause) { rollbackErrors.push(cause); }
    try { if (movedOldArchive) restorePath(backupZip, archive, false); } catch (cause) { rollbackErrors.push(cause); }
    if (movedOldDirectory || movedOldArchive) {
      const preserved = [movedOldDirectory ? backup : undefined, movedOldArchive ? backupZip : undefined].filter(Boolean).join('、');
      const detail = ` 可恢复备份路径：${preserved}`;
      mainError = rollbackErrors.length
        ? new AggregateError([error, ...rollbackErrors], '插件替换失败，回滚也失败。' + detail)
        : new Error(String(error instanceof Error ? error.message : error) + detail, { cause: error });
    } else if (rollbackErrors.length) {
      mainError = new AggregateError([error, ...rollbackErrors], '插件替换失败，清理新产物也失败。');
    }
  } finally {
    try { removePath(temporary); } catch (error) { cleanupErrors.push(error); }
    if (lockFd !== undefined) {
      try {
        const current = fs.lstatSync(lock, { bigint: true });
        if (!sameFileIdentity(current, lockIdentity)) throw new Error('插件锁文件身份已变化，拒绝删除：' + lock);
        fs.closeSync(lockFd);
        lockFd = undefined;
        fs.unlinkSync(lock);
      } catch (error) {
        try { fs.closeSync(lockFd); } catch (closeError) { cleanupErrors.push(closeError); }
        lockFd = undefined;
        cleanupErrors.push(error);
      }
    }
  }
  if (cleanupErrors.length) {
    if (mainError) throw new AggregateError([mainError, ...cleanupErrors], '插件替换后清理失败。');
    throw aggregateErrors(cleanupErrors, '插件替换后清理失败。');
  }
  if (mainError) throw mainError;
  return result;
}

function npmCli(run) {
  const locations = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')];
  if (!locations.some(value => value && fs.existsSync(value))) {
    const npm = run('where.exe', ['npm.cmd']).trim().split(/\r?\n/)[0];
    locations.push(path.join(path.dirname(npm), 'node_modules/npm/bin/npm-cli.js'));
  }
  const found = locations.find(value => value && fs.existsSync(value));
  if (!found) throw new Error('未找到 npm CLI；请安装带 npm 的 Node.js。');
  return found;
}

function entryPath(file) {
  let resolved = path.resolve(file);
  try { resolved = fs.realpathSync.native(resolved); }
  catch { /* 不存在或暂时不可访问时沿用绝对路径。 */ }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--output-dir')) throw new Error('用法：node scripts/package-plugin.mjs [--output-dir 目录]');
  if (process.platform !== 'win32') throw new Error('本打包脚本使用 Windows 自带 tar.exe。');
  const output = path.resolve(args[1] ?? path.join(root, 'release'));
  const name = `${PLUGIN_NAME}-plugin-${pkg.version}`;
  const destination = path.join(output, name);
  const archive = path.join(output, `${name}.zip`);
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const run = (command, arguments_, cwd = root) => execFileSync(command, arguments_, {
    cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true,
  });

  for (const file of ['dist/index.js', 'dist/task-worker.js', 'config.json', 'LICENSE', 'plugin/skills/antigravity-delegation/SKILL.md', 'plugin/install.ps1']) {
    if (!fs.existsSync(path.join(root, file))) throw new Error(`缺少 ${file}；先构建并准备插件。`);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin/plugin.json'), 'utf8'));
  if (manifest.version !== pkg.version || manifest.name !== PLUGIN_NAME || pkg.name !== PLUGIN_NAME) {
    throw new Error('插件与包版本或名称不一致');
  }
  fs.mkdirSync(output, { recursive: true });
  ensureDirectory(output, output);
  const staging = fs.mkdtempSync(path.join(output, '.plugin-build-'));
  try {
    // npm 从已安装依赖中收集生产依赖闭包；离线打包，不安装依赖、不运行生命周期脚本。
    const packed = JSON.parse(run(process.execPath, [npmCli(run), 'pack', '--offline', '--ignore-scripts', '--json',
      '--cache', path.join(staging, 'npm-cache'), '--pack-destination', staging]))[0];
    // 部分 Windows tar 使用系统代码页解码参数；工作目录走原生路径，参数仅用 ASCII 相对路径。
    const entries = run(tar, ['-tf', packed.filename], staging).trim().split(/\r?\n/);
    if (entries.some(entry => !entry.startsWith('package/') || entry.split('/').includes('..'))) throw new Error('npm 包路径无效');
    const unpack = path.join(staging, 'unpack'); fs.mkdirSync(unpack);
    run(tar, ['-xf', packed.filename, '-C', 'unpack'], staging);
    const npmPackage = path.join(unpack, 'package'); checkTree(npmPackage);
    const bundle = path.join(staging, name);
    const plugin = path.join(bundle, 'plugins', PLUGIN_NAME);
    const runtime = path.join(plugin, 'runtime');
    fs.mkdirSync(runtime, { recursive: true });
    for (const entry of ['plugin.json', 'mcp.json', 'skills']) copy(path.join(root, 'plugin', entry), path.join(plugin, entry));
    for (const entry of ['config.json', 'LICENSE', 'dist', 'node_modules']) copy(path.join(npmPackage, entry), path.join(runtime, entry), true);
    copy(path.join(root, 'LICENSE'), path.join(plugin, 'LICENSE'));
    copy(path.join(root, 'LICENSE'), path.join(bundle, 'LICENSE'));
    const { name: runtimeName, version, description, type, main, engines, license, dependencies } = pkg;
    fs.writeFileSync(path.join(runtime, 'package.json'), JSON.stringify({ name: runtimeName, version, description,
      type, main, engines, license, dependencies }, null, 2) + '\n');
    // Codex 本地市场目录。
    fs.mkdirSync(path.join(bundle, '.agents/plugins'), { recursive: true });
    fs.copyFileSync(path.join(root, 'plugin/marketplace.json'), path.join(bundle, '.agents/plugins/marketplace.json'));
    fs.copyFileSync(path.join(root, 'plugin/install.ps1'), path.join(bundle, 'install.ps1'));
    fs.copyFileSync(path.join(root, 'plugin/README.md'), path.join(bundle, 'README.md'));
    if (!packed.bundled?.includes('@modelcontextprotocol/sdk') || !packed.bundled?.includes('zod')) throw new Error('npm 未包含必要生产依赖');
    const zip = path.join(staging, `${name}.zip`);
    createUtf8Zip(staging, name, zip);
    replaceBundle(zip, destination, () => {
      if (existingStat(destination) || existingStat(archive)) verifyExistingBundle(output, name, manifest);
    });
    console.log(JSON.stringify({ directory: destination, zip: archive, zipBytes: fs.statSync(archive).size,
      bundledPackages: packed.bundled.length }, null, 2));
  } finally { removeOwned(staging, output); }
}

if (process.argv[1] && entryPath(process.argv[1]) === entryPath(fileURLToPath(import.meta.url))) main();
