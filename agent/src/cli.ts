#!/usr/bin/env node
// Send2Trade client agent. Talks to send2trade-mcp over stdio (a real MCP client), discovers the
// strategies by ENS name, skips any that can't take the amount, and pays the best one by name.
//   pnpm --dir agent agent 0.003                 deterministic selection rule
//   pnpm --dir agent agent "swap 0.003 ETH to USDC, cheapest" --llm   Claude Haiku drives the MCP tools
//   add --dry to stop before execute
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEther } from 'viem';
import { AGENT_DIR, REPO, anthropicKey, clients } from './node.js';
import { publishNote, summarize } from './notes.js';

const args = process.argv.slice(2).filter((a) => a !== '--');
const dry = args.includes('--dry');
const llm = args.includes('--llm');
const request = args.filter((a) => !a.startsWith('--')).join(' ').trim() || '0.003';
const c = { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', x: '\x1b[0m' };
const log = (...a: unknown[]) => console.log(...a);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ['--import', 'tsx', join(AGENT_DIR, 'src', 'mcp-server.ts')],
  cwd: AGENT_DIR, stderr: 'ignore',
});
const mcp = new Client({ name: 'send2trade-client-agent', version: '0.1.0' });
await mcp.connect(transport);
const trace: { tool: string; args: unknown; result: unknown; isError?: boolean }[] = [];
const notes: string[] = []; // the agent's own words (Haiku text blocks, or the rule's pick reason)

async function call(tool: string, a: Record<string, unknown> = {}) {
  log(`${c.dim}→ mcp ${tool}(${JSON.stringify(a)})${c.x}`);
  const res: any = await mcp.callTool({ name: tool, arguments: a });
  const text = res.content?.[0]?.text ?? '';
  let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* error text */ }
  trace.push({ tool, args: a, result: parsed, isError: res.isError });
  if (res.isError) log(`${c.r}  ✗ ${text}${c.x}`);
  return { ok: !res.isError, data: parsed, text };
}

function saveProof(extra: Record<string, unknown>) {
  const dir = join(REPO, 'docs', 'proof'); mkdirSync(dir, { recursive: true });
  const file = join(dir, `agent-${new Date().toISOString().replace(/[:.]/g, '-')}${dry ? '-dry' : ''}.json`);
  writeFileSync(file, JSON.stringify({ request, mode: llm ? 'llm' : 'rule', dry, at: new Date().toISOString(), ...extra, notes, mcpTrace: trace }, null, 2));
  console.log(`PROOF_FILE=${file}`);
  
}

/** Publishes the decision note on-chain (live runs only), then writes the proof with noteTx + summary + full reasoning. */
async function finish(extra: Record<string, unknown>, why: string) {
  const picked = (extra.picked as string | null) ?? null;
  const fullReasoning = notes.join('\n\n');
  const summary = summarize(trace, picked, why);
  let note: Record<string, unknown> = { summary, fullReasoning };
  if (!dry && extra.txHash) {
    try {
      const { client } = clients();
      const n = await publishNote(client, `${request}|${extra.txHash}`, summary, fullReasoning);
      note = { ...note, ...n };
      log(`${c.g}note${c.x} ${n.noteExplorer}`);
    } catch (e) { note.noteError = (e as Error).message; log(`${c.r}note failed: ${(e as Error).message}${c.x}`); }
  }
  saveProof({ ...extra, ...note });
}

async function ruleAgent(ethStr: string) {
  const wei = parseEther(ethStr);
  log(`${c.b}Client agent: swap ${ethStr} ETH via the best Send2Trade strategy${c.x}`);
  const list = await call('list_strategies');
  if (!list.ok) throw new Error(list.text);
  const cands: any[] = [];
  for (const s of list.data.strategies) {
    if (s.paused) { log(`  ${c.y}skip${c.x} ${s.name}: paused`); continue; }
    if (s.maxEth !== null && wei > parseEther(s.maxEth)) { log(`  ${c.y}skip${c.x} ${s.name}: s2t.maxEth ${s.maxEth} ETH < ${ethStr}`); continue; }
    const sim = await call('simulate', { name: s.name, eth: ethStr });
    if (!sim.ok || sim.data.verdict !== 'OK' || String(sim.data.gasEstimate).startsWith('would fail')) { log(`  ${c.y}skip${c.x} ${s.name}: ${sim.ok ? `preview ${sim.data.verdict} / gas ${sim.data.gasEstimate}` : sim.text}`); continue; }
    const v = s.vsPlainSwap;
    const score = typeof v === 'object' ? `win ${v.winRate === null ? 'n/a' : `${Math.round(v.winRate * 100)}%`} · uplift ${v.avgUpliftBps === null ? 'n/a' : `${v.avgUpliftBps.toFixed(1)} bps`}` : 'no scorecard';
    log(`  ${c.g}ok${c.x}   ${s.name}: ${score} · fee cap ${s.feeCapBps} bps · expect ${sim.data.expectedUsdc} USDC (floor ${sim.data.floorUsdc})${s.guaranteed ? ` ${c.g}GUARANTEED${c.x}` : ''}${s.demoted ? ` ${c.y}DEMOTED${c.x}` : ''}`);
    cands.push({ s, sim, demoted: !!s.demoted, g: s.guaranteed ? 1 : 0, win: typeof v === 'object' ? v.winRate ?? -1 : -1, up: typeof v === 'object' ? v.avgUpliftBps ?? -1e9 : -1e9, fee: s.feeCapBps ?? 1e9, out: parseFloat(sim.data.expectedUsdc ?? '0') });
  }
  if (!cands.length) { log(`${c.r}No strategy can take ${ethStr} ETH. Nothing sent.${c.x}`); saveProof({ picked: null }); return; }
  const live = cands.filter((x) => !x.demoted);
  const pool = live.length ? live : cands;
  if (!live.length) log(`  ${c.y}every fitting strategy is demoted; using the best demoted one${c.x}`);
  pool.sort((a, b) => b.win - a.win || b.g - a.g || b.up - a.up || a.fee - b.fee || b.out - a.out);
  const best = pool[0];
  log(`${c.b}pick → ${best.s.name}${c.x} (rule: not demoted → win rate vs plain swap → avg uplift → lower fee → expected output)`);
  notes.push(`Picked ${best.s.name}: ${best.demoted ? 'demoted, but nothing else fits; ' : ''}win rate vs plain swap ${best.win < 0 ? 'n/a' : `${Math.round(best.win * 100)}%`}, avg uplift ${best.up <= -1e9 ? 'n/a' : `${best.up.toFixed(1)} bps`}, fee cap ${best.fee} bps, expect ${best.out} USDC.`);
  if (dry) { saveProof({ picked: best.s.name }); return; }
  const ex = await call('execute', { name: best.s.name, eth: ethStr });
  if (!ex.ok) throw new Error(ex.text);
  log(`${ex.data.status === 'executed' ? c.g : c.y}${ex.data.status}${c.x} ${ex.data.usdcOut ? `${ex.data.usdcOut} USDC` : ''} ${ex.data.fee ? `fee ${ex.data.fee}` : ''} ${ex.data.reason ?? ''}\n  ${ex.data.explorer}`);
  await finish({ picked: best.s.name, txHash: ex.data.txHash, status: ex.data.status, explorer: ex.data.explorer }, `rule: not demoted, best win rate ${best.win < 0 ? 'n/a' : best.win} then guaranteed ${best.g ? 'yes' : 'no'}, uplift ${best.up < -1e8 ? 'n/a' : best.up} bps, fee cap ${best.fee} bps`);
}

async function llmAgent() {
  const key = anthropicKey();
  if (!key) throw new Error('Setup required: ANTHROPIC_API_KEY not found (~/.config/grokbot/anthropic.env)');
  const model = process.env.S2T_HAIKU_MODEL || 'claude-haiku-4-5';
  const { tools } = await mcp.listTools();
  const allowed = dry ? tools.filter((t) => t.name !== 'execute') : tools;
  const system = `You are a trading client agent on Sepolia testnet. You pay Send2Trade strategies by ENS name using the MCP tools.
Selection rule: call list_strategies; skip paused strategies and any whose maxEth is below the requested amount; call simulate on every remaining one and skip any whose verdict is not OK. Strategies are paid only for beating a plain Uniswap swap: prefer strategies that are not demoted (use a demoted one only if nothing else fits), then the highest on-chain winRate vs plain swap, then guaranteed: true (bonded best execution) at equal winRate, then the highest avgUpliftBps, then the lower feeCapBps, then the higher expectedUsdc. ${dry ? 'Do NOT execute; report your pick.' : 'Then call execute exactly once on your pick with the requested amount.'} Explain each skip in one short line. Never invent numbers: quote tool results.`;
  const messages: any[] = [{ role: 'user', content: request }];
  log(`${c.b}Client agent (${model}) ← "${request}"${c.x}`);
  for (let turn = 0; turn < 12; turn++) {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: 1500, system, messages, tools: allowed.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) }),
    });
    const body: any = await r.json();
    if (!r.ok) throw new Error(`Anthropic API ${r.status}: ${body?.error?.message ?? 'error'}`);
    messages.push({ role: 'assistant', content: body.content });
    for (const b of body.content) if (b.type === 'text' && b.text.trim()) { log(`${c.b}agent:${c.x} ${b.text.trim()}`); notes.push(b.text.trim()); }
    const uses = body.content.filter((b: any) => b.type === 'tool_use');
    if (!uses.length) break;
    const results = [];
    for (const u of uses) {
      const res = await call(u.name, u.input);
      if (u.name === 'execute' && res.ok) log(`${c.g}${res.data.status}${c.x} ${res.data.usdcOut ?? ''} ${res.data.reason ?? ''}\n  ${res.data.explorer}`);
      results.push({ type: 'tool_result', tool_use_id: u.id, content: res.text, is_error: !res.ok });
    }
    messages.push({ role: 'user', content: results });
  }
  const ex = trace.find((t) => t.tool === 'execute' && !t.isError) as any;
  const lastText = notes[notes.length - 1] ?? '';
  await finish({ model, picked: ex?.args?.name ?? null, txHash: ex?.result?.txHash, status: ex?.result?.status, explorer: ex?.result?.explorer }, lastText.replace(/\s+/g, ' ').slice(0, 300));
}

try {
  if (llm) await llmAgent();
  else await ruleAgent(request.match(/\d*\.?\d+/)?.[0] ?? '0.003');
} catch (e) {
  console.error(`${c.r}${(e as Error).message}${c.x}`);
  process.exitCode = 1;
} finally {
  await mcp.close();
}
