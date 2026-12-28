#!/usr/bin/env node
'use strict';

// 独立验收用。归档与发布工作流共用校验，不更改系统 PATH、发布目标或签名配置。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { verifyNsisArchive } = require('./verify-nsis-archive.cjs');

// 来自 verifyNsisArchive 锁定的官方 3.0.4.1 压缩包的 Bin/makensis.exe。
const compilerSha256 = 'e277b7378931b74392015f5ad6b1d744dcd8a347baa4480350a75ebeab8d8e3d';
const digest = data => createHash('sha256').update(data).digest('hex');

function checkHost({ platform, arch, type, machine, env }) {
  if (platform !== 'win32' || type !== 'Windows_NT' || arch !== 'x64' ||
      !/^(?:amd64|x86_64|x64)$/i.test(machine) || env.WINEPREFIX || env.WINELOADER) {
    throw Error('请在原生 Windows x64 环境中使用 Node 22 运行 NSIS 验收');
  }
}

function requireWindows() {
  checkHost({ platform: process.platform, arch: process.arch, type: os.type(), machine: os.machine(), env: process.env });
}

function verifyInstaller(bytes) {
  // 只检查可执行文件本身的 RT_MANIFEST，排除压缩内容、其他资源和文件尾的相似文本。
  const { NtExecutable, NtExecutableResource } = require(require.resolve('resedit', {
    paths: [path.join(__dirname, '../desktop')],
  }));
  const resources = NtExecutableResource.from(NtExecutable.from(bytes)).entries;
  const manifests = resources.filter(entry => entry.type === 24 && entry.id === 1);
  const marker = /<description>\s*Nullsoft Install System v3\.04\s*<\/description>/;
  if (!manifests.length || !manifests.every(entry => marker.test(Buffer.from(entry.bin).toString('utf8')))) {
    throw Error('Windows 安装器的应用清单没有匹配 NSIS v3.04');
  }
}

function probeCompiler(dir) {
  const compiler = path.resolve(dir, 'Bin', 'makensis.exe');
  if (!fs.lstatSync(compiler).isFile() || digest(fs.readFileSync(compiler)) !== compilerSha256) {
    throw Error('NSIS 编译器摘要不匹配，已停止执行');
  }
  requireWindows();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-nsis-'));
  try {
    const config = { cwd, env: { ...process.env, NSISDIR: path.resolve(dir) }, timeout: 60000, encoding: 'utf8' };
    const version = execFileSync(compiler, ['/VERSION'], config).trim();
    if (version !== 'v3.04') throw Error('NSIS 编译器版本不符');
    fs.writeFileSync(path.join(cwd, 'test.nsi'), 'Name "Local compiler check"\r\nOutFile "probe.exe"\r\nSection\r\nSectionEnd\r\n');
    execFileSync(compiler, ['/V4', '/INPUTCHARSET', 'UTF8', 'test.nsi'], config);
    const bytes = fs.readFileSync(path.join(cwd, 'probe.exe'));
    verifyInstaller(bytes);
    return { version, compilerSha256, bytes: bytes.length, probeSha256: digest(bytes) };
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

function prepareCompiler(archive, target) {
  if (fs.existsSync(target)) throw Error('NSIS 工具目录已存在，请指定新目录');
  // 先复制再校验，只让 7-Zip 读取实际核对的那份文件。目标必须全新，不接管已有工具目录。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-archive-'));
  try {
    const src = path.join(tmp, 'nsis.7z');
    fs.copyFileSync(archive, src, fs.constants.COPYFILE_EXCL);
    const archiveSha256 = verifyNsisArchive(src);
    requireWindows();
    fs.mkdirSync(target);
    execFileSync('7z.exe', ['x', '-y', src, '-o' + path.resolve(target)], { timeout: 60000 });
    return { archiveSha256, ...probeCompiler(target) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'prepare' && args.length === 2) {
    console.log(JSON.stringify(prepareCompiler(...args)));
  } else if (command === 'check' && args.length === 1) {
    const bytes = fs.readFileSync(args[0]);
    verifyInstaller(bytes);
    console.log(JSON.stringify({ runtime: 'NSIS v3.04', bytes: bytes.length, sha256: digest(bytes) }));
  } else {
    throw Error('用法 node scripts/verify-windows-nsis.cjs prepare <官方归档> <新目录> 或 check <安装包>');
  }
}

module.exports = { checkHost, prepareCompiler, probeCompiler, verifyInstaller };
