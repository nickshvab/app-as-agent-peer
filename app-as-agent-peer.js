/**
 * app-as-agent-peer: an ordinary program writes to a Claude Code session running on this computer,
 * found by its name, and receives what the agent sends back.
 *
 *   1. Who is alive    the registry: a folder with one small JSON file per running session
 *   2. The envelope    what one message looks like, and how it is written into an inbox
 *   3. The peer        our own row and inbox, send() and ask()
 *
 * The vendor documents the inbox socket and its auth line. The registry, the key files, the
 * envelope and the receipts are not documented, and any update may change them. See the README.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const TESTED_WITH = 'Claude Code 2.1.358 on Windows 11';
const PROTOCOL = 1;
const MAX_LINE = 1024 * 1024; // characters in one frame; sessions drop longer ones too
const OURS = 'app-as-agent-peer'; // marks a registry row as written by this file
const TAG = 'cross-session-message';
const WINDOWS = process.platform === 'win32';
const run = promisify(execFile);

/** Every error thrown on purpose has a `code`, and a message that says what to do. */
export class PeerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PeerError';
    this.code = code;
  }
}

// ─── 1. Who is alive ─────────────────────────────────────────────────────────────────────────

function registryFolder() {
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
  if (fs.existsSync(dir)) return dir;
  throw new PeerError('NO_REGISTRY', `There is no folder ${dir}. Either Claude Code has not run here, or CLAUDE_CONFIG_DIR should point elsewhere.`);
}

/** Every row that can be read. If files are there and none is a row we know, the format has changed. */
function readRows() {
  const dir = registryFolder();
  const files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)).map((f) => path.join(dir, f));
  const read = files.map(readRow).filter((row) => row);
  const known = read.filter((row) => Number.isSafeInteger(row.pid) && row.pid > 0 && path.basename(row.file) === `${row.pid}.json`);
  // A single unreadable file is only a broken file.
  if (!known.length && (read.length || files.length > 1)) throw new PeerError('PROTOCOL', `The session files in ${dir} look different from those of ${TESTED_WITH}.`);
  return known.filter((row) => typeof row.name === 'string');
}

/** Null for a file that is gone or stays unreadable. One caught half-written gets two more tries. */
function readRow(file) {
  for (let tries = 3; tries > 0; tries--) {
    try {
      return { ...JSON.parse(fs.readFileSync(file, 'utf8')), file };
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (tries > 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15); // milliseconds
    }
  }
  return null;
}

function pidExists(pid) {
  try {
    return process.kill(pid, 0); // signal 0 only asks
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * When each process started, written the way the registry writes it on this system. A pid alone
 * proves nothing: after a crash the system gives the same number to another program.
 * @param {number[]} pids @returns {Promise<Map<number, string>>}
 */
async function startTimes(pids) {
  if (!pids.length) return new Map();
  if (process.platform === 'linux') return new Map(pids.flatMap(linuxStartTime));
  const { stdout } = await (WINDOWS ? askPowerShell(pids) : askPs(pids)).catch((e) => {
    throw new PeerError('SYSTEM', `Could not learn when the processes started: ${e.killed ? 'no answer in 20 seconds' : e.message}.`);
  });
  return new Map([...stdout.matchAll(/^[ \t]*(\d+)[ \t]+(\S.*?)[ \t]*$/gm)].map(([, pid, time]) => [Number(pid), time]));
}

function linuxStartTime(pid) {
  try { // field 22 of the line, counted after the program's name, which may hold spaces
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return [[pid, stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]]];
  } catch {
    return [];
  }
}

function askPowerShell(pids) {
  const program = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = `foreach ($p in Get-Process -Id ${pids} -ErrorAction SilentlyContinue) { "$($p.Id) $($p.StartTime.ToFileTimeUtc())" }; exit 0`;
  return run(program, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 20_000 });
}

function askPs(pids) {
  return run('/bin/ps', ['-o', 'pid=', '-o', 'lstart=', '-p', `${pids}`], { timeout: 20_000, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })
    .catch((e) => (e.code === 1 ? e : Promise.reject(e))); // 1 means some of them are gone
}

/**
 * Rows whose process runs and is still the one that wrote them. The system may hide the start
 * time of a process with higher rights. Then we cannot tell: list() says so, a search stops.
 */
async function liveRows(wanted) {
  const rows = readRows().filter((row) => row.pid !== process.pid && (!wanted || wanted(row)) && pidExists(row.pid));
  const times = await startTimes(rows.map((row) => row.pid));
  const live = rows.filter((row) => {
    row.verified = times.get(row.pid) === String(row.procStart).trim();
    return row.verified || (!times.has(row.pid) && pidExists(row.pid));
  });
  const hidden = live.find((row) => !row.verified);
  if (wanted && hidden) throw new PeerError('NOT_VERIFIED', `"${hidden.name}" cannot be verified: process ${hidden.pid} runs, but the system does not show when it started. It may run as administrator, or ${hidden.file} is a leftover.`);
  const sessions = rows.filter((row) => row.entrypoint !== OURS);
  if (!wanted && sessions.length && !live.some((row) => sessions.includes(row))) {
    throw new PeerError('PROTOCOL', `${sessions.length} session file(s) have a running process, but not one start time matches. Either the format has changed since ${TESTED_WITH}, or all of them are leftovers of crashed sessions.`);
  }
  return live;
}

const sameName = (a, b) => a.toLowerCase() === b.toLowerCase();
const addressOf = (row) => `uds:${row.messagingSocketPath}`;

/**
 * Every live session, and every other program that uses this file (`program: true`).
 * `verified: false` means that the system would not show whether the process is still the same.
 * `status` is what the session last wrote about itself: idle, busy and so on.
 * @returns {Promise<{name: string, pid: number, address?: string, status?: string, cwd?: string, version?: string, program: boolean, verified: boolean}[]>}
 */
export async function list() {
  return (await liveRows()).map((row) => ({
    name: row.name, pid: row.pid, address: row.messagingSocketPath && addressOf(row),
    status: row.status, cwd: row.cwd, version: row.version, program: row.entrypoint === OURS, verified: row.verified,
  }));
}

/** The one live row that answers to a name (or an address), checked for the protocol we speak. */
async function find(to) {
  const found = await liveRows((row) => (to.startsWith('uds:') ? addressOf(row) === to : sameName(row.name, to)));
  if (!found.length) {
    const names = (await list()).map((s) => s.name).join(', ');
    throw new PeerError('NOT_FOUND', `No live session is named "${to}". Live now: ${names || 'none'}.`);
  }
  if (found.length > 1) {
    const which = found.map((row) => `${addressOf(row)} (pid ${row.pid}, ${row.cwd})`).join('; ');
    throw new PeerError('AMBIGUOUS', `${found.length} live sessions are named "${to}". Rename one, or send to an address: ${which}.`);
  }
  const [row] = found;
  if (row.peerProtocol !== PROTOCOL) throw new PeerError('PROTOCOL', `"${row.name}" (version ${row.version}) speaks peer protocol ${row.peerProtocol}; this file knows only ${PROTOCOL}, tested with ${TESTED_WITH}.`);
  if (typeof row.messagingSocketPath !== 'string') throw new PeerError('NO_INBOX', `"${row.name}" has no inbox: it is still starting, or messaging is off there.`);
  return row;
}

// ─── 2. The envelope ─────────────────────────────────────────────────────────────────────────

/** The key to an inbox lies beside the row; its file name holds a hash of the socket path. */
function keyFile(pid, socketPath) {
  const text = WINDOWS ? socketPath.toLowerCase() : path.resolve(socketPath);
  return path.join(registryFolder(), `${pid}.${createHash('sha256').update(text).digest('hex')}.key`);
}

function readToken(row) {
  try {
    const { peerToken } = JSON.parse(fs.readFileSync(keyFile(row.pid, row.messagingSocketPath), 'utf8'));
    if (typeof peerToken === 'string') return peerToken;
  } catch { /* the same answer as for a key without a token */ }
  throw new PeerError('PROTOCOL', `No usable key file for "${row.name}" (version ${row.version}). Either it has just closed, or the format has changed since ${TESTED_WITH}.`);
}

/** The envelope a session expects. Our name and address in it are what the agent answers to. */
function wrap(socketPath, name, body) {
  const address = socketPath.replace(/[^A-Za-z0-9:_/.\\-]/gu, encodeURIComponent);
  const safe = body.replaceAll(new RegExp(`<(?=/?${TAG}\\b)`, 'g'), '<\\'); // text cannot close the envelope
  return `<${TAG} from="uds:${address}" from-name="${name}">\n${safe}\n</${TAG}>`;
}

function unwrap(content) {
  const [, head, body] = content.match(new RegExp(`^<${TAG}((?: [a-z-]+="[^"]*")*)>\\n([^]*)\\n</${TAG}>$`)) ?? [];
  if (body === undefined) return { text: content };
  const attribute = (name) => head.match(new RegExp(` ${name}="([^"]*)"`))?.[1];
  let address = attribute('from');
  try { address = address && decodeURIComponent(address); } catch { /* keep it as it came */ }
  return { name: attribute('from-name'), address, text: body.replaceAll(new RegExp(`<\\\\(?=/?${TAG}\\b)`, 'g'), '<') };
}

/**
 * Write one frame into an inbox. Success means that the socket took it, never "delivered". Once
 * connected, a failure proves nothing: the session may have read the frame already.
 */
function post(row, frame) {
  const line = JSON.stringify(frame) + '\n';
  if (line.length > MAX_LINE) throw new PeerError('TOO_LONG', `The message is over ${MAX_LINE} characters.`);
  const auth = JSON.stringify({ type: 'auth', token: readToken(row) }) + '\n';
  return new Promise((resolve, reject) => {
    let connected = false;
    const socket = net.connect(row.messagingSocketPath, () => {
      connected = true;
      socket.end(auth + line);
    });
    const fail = (why) => {
      const [code, what] = connected ? ['NOT_KNOWN', 'It is not known whether the message reached'] : ['NOT_WRITTEN', 'Could not reach'];
      reject(new PeerError(code, `${what} "${row.name}": ${why}.`));
      socket.destroy();
    };
    socket.setTimeout(5000, () => fail('no reaction for 5 seconds'));
    socket.on('error', (e) => fail(e.message));
    socket.on('end', () => { if (!socket.writableFinished) fail('it closed the connection too early'); });
    socket.on('close', resolve).resume();
  });
}

// ─── 3. The peer ─────────────────────────────────────────────────────────────────────────────

/** All that can be known about a message we sent. From "held" on, a receipt said so. */
const MEANING = {
  unknown: 'it is not known whether it got in',
  written: "written into that session's inbox, and no receipt has come",
  held: "waiting for the person's approval at that session",
  delivered: 'handed to the agent',
  denied: 'the person at that session declined it',
  expired: 'nobody approved it in time, or that session refuses messages',
  dropped: 'that session threw it away',
};
const RECEIPTS = ['held', 'delivered', 'denied', 'expired', 'dropped'];

/**
 * `reason` is the session's own explanation. The name and address of a message are claims.
 * @typedef {{id: string, to: string, status: keyof typeof MEANING, reason?: string}} Receipt
 * @typedef {{name?: string, address?: string, text: string}} Message
 */

/** The program's own callbacks. What goes wrong in them must not harm the program or an ask(). */
async function callBack(callback, value) {
  try {
    await callback?.(value);
  } catch (e) {
    console.error('app-as-agent-peer: a callback failed:', e);
  }
}

const socketFolders = () => [path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), 'cc-socks'), `/tmp/cc-socks-${process.getuid()}`];

/** Where our inbox listens. The name has the vendor's shape: to another one no receipts come. */
function newSocketPath() {
  if (WINDOWS) return `\\\\.\\pipe\\LOCAL\\cc-msg-${randomBytes(16).toString('hex')}`;
  for (const dir of socketFolders()) {
    const file = path.join(dir, `${process.pid}.sock`);
    if (Buffer.byteLength(file) > 103) continue; // the system's limit
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const stat = fs.lstatSync(dir);
      if (stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077)) return file;
    } catch { /* try the next one */ }
  }
  throw new PeerError('NO_INBOX', `Found no private folder for the inbox socket, tried ${socketFolders().join(' and ')}.`);
}

/** Delete a socket that a dead process left, and nothing that is not one. */
function removeSocket(file, pid) {
  if (WINDOWS || !socketFolders().some((dir) => file === path.join(dir, `${pid}.sock`))) return;
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSocket()) remove([file]);
}

/** Whose numbering a pid belongs to: this computer's, or on Linux this container's. */
function pidDomain() {
  if (WINDOWS) return `win32:${os.hostname().toLowerCase()}`;
  if (process.platform !== 'linux') return process.platform;
  const machine = fs.existsSync('/etc/machine-id') ? fs.readFileSync('/etc/machine-id', 'utf8').trim() : '';
  return `linux:${machine}:${fs.readlinkSync('/proc/self/ns/pid')}`;
}

/** A file that cannot be removed now stays: the next start tries again. */
const remove = (files) => files.forEach((file) => {
  try { fs.rmSync(file, { force: true }); } catch { /* locked, for instance */ }
});

/** For the owner only (on Windows by the rights of the user's folder), and never half-written. */
function writePrivate(file, data) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

class Peer {
  #row; #server; #onMessage;
  #files = []; // what we put on the disk and must take away
  #token = randomBytes(16).toString('hex');
  /**
   * Message id -> what we wait to hear about it: `onStatus` from the caller, `mark`, `resolve` and
   * `fail` from ask(), `id`, `to`, `row` and `status` (see MEANING) from #write, which may turn
   * "written" into "unknown". After that only #handle changes it: `status`, and `mark` to null.
   */
  #sent = new Map();
  #queues = new Map(); // receiver -> the write before the next one
  #connections = new Set();

  /** @param {{name: string, onMessage?: (m: Message) => void}} options */
  async open({ name, onMessage = (m) => console.error('app-as-agent-peer: a message came, but there is no onMessage:', m.text) }) {
    if (typeof name !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(name)) {
      throw new PeerError('BAD_NAME', 'A name is 1 to 64 letters, digits, spaces, dots, dashes or underscores.');
    }
    this.#onMessage = onMessage;
    const procStart = (await startTimes([process.pid])).get(process.pid);
    if (!procStart) throw new PeerError('SYSTEM', 'The system does not say when this process started, so sessions could not recognise it.');
    const socketPath = newSocketPath();
    this.#row = {
      pid: process.pid, procStart, pidDomain: pidDomain(), startedAt: 0, cwd: process.cwd(),
      name, entrypoint: OURS, peerProtocol: PROTOCOL, messagingSocketPath: socketPath,
    };
    const file = path.join(registryFolder(), `${process.pid}.json`);
    const before = readRow(file);
    if (before?.procStart === procStart && before.pidDomain === this.#row.pidDomain) {
      throw new PeerError('ALREADY_OPEN', 'This process is already a peer, through another copy of app-as-agent-peer or in another thread.');
    }
    if (fs.existsSync(file) && before?.pidDomain !== this.#row.pidDomain) {
      throw new PeerError('PID_TAKEN', `${file} was written on another system or in another container that shares this folder, under the same pid. If that one no longer runs, delete the file; if it does, start again to get another pid.`);
    }
    await this.#removeLeftovers();
    const [holder] = await this.#sameNamed();
    if (holder) throw this.#nameTaken(holder);

    removeSocket(socketPath, process.pid); // it carries our pid, so whoever left it is gone
    this.#server = net.createServer((socket) => this.#receive(socket));
    await new Promise((resolve, reject) => this.#server.once('error', reject).listen(socketPath, resolve));
    this.#server.on('error', (e) => console.error('app-as-agent-peer: the inbox has a problem:', e.message));
    if (!WINDOWS) fs.chmodSync(socketPath, 0o600);

    const key = keyFile(process.pid, socketPath);
    this.#files = [file, key, `${file}.tmp`, `${key}.tmp`];
    writePrivate(key, { peerToken: this.#token, [WINDOWS ? 'procStartFt' : 'procStart']: procStart, pidDomain: this.#row.pidDomain });
    this.#row.startedAt = Date.now();
    writePrivate(file, this.#row);

    // Another program may have done the same at the same moment. The earlier row wins, and the
    // pause makes sure that each of the two sees the other's.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const winner = (await this.#sameNamed()).find((row) => row.entrypoint !== OURS || row.startedAt < this.#row.startedAt
      || (row.startedAt === this.#row.startedAt && row.pid < process.pid));
    if (winner) throw this.#nameTaken(winner);
  }

  /** A hard kill leaves files behind. Ours are: this file's mark, our name, a dead process. */
  async #removeLeftovers() {
    const ours = readRows().filter((row) => row.pid !== process.pid && row.entrypoint === OURS
      && sameName(row.name, this.#row.name) && row.pidDomain === this.#row.pidDomain);
    const times = await startTimes(ours.map((row) => row.pid).filter(pidExists));
    for (const row of ours) {
      const dead = !pidExists(row.pid) || (times.has(row.pid) && times.get(row.pid) !== row.procStart);
      const unchanged = readRow(row.file)?.procStart === row.procStart; // a new process may have taken the pid
      if (!dead || !unchanged || typeof row.messagingSocketPath !== 'string') continue;
      remove([row.file, keyFile(row.pid, row.messagingSocketPath)]);
      removeSocket(row.messagingSocketPath, row.pid);
    }
  }

  #sameNamed() { return liveRows((row) => sameName(row.name, this.#row.name)); }

  #nameTaken(row) {
    return new PeerError('NAME_TAKEN', `"${this.#row.name}" is already the name of the live process ${row.pid} (${row.cwd}).`);
  }

  /** Incoming: one JSON object per line, and the first must carry our token. */
  #receive(socket) {
    let buffer = '';
    let known = false;
    this.#connections.add(socket);
    socket.on('close', () => this.#connections.delete(socket));
    socket.setEncoding('utf8').setTimeout(30_000, () => socket.destroy());
    socket.on('error', () => {}); // the other side vanished
    socket.on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      if (buffer.length > MAX_LINE) return socket.destroy();
      for (const line of lines) {
        let frame;
        if (line.length > MAX_LINE) return socket.destroy();
        try { frame = JSON.parse(line); } catch { /* refused below */ }
        if (!frame) return socket.destroy();
        if (known) this.#handle(frame);
        else if (frame.type === 'auth' && frame.token === this.#token) known = true;
        else return socket.destroy();
      }
    });
  }

  #handle(frame) {
    if (frame.type === 'control' && frame.action === 'peer_message_status' && RECEIPTS.includes(frame.status)) {
      const { orig_msg_id: first, dropped_msg_ids: more, status, reason } = frame;
      // After a burst one receipt speaks for many messages.
      for (const id of new Set([first, ...(Array.isArray(more) ? more : [])])) {
        const sent = this.#sent.get(id);
        if (!sent) continue;
        sent.status = status;
        callBack(sent.onStatus, { id, to: sent.to, status, ...(typeof reason === 'string' && { reason }) });
        if (status !== 'held' && status !== 'delivered') sent.fail?.(status.toUpperCase(), 'No answer will come');
      }
    } else if (frame.type === 'user' && typeof frame.message?.content === 'string') {
      const message = unwrap(frame.message.content);
      const asked = [...this.#sent.values()].filter((sent) => sent.mark && message.text.includes(sent.mark));
      if (!asked.length) return void callBack(this.#onMessage, message);
      for (const { mark } of asked) message.text = message.text.replace(mark, '').trim().replace(/^:\s*/, '');
      for (const sent of asked) sent.resolve({ ...message }); // one message may answer several
      for (const sent of asked) sent.mark = null; // the next one with this mark is an ordinary one
    }
  }

  /** Look the receiver up, wait for our turn at its inbox, write. Fills in `sent`. */
  async #write(to, text, sent) {
    if (typeof to !== 'string' || typeof text !== 'string') throw new PeerError('BAD_ARGUMENT', 'The receiver and the message must be text.');
    const looking = find(to);
    looking.catch(() => {}); // it may fail while we wait for our turn
    const inbox = to.toLowerCase();
    const before = this.#queues.get(inbox);
    const turn = (async () => {
      await before;
      const row = await looking.finally(() => {
        if (!this.#server) throw new PeerError('CLOSED', 'This peer is closed.');
      });
      const { name, messagingSocketPath } = this.#row;
      Object.assign(sent, { id: randomUUID(), to: row.name, row, status: 'written' });
      this.#sent.set(sent.id, sent); // before writing: a receipt can outrun us
      // The person who is asked to approve a held message sees only the beginning of it.
      const how = sent.mark ? `with ${sent.mark} in the message` : 'only if there is a need';
      const body = `From a program: ${text}\n\n(Sent by the program "${name}", not by a person or an agent. To answer, use SendMessage to "${name}", ${how}.)`;
      await post(row, {
        type: 'user', msgV: PROTOCOL, msg_id: sent.id, priority: 'next', from: `uds:${messagingSocketPath}`,
        message: { role: 'user', content: wrap(messagingSocketPath, name, body) },
      });
    })();
    const done = turn.catch(() => {});
    this.#queues.set(inbox, done);
    try {
      await turn;
    } catch (e) {
      if (e.code !== 'NOT_KNOWN') this.#sent.delete(sent.id);
      else if (sent.status === 'written') sent.status = 'unknown';
      throw e;
    } finally {
      if (this.#queues.get(inbox) === done) this.#queues.delete(inbox);
    }
  }

  /**
   * Write to a session, found by name or address. An idle one wakes. Resolves with what is known
   * at that moment; later receipts, if any come within an hour, go to `onStatus`.
   * @param {string} to @param {string} text @param {{onStatus?: (r: Receipt) => void}} [options]
   * @returns {Promise<Receipt>}
   */
  async send(to, text, { onStatus } = {}) {
    const sent = { onStatus };
    try {
      await this.#write(to, text, sent);
      return { id: sent.id, to: sent.to, status: sent.status };
    } finally {
      if (this.#sent.has(sent.id)) setTimeout(() => this.#sent.delete(sent.id), 3_600_000).unref();
    }
  }

  /**
   * Write and wait for the answer. The agent is asked to repeat a short mark, so that a late
   * answer to an earlier question is not taken for this one. A message without the mark, or one
   * that comes after the timeout, goes to `onMessage`. The clock also runs while a person is
   * deciding about a held message; the default is longer than the five minutes they usually have.
   * @param {string} to @param {string} text
   * @param {{timeout?: number, onStatus?: (r: Receipt) => void}} [options] timeout in milliseconds
   * @returns {Promise<Message>}
   */
  async ask(to, text, { timeout = 600_000, onStatus } = {}) {
    if (!(timeout > 0 && timeout < 2 ** 31)) throw new PeerError('BAD_TIMEOUT', 'The timeout is in milliseconds, above 0 and under 2^31 (24 days).');
    const sent = { onStatus, mark: `#${randomBytes(4).toString('hex')}` };
    const answer = new Promise((resolve, reject) => {
      sent.resolve = resolve;
      sent.fail = (code, what) => reject(new PeerError(code, `${what} from "${sent.to}". Last known about the message: ${MEANING[sent.status]}.`));
    });
    answer.catch(() => {}); // it may fail while we are still writing
    await this.#write(to, text, sent).catch((e) => { if (e.code !== 'NOT_KNOWN') throw e; }); // it may have got in: wait
    const timer = setTimeout(() => sent.fail('TIMEOUT', `No answer in ${timeout / 1000} s`), timeout);
    const watch = setInterval(() => {
      if (!pidExists(sent.row.pid) || !fs.existsSync(sent.row.file)) sent.fail('SESSION_ENDED', 'The session ended, no answer');
    }, 1000);
    try {
      return await answer;
    } finally {
      clearTimeout(timer);
      clearInterval(watch);
      this.#sent.delete(sent.id);
    }
  }

  /** Leave: stop listening, take our files away, give up on open questions. */
  close() {
    if (current === this) current = null;
    this.#server?.close();
    this.#server = null;
    const row = this.#files.length ? readRow(this.#files[0]) : null;
    const ours = !row || ['pidDomain', 'procStart', 'startedAt'].every((key) => row[key] === this.#row[key]);
    if (ours) remove(this.#files);
    this.#files = []; // a later peer of this process has files with the same names
    for (const socket of this.#connections) socket.destroy();
    for (const sent of this.#sent.values()) sent.fail?.('CLOSED', 'This peer was closed, no answer');
    this.#sent.clear();
  }
}

/** The registry has one row per process, so a process can be one peer. @type {Peer | null} */
let current = null;

// Ctrl+C reaches this only if the program has a handler that ends in process.exit().
process.on('exit', () => current?.close());

/**
 * Become a peer. The process stays alive until close().
 * @param {{name: string, onMessage?: (m: Message) => void}} options
 */
export async function openPeer(options = {}) {
  if (current) throw new PeerError('ALREADY_OPEN', 'This process is already a peer.');
  const peer = new Peer();
  current = peer;
  try {
    await peer.open(options);
    return peer;
  } catch (e) {
    peer.close();
    throw e;
  }
}
