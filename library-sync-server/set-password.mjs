#!/usr/bin/env node
/** Interactive local setup. Passwords never enter argv, logs, or the .env file. */
import { constants } from 'node:fs';
import { lstat, open, rename, link, unlink } from 'node:fs/promises';
import { isUtf8 } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitKeypressEvents } from 'node:readline';
import { hashLibraryPassword } from './password-auth.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_ENV_BYTES = 256 * 1024;
const HASH_PATTERN = /^scrypt-v1\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{64}$/;
const NOFOLLOW = constants.O_NOFOLLOW || 0;

export class PasswordSetupError extends Error {
  constructor(message, exitCode = 1) { super(message); this.name = 'PasswordSetupError'; this.exitCode = exitCode; }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

async function directoryChain(parent) {
  let current = parse(parent).root;
  const entries = [];
  for (const part of ['', ...relative(current, parent).split(sep).filter(Boolean)]) {
    if (part) current = join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new PasswordSetupError('配置目录不能是符号链接，且父目录必须已存在。');
    entries.push({ path: current, dev: info.dev, ino: info.ino });
  }
  return entries;
}

function sameChain(a, b) {
  return a.length === b.length && a.every((item, index) => item.path === b[index].path && item.dev === b[index].dev && item.ino === b[index].ino);
}

export async function inspectEnvironment(envPath) {
  if (typeof envPath !== 'string' || /[\x00-\x1f\x7f]/.test(envPath)) throw new PasswordSetupError('配置文件路径无效。');
  const target = resolve(envPath);
  const chain = await directoryChain(dirname(target));
  let before;
  try { before = await lstat(target); }
  catch (error) {
    if (error.code === 'ENOENT') return { target, chain, exists: false, data: Buffer.alloc(0) };
    throw error;
  }
  if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1) throw new PasswordSetupError('配置文件必须是普通文件，不能使用符号链接或硬链接。');
  if (before.size > MAX_ENV_BYTES) throw new PasswordSetupError('配置文件过大，未作更改。');
  const handle = await open(target, constants.O_RDONLY | NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!sameFile(before, opened) || !opened.isFile() || opened.nlink !== 1) throw new PasswordSetupError('配置文件正在变化，请稍后重试。');
    const data = await handle.readFile();
    const after = await handle.stat();
    if (data.length > MAX_ENV_BYTES || !sameFile(opened, after)) throw new PasswordSetupError('配置文件正在变化，请稍后重试。');
    if (!isUtf8(data)) throw new PasswordSetupError('配置文件需要使用 UTF-8 编码，未作更改。');
    return { target, chain, exists: true, data, info: after };
  } finally { await handle.close(); }
}

export function replacePasswordHash(text, hash) {
  if (!HASH_PATTERN.test(hash)) throw new PasswordSetupError('密码摘要格式无效，未写入配置。');
  const pattern = /^(\uFEFF?[ \t]*(?:export[ \t]+)?LIBRARY_PASSWORD_HASH[ \t]*=)([^\r\n]*)(\r?\n|$)/gm;
  const matches = [...text.matchAll(pattern)];
  if (matches.length > 1) throw new PasswordSetupError('配置中有重复的 LIBRARY_PASSWORD_HASH，请先合并重复项。');
  if (matches.length) {
    const oldValue = matches[0][2].trimStart();
    if (/^["'`]/.test(oldValue) && oldValue.indexOf(oldValue[0], 1) === -1) {
      throw new PasswordSetupError('原密码摘要使用了跨行值，请先整理为单行配置。');
    }
    const match = matches[0];
    return text.slice(0, match.index) + match[1] + hash + match[3] + text.slice(match.index + match[0].length);
  }
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const separator = text && text !== '\uFEFF' && !text.endsWith('\n') ? newline : '';
  return text + separator + 'LIBRARY_PASSWORD_HASH=' + hash + newline;
}

export async function savePasswordHash(snapshot, hash) {
  const updated = Buffer.from(replacePasswordHash(snapshot.data.toString('utf8'), hash), 'utf8');
  const checkUnchanged = async () => {
    const current = await inspectEnvironment(snapshot.target);
    if (!sameChain(snapshot.chain, current.chain) || snapshot.exists !== current.exists ||
        (snapshot.exists && (!sameFile(snapshot.info, current.info) || !snapshot.data.equals(current.data)))) {
      throw new PasswordSetupError('设置期间配置文件已被其他操作修改，本次未覆盖。');
    }
  };
  await checkUnchanged();
  const temporary = join(dirname(snapshot.target), `.library-password-${randomBytes(12).toString('hex')}.tmp`);
  let handle;
  try {
    handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
    await handle.chmod(0o600);
    await handle.writeFile(updated);
    await handle.sync();
    await handle.close(); handle = null;
    await checkUnchanged();
    if (snapshot.exists) await rename(temporary, snapshot.target);
    else await link(temporary, snapshot.target); // Atomically create without replacing a newly created file.
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export function readSecret(prompt, { input = process.stdin, output = process.stderr, signals = process } = {}) {
  if (!input.isTTY || typeof input.setRawMode !== 'function' || !output.isTTY) {
    return Promise.reject(new PasswordSetupError('请在本机交互式终端运行，密码不能通过参数或管道传入。'));
  }
  return new Promise((resolveSecret, reject) => {
    let value = '', done = false;
    const wasRaw = !!input.isRaw, wasPaused = input.isPaused(), wasFlowing = input.readableFlowing === true;
    const finish = error => {
      if (done) return;
      done = true;
      input.removeListener('keypress', onKey);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      signals.removeListener('SIGINT', onInterrupt);
      signals.removeListener('SIGTERM', onTerminate);
      try { input.setRawMode(wasRaw); } catch {}
      // stdin begins in a non-flowing, not-yet-paused state in a real terminal.
      // Restore that non-flowing state so the completed CLI can exit on its own.
      if (wasPaused || !wasFlowing) input.pause();
      output.write('\n');
      const result = value; value = '';
      error ? reject(error) : resolveSecret(result);
    };
    const onInterrupt = () => finish(new PasswordSetupError('已取消密码设置，配置未改动。', 130));
    const onTerminate = () => finish(new PasswordSetupError('已取消密码设置，配置未改动。', 143));
    const onEnd = () => finish(new PasswordSetupError('终端输入已结束，配置未改动。'));
    const onError = () => finish(new PasswordSetupError('终端输入失败，配置未改动。'));
    const onKey = (text, key = {}) => {
      if ((key.ctrl && ['c', 'd'].includes(key.name)) || key.name === 'escape') return onInterrupt();
      if (key.name === 'return' || key.name === 'enter') return finish();
      if (key.name === 'backspace') { value = Array.from(value).slice(0, -1).join(''); return; }
      if (key.ctrl && key.name === 'u') { value = ''; return; }
      if (key.ctrl || key.meta || !text || /[\x00-\x1f\x7f-\x9f]/.test(text)) return;
      if (Buffer.byteLength(value + text, 'utf8') > 512) return finish(new PasswordSetupError('密码过长，请使用 12–128 个字符。'));
      value += text;
    };
    try {
      emitKeypressEvents(input);
      input.on('keypress', onKey);
      input.on('end', onEnd);
      input.on('error', onError);
      signals.on('SIGINT', onInterrupt);
      signals.on('SIGTERM', onTerminate);
      output.write(prompt);
      input.setRawMode(true);
      input.resume();
    } catch { finish(new PasswordSetupError('无法启用终端隐藏输入，配置未改动。')); }
  });
}

export async function main(args = process.argv.slice(2), io = {}) {
  const output = io.output || process.stderr;
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    output.write('用法：node set-password.mjs [--env /本机私有配置/.env]\n密码将在终端隐藏输入两次，不接受明文密码参数。\n');
    return;
  }
  if (args.length && (args.length !== 2 || args[0] !== '--env' || !args[1])) {
    throw new PasswordSetupError('只支持 --env <配置文件路径>；密码需要在终端中输入。');
  }
  const snapshot = await inspectEnvironment(args[1] || join(HERE, '.env'));
  let first = await readSecret('设置书库密码（12–128 个字符，输入不回显）：', io);
  let second = await readSecret('再输入一次：', io);
  if (first !== second) { first = ''; second = ''; throw new PasswordSetupError('两次密码不一致，配置未改动。'); }
  let hash;
  try { hash = await hashLibraryPassword(first); }
  finally { first = ''; second = ''; }
  await savePasswordHash(snapshot, hash);
  output.write('已更新 LIBRARY_PASSWORD_HASH。请重启书库服务使新密码生效。\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const known = error instanceof PasswordSetupError;
    // Do not print argv, .env contents, crypto inputs, or stack traces.
    console.error(known ? error.message : '密码设置未完成，请检查密码长度、配置路径和文件权限。');
    process.exitCode = known ? error.exitCode : 1;
  });
}
