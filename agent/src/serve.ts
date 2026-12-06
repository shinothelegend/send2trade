#!/usr/bin/env node
// Tiny local endpoint so the web page can run the MCP client agent: 127.0.0.1 only.
//   pnpm --dir agent serve      (web dev server proxies /api/agent here)
// POST /api/agent/run {eth?, request?, llm?, live?}  -> runs src/cli.ts (dry unless live:true), returns its output + proof
// GET  /api/agent/runs                                -> every client-agent docs/proof/agent-*.json, newest first
// POST /create {prompt} (alias /api/agent/create)       -> Haiku turns the request into params, forks + sets ENS records, 200 {name, records, txHash, txs} | 400 {error}
// GET  /api/agent/creates                             -> every docs/proof/agent-create-*.json, newest first
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createByChat } from './create.js';
import { AGENT_DIR, REPO, clients, loadDeployment, testnetWallet } from './node.js';

const PORT = Number(process.env.S2T_AGENT_PORT ?? 5289);
const proofDir = join(REPO, 'docs', 'proof');
let running = false;

function runs(re = /^agent-(?!create-).*\.json$/) {
  return readdirSync(proofDir).filter((f) => re.test(f)).sort().reverse()
    .map((f) => { const j = JSON.parse(readFileSync(join(proofDir, f), 'utf8')); return { file: f, noteTx: j.noteTx ?? null, summary: j.summary ?? null, ...j }; });
}

const server = createServer(async (req, res) => {
  const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    if (req.method === 'GET' && req.url === '/api/agent/runs') return send(200, runs());
    if (req.method === 'GET' && req.url === '/api/agent/creates') return send(200, runs(/^agent-create-.*\.json$/));
    if (req.method === 'POST' && (req.url === '/create' || req.url === '/api/agent/create')) {
      if (running) return send(409, { error: 'an agent run is already in progress' });
      let raw = ''; for await (const ch of req) raw += ch;
      const body = raw ? JSON.parse(raw) : {};
      const prompt = String(body.prompt ?? body.request ?? ''); // the web page sends {request}
      if (!prompt.trim()) return send(400, { error: 'prompt is required' });
      running = true;
      try {
        const { client } = clients();
        const { wallet } = await testnetWallet(client);
        const r = await createByChat(client, wallet, loadDeployment(), prompt);
        const file = `agent-create-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
        writeFileSync(join(proofDir, file), JSON.stringify({ kind: 'create-by-chat', chainId: 11155111, at: new Date().toISOString(), ...r }, null, 2) + '\n');
        if (!r.ok) return send(400, { error: r.refused, ...r, proof: file });
        return send(200, { ...r, txHash: r.txs.fork, proof: file });
      } catch (e) { return send(400, { error: (e as Error).message }); } finally { running = false; }
    }
    if (req.method === 'POST' && req.url === '/api/agent/run') {
      if (running) return send(409, { error: 'an agent run is already in progress' });
      let raw = ''; for await (const ch of req) raw += ch;
      const body = raw ? JSON.parse(raw) : {};
      const eth = String(body.eth ?? '0.006');
      if (!/^\d*\.?\d+$/.test(eth)) return send(400, { error: 'eth must be a decimal amount' });
      const request = body.llm ? String(body.request || `Swap ${eth} ETH to USDC using the best Send2Trade strategy`).slice(0, 300) : eth;
      const args = ['--import', 'tsx', join(AGENT_DIR, 'src', 'cli.ts'), request, ...(body.llm ? ['--llm'] : []), ...(body.live ? [] : ['--dry'])];
      running = true;
      const child = spawn(process.execPath, args, { cwd: AGENT_DIR });
      let out = '';
      child.stdout.on('data', (d) => (out += d)); child.stderr.on('data', (d) => (out += d));
      const code: number = await new Promise((r) => child.on('close', r));
      running = false;
      const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
      const file = clean.match(/PROOF_FILE=(.+)/)?.[1];
      const proof = file ? { file: file.split('/').pop(), ...JSON.parse(readFileSync(file, 'utf8')) } : null;
      return send(code === 0 ? 200 : 500, { ok: code === 0, output: clean.replace(/PROOF_FILE=.+\n?/, ''), proof });
    }
    send(404, { error: 'not found' });
  } catch (e) { running = false; send(500, { error: (e as Error).message }); }
});
server.listen(PORT, '127.0.0.1', () => console.error(`send2trade agent endpoint on http://127.0.0.1:${PORT}`));
