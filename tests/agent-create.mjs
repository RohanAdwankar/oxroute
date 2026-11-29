// The generated CLI creates a conversation on a real isolated daemon, with and without a first message.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {resolve, join} from 'node:path';
import {baseEnv} from './daemon-env.mjs';
assert.ok(process.env.TEST_DAEMON && process.env.CLI_BINARY, 'Set TEST_DAEMON and CLI_BINARY');
await mkdir(resolve('.tmp'), {recursive: true});
const root = await mkdtemp(resolve('.tmp/agent-create-'));
const socket = createServer(); await new Promise(done => socket.listen(0, '127.0.0.1', done)); const port = socket.address().port; await new Promise(done => socket.close(done));
const server = `http://127.0.0.1:${port}`, config = join(root, 'config.toml');
await writeFile(config, `owner = "fixture"\nlisten = "127.0.0.1:${port}"\nworkspace = ${JSON.stringify(root)}\n[limits]\nmin_free_bytes = 0\n[paths]\ndatabase = ${JSON.stringify(join(root, 'state.sqlite3'))}\n`);
const daemon = spawn(process.env.TEST_DAEMON, [], {stdio: ['ignore', 'ignore', 'inherit'], env: {...baseEnv, OXROUTE_CONFIG: config, OXROUTE_DATABASE: join(root, 'state.sqlite3'), OXROUTE_CODEX_URL: 'ws://127.0.0.1:9', OXROUTE_CODEX_CLI: '/bin/false'}});
try {
  for (let n = 0; n < 100; n++) { try { if ((await fetch(server + '/api/health')).ok) break; } catch {} await new Promise(done => setTimeout(done, 100)); }
  const cli = (...args) => JSON.parse(execFileSync(process.env.CLI_BINARY, ['--server', server, '--agent', 'agent_00000000000000000000000000000000', ...args], {encoding: 'utf8'}));
  const bare = cli('agents', 'create');
  const started = cli('agents', 'create', '--message', 'Say hello');
  assert.match(bare.id, /^agent_/); assert.notEqual(bare.id, started.id);
  const state = await (await fetch(server + '/api/state')).json();
  for (const agent of [bare, started]) assert.ok(state.agents.some(known => known.id === agent.id), 'Created agents appear in state');
  const timeline = (await (await fetch(`${server}/api/agents/${started.id}`)).json()).timeline;
  assert.ok(timeline.some(entry => entry.text.includes('Say hello')), 'The first message reaches the new agent');
  assert.equal((await (await fetch(`${server}/api/agents/${bare.id}`)).json()).timeline.length, 0);
  console.log('oxroute-agent agents create makes a conversation, optionally with its first message, and it appears in state.');
} finally { daemon.kill(); }
