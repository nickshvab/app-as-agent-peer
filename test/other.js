// A second process for the tests, driven by its parent: node other.js <name>
// It becomes a peer and answers every message by the word it finds in it.
import { openPeer } from '../app-as-agent-peer.js';

const say = (event) => process.send(event);
let peer;
try {
  peer = await openPeer({
    name: process.argv[2],
    onMessage: async (m) => {
      say({ got: m });
      const mark = m.text.match(/#[0-9a-f]{8}/)?.[0] ?? '';
      if (m.text.includes('ANSWER')) await peer.send(m.address, `${mark}: forty-two`);
      if (m.text.includes('NOMARK')) await peer.send(m.address, 'forty-two');
      if (m.text.includes('DIE')) process.exit(0);
      if (m.text.includes('CRASH')) process.kill(process.pid, 'SIGKILL');
    },
  });
  say({ open: true });
} catch (e) {
  say({ error: e.code });
}
process.on('message', () => process.exit(0));
