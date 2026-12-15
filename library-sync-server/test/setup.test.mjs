import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, writeFile, stat, chmod, symlink, link, mkdir, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectEnvironment, replacePasswordHash, savePasswordHash, readSecret, main } from '../set-password.mjs';
import { verifyLibraryPassword } from '../password-auth.mjs';

const SAMPLE_HASH = `scrypt-v1$32768$8$3$${'01'.repeat(16)}$${'02'.repeat(32)}`;

async function temporary(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'raven-password-setup-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function terminal({ raw = false, paused = true, tty = true } = {}) {
  const input = new EventEmitter();
  input.isTTY = tty; input.isRaw = raw; input.paused = paused; input.readableFlowing = !paused; input.rawHistory = [];
  input.setRawMode = value => { input.isRaw = value; input.rawHistory.push(value); return input; };
  input.isPaused = () => input.paused;
  input.pause = () => { input.paused = true; input.readableFlowing = false; return input; };
  input.resume = () => { input.paused = false; input.readableFlowing = true; return input; };
  const output = { isTTY: tty, content: '', onWrite: null,
    write(value) { this.content += value; this.onWrite?.(value); return true; } };
  const signals = new EventEmitter();
  return { input, output, signals };
}

function type(tty, text) {
  for (const character of text) tty.input.emit('keypress', character, { name: character });
  tty.input.emit('keypress', '\r', { name: 'return' });
}

function restored(tty, raw = false, paused = true) {
  assert.equal(tty.input.isRaw, raw);
  assert.equal(tty.input.isPaused(), paused);
  assert.equal(tty.input.listenerCount('keypress'), 0);
  assert.equal(tty.input.listenerCount('end'), 0);
  assert.equal(tty.input.listenerCount('error'), 0);
  assert.equal(tty.signals.listenerCount('SIGINT'), 0);
  assert.equal(tty.signals.listenerCount('SIGTERM'), 0);
}

test('updates only the hash line and preserves BOM, CRLF and unrelated settings', () => {
  const before = '\uFEFFGITHUB_TOKEN=synthetic-test-only\r\n# comment\r\nexport LIBRARY_PASSWORD_HASH=old\r\nPORT=8080\r\n';
  const expected = before.replace('LIBRARY_PASSWORD_HASH=old', 'LIBRARY_PASSWORD_HASH=' + SAMPLE_HASH);
  assert.equal(replacePasswordHash(before, SAMPLE_HASH), expected);
  assert.equal(replacePasswordHash('\uFEFFLIBRARY_PASSWORD_HASH=old\r\n', SAMPLE_HASH), '\uFEFFLIBRARY_PASSWORD_HASH=' + SAMPLE_HASH + '\r\n');
});

test('adds a missing hash without joining lines and refuses ambiguous or injected values', () => {
  assert.equal(replacePasswordHash('PORT=8080', SAMPLE_HASH), 'PORT=8080\nLIBRARY_PASSWORD_HASH=' + SAMPLE_HASH + '\n');
  assert.equal(replacePasswordHash('\uFEFF', SAMPLE_HASH), '\uFEFFLIBRARY_PASSWORD_HASH=' + SAMPLE_HASH + '\n');
  assert.throws(() => replacePasswordHash('LIBRARY_PASSWORD_HASH=a\nLIBRARY_PASSWORD_HASH=b\n', SAMPLE_HASH), /重复/);
  assert.throws(() => replacePasswordHash('LIBRARY_PASSWORD_HASH="one\ntwo"\n', SAMPLE_HASH), /跨行/);
  assert.throws(() => replacePasswordHash('PORT=8080\n', SAMPLE_HASH + '\nPORT=9999'), /格式/);
});

test('new and existing .env files are private and preserve unrelated bytes', async t => {
  const directory = await temporary(t), target = join(directory, '.env');
  await savePasswordHash(await inspectEnvironment(target), SAMPLE_HASH);
  assert.equal(await readFile(target, 'utf8'), 'LIBRARY_PASSWORD_HASH=' + SAMPLE_HASH + '\n');
  if (process.platform !== 'win32') assert.equal((await stat(target)).mode & 0o777, 0o600);
  await writeFile(target, '\uFEFFGITHUB_TOKEN=synthetic-test-only\r\nPORT=8080\r\n', { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(target, 0o644);
  await savePasswordHash(await inspectEnvironment(target), SAMPLE_HASH);
  assert.equal(await readFile(target, 'utf8'), '\uFEFFGITHUB_TOKEN=synthetic-test-only\r\nPORT=8080\r\nLIBRARY_PASSWORD_HASH=' + SAMPLE_HASH + '\r\n');
  if (process.platform !== 'win32') assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.equal((await stat(target)).nlink, 1);
});

test('refuses symlink targets, symlink parents and hardlinked configuration files', async t => {
  const directory = await temporary(t), destination = join(directory, 'original.env'), symbolic = join(directory, '.env');
  await writeFile(destination, 'PORT=8080\n');
  await symlink(destination, symbolic);
  await assert.rejects(inspectEnvironment(symbolic), /链接/);
  assert.equal(await readFile(destination, 'utf8'), 'PORT=8080\n');
  const child = join(directory, 'real'); await mkdir(child);
  const parentLink = join(directory, 'linked'); await symlink(child, parentLink, 'dir');
  await assert.rejects(inspectEnvironment(join(parentLink, '.env')), /链接/);
  const hardlinked = join(directory, 'second.env'); await link(destination, hardlinked);
  await assert.rejects(inspectEnvironment(hardlinked), /链接/);
});

test('does not overwrite configuration changed or created after the initial inspection', async t => {
  const directory = await temporary(t), target = join(directory, '.env');
  const missing = await inspectEnvironment(target);
  await writeFile(target, 'PORT=9090\n');
  await assert.rejects(savePasswordHash(missing, SAMPLE_HASH), /修改/);
  const existing = await inspectEnvironment(target);
  await writeFile(target, 'PORT=9191\n');
  await assert.rejects(savePasswordHash(existing, SAMPLE_HASH), /修改/);
  assert.equal(await readFile(target, 'utf8'), 'PORT=9191\n');
});

test('hidden input preserves spaces and Unicode, supports backspace, and restores terminal', async () => {
  const tty = terminal();
  const pending = readSecret('密码：', tty);
  for (const character of '  输入测试🙂x') tty.input.emit('keypress', character, { name: character });
  tty.input.emit('keypress', '\u007f', { name: 'backspace' });
  tty.input.emit('keypress', '\r', { name: 'return' });
  assert.equal(await pending, '  输入测试🙂');
  assert.equal(tty.output.content, '密码：\n');
  restored(tty);
});

test('restores an initially non-flowing terminal so the process can exit after setup', async () => {
  const tty = terminal({ paused: false });
  tty.input.readableFlowing = null;
  const pending = readSecret('密码：', tty);
  type(tty, 'test-only-text');
  assert.equal(await pending, 'test-only-text');
  restored(tty, false, true);
});

test('cancel, signals, input errors, EOF, and long input restore terminal state', async t => {
  const cases = [
    ['ctrl-c', tty => tty.input.emit('keypress', '\x03', { name: 'c', ctrl: true })],
    ['sigint', tty => tty.signals.emit('SIGINT')],
    ['sigterm', tty => tty.signals.emit('SIGTERM')],
    ['eof', tty => tty.input.emit('end')],
    ['error', tty => tty.input.emit('error', new Error('synthetic input error'))],
    ['long', tty => tty.input.emit('keypress', 'a'.repeat(513), {})],
  ];
  for (const [name, trigger] of cases) await t.test(name, async () => {
    const tty = terminal({ raw: true, paused: false });
    const pending = readSecret('密码：', tty);
    tty.input.emit('keypress', 'never-echo-this', {});
    trigger(tty);
    await assert.rejects(pending);
    assert.equal(tty.output.content, '密码：\n');
    restored(tty, true, false);
  });
});

test('rejects noninteractive input and password arguments without echoing their values', async () => {
  const tty = terminal({ tty: false });
  await assert.rejects(readSecret('密码：', tty), /交互式终端/);
  const argument = 'do-not-echo-this-argument';
  await assert.rejects(main(['--password', argument], tty), error => !error.message.includes(argument));
  assert.equal(tty.output.content, '');
});

test('a mismatch leaves the existing .env byte-for-byte unchanged', async t => {
  const directory = await temporary(t), target = join(directory, '.env');
  const original = 'GITHUB_TOKEN=synthetic-test-only\nPORT=8080\n';
  await writeFile(target, original);
  const tty = terminal();
  tty.output.onWrite = value => {
    if (value.startsWith('设置书库密码')) queueMicrotask(() => type(tty, 'first-password-for-test'));
    if (value === '再输入一次：') queueMicrotask(() => type(tty, 'different-password-for-test'));
  };
  await assert.rejects(main(['--env', target], tty), /不一致/);
  assert.equal(await readFile(target, 'utf8'), original);
  restored(tty);
});

test('interactive setup stores a verifiable hash and never echoes password, hash, or existing token', async t => {
  const directory = await temporary(t), target = join(directory, '.env');
  const secret = '  本机书库测试口令 twelve words  ';
  await writeFile(target, 'GITHUB_TOKEN=synthetic-test-only\nPORT=8080\n');
  const tty = terminal();
  tty.output.onWrite = value => {
    if (value.startsWith('设置书库密码') || value === '再输入一次：') queueMicrotask(() => type(tty, secret));
  };
  await main(['--env', target], tty);
  const content = await readFile(target, 'utf8');
  const hash = content.match(/^LIBRARY_PASSWORD_HASH=(.+)$/m)?.[1];
  assert(hash);
  assert(await verifyLibraryPassword(secret, hash));
  assert(!content.includes(secret));
  assert(content.startsWith('GITHUB_TOKEN=synthetic-test-only\nPORT=8080\n'));
  assert(!tty.output.content.includes(secret));
  assert(!tty.output.content.includes(hash));
  assert(!tty.output.content.includes('synthetic-test-only'));
  restored(tty);
});
