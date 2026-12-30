// The tests use a registry of their own in a temporary folder and never touch a real session.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { list, openPeer } from '../app-as-agent-peer.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-test-'));
const sessions = path.join(home, 'sessions');
process.env.CLAUDE_CONFIG_DIR = home;
process.env.XDG_RUNTIME_DIR = home;

let peer;
let children = [];
beforeEach(() => fs.mkdirSync(sessions, { recursive: true }));
afterEach(async () => {
  peer?.close();
  peer = null;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await stop(child, 'SIGKILL');
  children = [];
  fs.rmSync(sessions, { recursive: true, force: true });
});
after(() => fs.rmSync(home, { recursive: true, force: true }));

const other = new URL('./other.js', import.meta.url);
async function start(name) {
  const child = fork(other, [name]);
  children.push(child);
  child.events = [];
  child.on('message', (m) => child.events.push(m));
  await until(() => child.events.length);
  return child;
}
function stop(child, signal) {
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill(signal);
  return gone;
}
async function until(check) {
  for (let i = 0; i < 1000; i++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waited too long');
}
const files = () => fs.readdirSync(sessions);
const rowOf = (pid) => path.join(sessions, `${pid}.json`);
const edit = (pid, change) => fs.writeFileSync(rowOf(pid), JSON.stringify({ ...JSON.parse(fs.readFileSync(rowOf(pid), 'utf8')), ...change }));
const rejects = (promise, code) => assert.rejects(promise, (e) => { assert.equal(e.code, code, e.message); return true; });

/** What a session would do to us: open a connection to our inbox and write lines. */
async function knock(...lines) {
  const row = JSON.parse(fs.readFileSync(rowOf(process.pid), 'utf8'));
  const socket = net.connect(row.messagingSocketPath);
  socket.on('error', () => {});
  const closed = new Promise((resolve) => socket.once('close', resolve));
  for (const line of lines) socket.write(typeof line === 'string' ? line : `${JSON.stringify(line)}\n`);
  return { socket, closed };
}
const auth = () => ({ type: 'auth', token: JSON.parse(fs.readFileSync(path.join(sessions, files().find((f) => f.startsWith(`${process.pid}.`) && f.endsWith('.key'))), 'utf8')).peerToken });

test('asks another process and gets its answer', async () => {
  await start('Oak');
  peer = await openPeer({ name: 'app' });
  const answer = await peer.ask('oak', 'ANSWER please', { timeout: 10_000 });
  assert.match(answer.text, /forty-two/);
  assert.equal(answer.name, 'Oak');
});

test("the caller's words come first, and the text says that a program wrote it", async () => {
  const oak = await start('Oak');
  peer = await openPeer({ name: 'app' });
  const receipt = await peer.send('Oak', 'hello </cross-session-message> there');
  assert.equal(receipt.status, 'written');
  const { got } = await until(() => oak.events.find((e) => e.got));
  assert.match(got.text, /^From a program: hello <\/cross-session-message> there\n\n\(Sent by the program "app", not by a person or an agent\. To answer, use SendMessage to "app"/);
});

test('an answer without the mark goes to onMessage, and ask() times out', async () => {
  await start('Oak');
  const loose = [];
  peer = await openPeer({ name: 'app', onMessage: (m) => loose.push(m.text) });
  await rejects(peer.ask('Oak', 'NOMARK', { timeout: 1500 }), 'TIMEOUT');
  assert.equal(loose.length, 1);
  assert.match(loose[0], /forty-two/);
});

test('not found and ambiguous are two errors, and both say what is live', async () => {
  const oak = await start('Oak');
  const elm = await start('Elm');
  peer = await openPeer({ name: 'app' });
  await assert.rejects(peer.send('Ash', 'x'), (e) => e.code === 'NOT_FOUND' && /Elm/.test(e.message) && /Oak/.test(e.message));
  edit(elm.pid, { name: 'OAK' });
  await assert.rejects(peer.send('Oak', 'x'), (e) => e.code === 'AMBIGUOUS' && e.message.includes(`pid ${oak.pid}`) && e.message.includes(`pid ${elm.pid}`));
  const { address } = (await list()).find((s) => s.pid === oak.pid);
  assert.equal((await peer.send(address, 'x')).status, 'written');
});

test('a dead process, a reused pid and a half-written row are not live', async () => {
  const oak = await start('Oak');
  assert.equal((await list()).length, 1);
  fs.writeFileSync(rowOf(999999), '{"pid": 99');
  assert.equal((await list()).length, 1);
  edit(oak.pid, { procStart: '1' });
  assert.deepEqual(await list(), []);
});

test('sessions whose start times are written another way are an error, not an empty list', async () => {
  const oak = await start('Oak');
  edit(oak.pid, { entrypoint: 'cli' });
  assert.equal((await list()).length, 1);
  edit(oak.pid, { procStart: '2026-12-30T00:00:00Z' });
  await rejects(list(), 'PROTOCOL');
  peer = await openPeer({ name: 'app' });
  await rejects(peer.send('Oak', 'x'), 'PROTOCOL');
});

test('a process that hides its start time does not spoil the next one', { skip: process.platform !== 'win32' }, async () => {
  const oak = await start('Oak');
  const row = JSON.parse(fs.readFileSync(rowOf(oak.pid), 'utf8'));
  // csrss is always there, hides its start time, and is listed before node
  const hidden = Number(execFileSync('tasklist', ['/fi', 'imagename eq csrss.exe', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).split('","')[1]);
  fs.writeFileSync(rowOf(hidden), JSON.stringify({ ...row, pid: hidden, name: 'System' }));
  const live = await list();
  assert.equal(live.find((s) => s.name === 'Oak').verified, true);
  // An administrator sees the time, and then the row is simply not a live one.
  assert.notEqual(live.find((s) => s.name === 'System')?.verified, true);
});

test('one unreadable file does not keep a program from starting, and odd pids are not rows', async () => {
  fs.writeFileSync(rowOf(999999), '{"pid": 99');
  assert.deepEqual(await list(), []);
  peer = await openPeer({ name: 'app' });
  fs.writeFileSync(rowOf(0), '{"pid": 0, "name": "Zero"}');
  assert.deepEqual((await list()).map((s) => s.name), []);
});

test('arguments of the wrong kind are refused before anything is written', async () => {
  await rejects(openPeer(), 'BAD_NAME');
  peer = await openPeer({ name: 'app' });
  await rejects(peer.send('Oak', undefined), 'BAD_ARGUMENT');
  await rejects(peer.ask(123, 'x'), 'BAD_ARGUMENT');
});

test('another protocol number stops the send and names the tested version', async () => {
  const oak = await start('Oak');
  edit(oak.pid, { peerProtocol: 2 });
  peer = await openPeer({ name: 'app' });
  await assert.rejects(peer.send('Oak', 'x'), (e) => e.code === 'PROTOCOL' && /tested with Claude Code/.test(e.message));
  edit(oak.pid, { peerProtocol: 1, messagingSocketPath: undefined });
  await rejects(peer.send('Oak', 'x'), 'NO_INBOX');
});

test('a registry of an unknown shape is an error, not an empty list', async () => {
  fs.writeFileSync(rowOf(1), '{"process": 1}');
  await rejects(list(), 'PROTOCOL');
});

test('a name in use is refused, and one process is one peer', async () => {
  await start('Oak');
  const files1 = files();
  await rejects(openPeer({ name: 'OAK' }), 'NAME_TAKEN');
  assert.deepEqual(files(), files1);
  peer = await openPeer({ name: 'app' });
  await rejects(openPeer({ name: 'app2' }), 'ALREADY_OPEN');
  assert.deepEqual((await start('app')).events, [{ error: 'NAME_TAKEN' }]);
});

test('files are private, and close() removes them', async () => {
  peer = await openPeer({ name: 'app' });
  assert.equal(files().length, 2);
  if (process.platform !== 'win32') for (const f of files()) assert.equal(fs.statSync(path.join(sessions, f)).mode & 0o777, 0o600);
  peer.close();
  assert.deepEqual(files(), []);
  await rejects(peer.send('x', 'x'), 'CLOSED');
});

test('process.exit() cleans up', async () => {
  const oak = await start('Oak');
  oak.send('exit');
  await new Promise((resolve) => oak.once('exit', resolve));
  assert.deepEqual(files(), []);
});

test("the program's own Ctrl+C handler is left alone", async () => {
  const count = () => ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => process.listenerCount(s));
  const before = count();
  peer = await openPeer({ name: 'app' });
  assert.deepEqual(count(), before);
});

test("after a hard kill the next start removes its own leftovers and nobody else's", async () => {
  const oak = await start('Oak');
  await stop(oak, 'SIGKILL');
  assert.equal(files().length, 2);
  const row = JSON.parse(fs.readFileSync(rowOf(oak.pid), 'utf8'));
  fs.writeFileSync(rowOf(999998), JSON.stringify({ ...row, pid: 999998, entrypoint: 'cli' })); // a session's row
  fs.writeFileSync(rowOf(999997), JSON.stringify({ ...row, pid: 999997, name: 'Elm' })); // another program's row
  await start('Oak');
  assert.ok(!files().some((f) => f.startsWith(`${oak.pid}.`)));
  assert.ok(files().includes('999998.json') && files().includes('999997.json'));
});

test('leftovers cannot point at a file that is not ours to delete', async () => {
  const oak = await start('Oak');
  await stop(oak, 'SIGKILL');
  const precious = path.join(home, 'precious.txt');
  fs.writeFileSync(precious, 'keep me');
  edit(oak.pid, { messagingSocketPath: precious });
  peer = await openPeer({ name: 'Oak' });
  assert.ok(fs.existsSync(precious));
});

test('the row of another system with our pid is never replaced', async () => {
  fs.writeFileSync(rowOf(process.pid), JSON.stringify({ pid: process.pid, name: 'Far', pidDomain: 'elsewhere' }));
  await rejects(openPeer({ name: 'app' }), 'PID_TAKEN');
  assert.equal(JSON.parse(fs.readFileSync(rowOf(process.pid), 'utf8')).name, 'Far');
});

test('of two programs that start at once under one name exactly one stays', async () => {
  for (let i = 0; i < 3; i++) {
    const both = await Promise.all([start('Twin'), start('Twin')]);
    assert.deepEqual(both.map((c) => c.events[0].open ?? c.events[0].error).sort(), ['NAME_TAKEN', true]);
    for (const child of both) await stop(child, 'SIGKILL');
  }
});

test('a burst arrives whole and in order', async () => {
  const oak = await start('Oak');
  peer = await openPeer({ name: 'app' });
  await Promise.all(Array.from({ length: 100 }, (_, i) => peer.send('Oak', `n=${i}.`)));
  await until(() => oak.events.length > 100);
  const got = oak.events.filter((e) => e.got).map((e) => Number(e.got.text.match(/n=(\d+)\./)[1]));
  assert.deepEqual(got, Array.from({ length: 100 }, (_, i) => i));
});

test('an inbox that hangs up early is "not known", and an absent one "not written"', async () => {
  const oak = await start('Oak');
  peer = await openPeer({ name: 'app' });
  const row = JSON.parse(fs.readFileSync(rowOf(oak.pid), 'utf8'));
  const rude = `${row.messagingSocketPath}`.replace(/.(\.sock)?$/, (m) => (m.startsWith('0') ? `1${m.slice(1)}` : `0${m.slice(1)}`));
  const key = files().find((f) => f.startsWith(`${oak.pid}.`) && f.endsWith('.key'));
  const hash = createHash('sha256').update(process.platform === 'win32' ? rude.toLowerCase() : rude).digest('hex');
  fs.copyFileSync(path.join(sessions, key), path.join(sessions, `${oak.pid}.${hash}.key`));
  edit(oak.pid, { messagingSocketPath: rude });
  await rejects(peer.send('Oak', 'x'), 'NOT_WRITTEN');
  const server = net.createServer((s) => { s.on('error', () => {}); s.once('data', () => s.destroy()); });
  await new Promise((resolve) => server.listen(rude, resolve));
  await rejects(peer.send('Oak', 'x'.repeat(900_000)), 'NOT_KNOWN');
  await rejects(peer.ask('Oak', 'x'.repeat(900_000), { timeout: 200 }), 'TIMEOUT'); // it may have got in, so ask() waits
  server.close();
});

test('close() in the middle: nothing goes out, ask() fails, connections end', async () => {
  const oak = await start('Oak');
  peer = await openPeer({ name: 'app' });
  const { socket, closed } = await knock(auth());
  const sending = peer.send('Oak', 'x');
  const asking = peer.ask('Oak', 'x');
  peer.close();
  await Promise.all([rejects(sending, 'CLOSED'), rejects(asking, 'CLOSED'), closed]);
  assert.ok(socket.destroyed);
  assert.equal(oak.events.filter((e) => e.got).length, 0);
});

test('a second close() leaves a later peer alone', async () => {
  const first = await openPeer({ name: 'app' });
  first.close();
  peer = await openPeer({ name: 'app' });
  first.close();
  assert.equal(files().length, 2);
});

test('one receipt can speak for many messages', async () => {
  await start('Oak');
  peer = await openPeer({ name: 'app' });
  const dropped = [];
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await peer.send('Oak', `${i}`, { onStatus: (r) => dropped.push(r.id) })).id);
  (await knock(auth(), { type: 'control', action: 'peer_message_status', status: 'dropped', orig_msg_id: ids[0], dropped_msg_ids: ids })).socket.end();
  await until(() => dropped.length === 3);
  assert.deepEqual(dropped, ids);
});

test('close() survives a file it cannot remove, and leaves a row that is no longer ours', async (t) => {
  peer = await openPeer({ name: 'app' });
  const { closed } = await knock(auth());
  const rm = t.mock.method(fs, 'rmSync', () => { throw new Error('EBUSY'); });
  peer.close();
  rm.mock.restore();
  await closed;
  for (const f of files()) fs.rmSync(path.join(sessions, f));
  peer = await openPeer({ name: 'app' });
  edit(process.pid, { pidDomain: 'elsewhere' });
  peer.close();
  assert.equal(files().length, 2);
});

test('a second copy of the file in one process is refused', async () => {
  const copy = await import('../app-as-agent-peer.js?copy');
  peer = await openPeer({ name: 'app' });
  const before = files();
  await rejects(copy.openPeer({ name: 'app2' }), 'ALREADY_OPEN');
  assert.deepEqual(files(), before);
});

test('one message with two marks answers both questions', async () => {
  const oak = await start('Oak');
  peer = await openPeer({ name: 'app' });
  const both = [peer.ask('Oak', 'one', { timeout: 10_000 }), peer.ask('Oak', 'two', { timeout: 10_000 })];
  await until(() => oak.events.filter((e) => e.got).length === 2);
  const marks = oak.events.filter((e) => e.got).map((e) => e.got.text.match(/#[0-9a-f]{8}/)[0]);
  (await knock(auth(), { type: 'user', message: { content: `${marks.join(' ')}: yes to both` } })).socket.end();
  assert.deepEqual((await Promise.all(both)).map((a) => a.text), ['yes to both', 'yes to both']);
});

test('without onMessage a message is printed, not lost', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  peer = await openPeer({ name: 'app' });
  (await knock(auth(), { type: 'user', message: { content: 'hi' } })).socket.end();
  await until(() => error.mock.callCount());
  assert.equal(error.mock.calls[0].arguments[1], 'hi');
});

test('callbacks that throw or reject are reported and break nothing', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  await start('Oak');
  let calls = 0;
  peer = await openPeer({ name: 'app', onMessage: async () => { calls++; throw new Error('async'); } });
  const end = t.mock.method(net.Socket.prototype, 'end');
  const asked = peer.ask('Oak', 'silence', { timeout: 10_000, onStatus: () => { throw new Error('sync'); } });
  asked.catch(() => {});
  const id = await until(() => end.mock.calls.map((c) => String(c.arguments[0]).match(/"msg_id":"([^"]+)"/)?.[1]).find(Boolean));
  end.mock.restore();
  (await knock(auth(), { type: 'user', message: { content: 'hi' } }, { type: 'control', action: 'peer_message_status', status: 'denied', orig_msg_id: id })).socket.end();
  await rejects(asked, 'DENIED');
  await until(() => calls && error.mock.callCount() === 2);
});

test('a timeout that Node would turn into 1 ms is refused', async () => {
  peer = await openPeer({ name: 'app' });
  for (const timeout of [Infinity, 2 ** 31, 0, -1, NaN, 'soon']) await rejects(peer.ask('Oak', 'x', { timeout }), 'BAD_TIMEOUT');
});

test('an unusable first socket folder leads to the second', { skip: process.platform === 'win32' && 'Windows has no socket folder' }, async () => {
  fs.writeFileSync(path.join(home, 'a-file'), '');
  process.env.XDG_RUNTIME_DIR = path.join(home, 'a-file');
  try {
    peer = await openPeer({ name: 'app' });
    assert.match(JSON.parse(fs.readFileSync(rowOf(process.pid), 'utf8')).messagingSocketPath, /^\/tmp\/cc-socks-\d+\//);
  } finally {
    process.env.XDG_RUNTIME_DIR = home;
  }
});

test('ask() fails when the session ends', async () => {
  await start('Oak');
  peer = await openPeer({ name: 'app' });
  await rejects(peer.ask('Oak', 'DIE', { timeout: 10_000 }), 'SESSION_ENDED');
  await start('Elm');
  await rejects(peer.ask('Elm', 'CRASH', { timeout: 10_000 }), 'SESSION_ENDED');
});

test('receipts reach the caller, and a refusal ends ask()', async (t) => {
  await start('Oak');
  peer = await openPeer({ name: 'app' });
  for (const last of ['denied', 'expired', 'dropped']) {
    const seen = [];
    const end = t.mock.method(net.Socket.prototype, 'end'); // to see the frames we write
    const asked = peer.ask('Oak', 'silence', { timeout: 10_000, onStatus: (r) => seen.push(r) });
    asked.catch(() => {});
    const id = await until(() => end.mock.calls.map((c) => String(c.arguments[0]).match(/"msg_id":"([^"]+)"/)?.[1]).find(Boolean));
    end.mock.restore();
    for (const status of ['held', 'nonsense', 'unknown', 'delivered', last]) {
      (await knock(auth(), { type: 'control', action: 'peer_message_status', status, reason: 'why', orig_msg_id: id })).socket.end();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await rejects(asked, last.toUpperCase());
    assert.deepEqual(seen.map((r) => r.status), ['held', 'delivered', last]);
    assert.deepEqual([seen[0].to, seen[0].reason], ['Oak', 'why']);
  }
});

test('unauthenticated, malformed and oversized input is cut off and harms nothing', async () => {
  const seen = [];
  peer = await openPeer({ name: 'app', onMessage: (m) => seen.push(m) });
  const user = (content) => ({ type: 'user', message: { role: 'user', content } });
  for (const lines of [
    [user('no auth')],
    [{ type: 'auth', token: 'wrong' }, user('wrong token')],
    ['garbage\n'],
    ['null\n'],
    [auth(), '{"type":\n'],
    [auth(), 'x'.repeat(1024 * 1024 + 10)],
  ]) await (await knock(...lines)).closed;
  assert.deepEqual(seen, []);
  const strange = [5, [], {}, { type: 'user' }, user(7), { type: 'control', action: 'peer_message_status', status: 'constructor' }];
  (await knock(auth(), ...strange, user('plain, with ünïcode'))).socket.end();
  await until(() => seen.length);
  assert.deepEqual(seen, [{ text: 'plain, with ünïcode' }]);
});

test('a message over the limit is refused before it leaves', async () => {
  await start('Oak');
  peer = await openPeer({ name: 'app' });
  await rejects(peer.send('Oak', 'x'.repeat(1024 * 1024)), 'TOO_LONG');
  await rejects(openPeer({ name: 'x' }), 'ALREADY_OPEN');
});

test('a name that could break the envelope is refused', async () => {
  for (const name of ['', 'a"b', '<x>', 'a\nb', undefined]) await rejects(openPeer({ name }), 'BAD_NAME');
});
