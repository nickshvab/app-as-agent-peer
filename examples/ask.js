// Ask a running session a question and print its answer:
//   node examples/ask.js <session name> "<question>"
import { openPeer } from '../app-as-agent-peer.js';

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130)); // leaves tidily on Ctrl+C

const [to, ...words] = process.argv.slice(2);
const question = words.join(' ');
if (!question) {
  console.error('Usage: node examples/ask.js <session name> "<question>"');
  process.exit(2);
}

try {
  const peer = await openPeer({
    name: 'ask-example',
    onMessage: (m) => console.error(`${m.name} also wrote: ${m.text}`),
  });
  console.error(`Waiting for ${to}. If it stays quiet, look at that session's window.`);
  const answer = await peer.ask(to, question, {
    timeout: 10 * 60_000,
    onStatus: (r) => console.error(`[${r.status}] ${r.reason ?? ''}`),
  });
  console.log(`${answer.name}: ${answer.text}`);
  peer.close();
} catch (e) {
  console.error(`${e.code ?? 'ERROR'}: ${e.message}`);
  process.exit(1);
}
