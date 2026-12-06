#!/usr/bin/env node
// send2trade-mcp: lets any MCP-speaking AI agent discover Send2Trade strategies by ENS name,
// read their on-chain policy, pre-flight a trade and pay a strategy by name on Sepolia.
// Run: pnpm --dir agent mcp   (stdio transport)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { formatEther, formatUnits, parseEther, type Address } from 'viem';
import { z } from 'zod';
import {
  execute, forkStrategy, history, inspect, startBlock, listStrategies, preview, qualityBps, scorecard, upliftBps, txUrl, addrUrl, eip681,
  type Strategy,
} from './core.js';
import { createByChat } from './create.js';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO, clients, loadDeployment, testnetWallet } from './node.js';

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: json(v) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: (e as Error)?.message ?? String(e) }] });
const usdc = (x: bigint | null) => (x === null ? null : formatUnits(x, 6));

function card(s: Strategy) {
  return {
    name: s.name, router: s.address, explorer: addrUrl(s.address),
    description: s.description,
    maxEth: s.maxEth !== null ? formatEther(s.maxEth) : null, dailyCapEth: s.dailyCap !== null ? formatEther(s.dailyCap) : null,
    feeCapBps: s.feeBps, performanceFee: 'zero unless the fill beats a plain 0.30% Uniswap swap; then up to half the uplift, capped at feeCapBps of output (USDC)', maxSlippageBps: s.slippageBps, uniswapPoolFeePct: s.poolFee / 10_000,
    tokenOut: s.symbolOut, tokenOutAddress: s.tokenOut, paused: s.paused, policyReadableOnchain: s.policyReadable,
    owner: s.owner, trust: s.trust === 'guarded' ? 'guarded (contract-owned name)' : s.trust === 'creator' ? 'creator-controlled (EOA can edit ENS policy instantly)' : 'unknown',
    demoted: s.demoted, forkOf: s.forkOf,
    guaranteed: s.guaranteed, guarantee: s.guaranteed ? `bonded (s2t.bond ${s.bond}): a fill below the plain-swap benchmark is topped up from the bond in the same tx` : s.bond === null && !s.records['s2t.guaranteed'] ? 'no bond record (router build predates the guarantee)' : 'not bonded',
    vsPlainSwap: s.score ? { executions: s.score.executions, wins: s.score.wins, winRate: s.score.winRate, avgUpliftBps: s.score.avgUpliftBps, rejected: s.score.rejected } : 'this router build has no scorecard()',
    trackRecord: { executions: s.executions, rejections: s.rejections, volumeEth: formatEther(s.volumeEth) },
    spotUsdcPerEth: s.spotOutPerEth,
    payLink: eip681(s.name, 1_000_000_000_000_000n),
  };
}

const server = new McpServer({ name: 'send2trade-mcp', version: '0.1.0' });

server.registerTool('list_strategies', {
  title: 'List strategies',
  description: 'Lists every Send2Trade strategy under the market ENS name (read live from ENS text records on Sepolia): size band, fee, slippage cap, trust tier, track record.',
  inputSchema: {},
}, async () => {
  try {
    const dep = loadDeployment(); const { client } = clients();
    const all = await listStrategies(client, dep);
    return ok({ market: dep.parent, chain: 'sepolia', strategies: all.map(card) });
  } catch (e) { return fail(e); }
});

server.registerTool('inspect', {
  title: 'Inspect a strategy',
  description: 'Full ENS record set, owner/trust tier, demoted flag, on-chain scorecard vs a plain Uniswap swap (win rate, uplift), and the recent audit log (executed vs rejected with tx hashes, fee paid or waived) for one strategy name.',
  inputSchema: { name: z.string().describe('strategy label or full ENS name, e.g. swap-usdc or swap-usdc.send2trade.eth') },
}, async ({ name }) => {
  try {
    const dep = loadDeployment(); const { client } = clients();
    const s = await inspect(client, dep, name);
    const fills = await history(client, [s.address], await startBlock(client, dep));
    return ok({
      ...card(s), ensResolver: s.resolver, records: s.records,
      scorecard: scorecard(fills),
      recent: fills.slice(-10).reverse().map((f) => ({
        kind: f.kind, sender: f.sender, ethIn: formatEther(f.ethIn), usdcOut: f.kind === 'executed' ? usdc(f.amountOut) : undefined,
        reason: f.kind === 'rejected' ? f.reason : undefined, qualityBpsVsOracle: qualityBps(f) ?? undefined, upliftBpsVsPlainSwap: upliftBps(f) ?? undefined,
        fee: f.kind === 'executed' ? (f.feeWaived ? 'waived (did not beat plain swap)' : `${usdc(f.fee)} USDC`) : undefined, tx: txUrl(f.txHash),
      })),
    });
  } catch (e) { return fail(e); }
});

server.registerTool('simulate', {
  title: 'Pre-flight a trade',
  description: "Calls the router's own preview(sender, eth) (policy read from ENS on-chain: OK or the reject reason), returns the fee, the USDC price floor, the expected USDC at the pool's spot price, and a gas estimate of the real transfer. Read-only.",
  inputSchema: { name: z.string(), eth: z.string().describe('ETH amount as a decimal string, e.g. "0.001"') },
}, async ({ name, eth }) => {
  try {
    const dep = loadDeployment(); const { client, env } = clients();
    const s = await inspect(client, dep, name);
    const sender = env.privateKey ? (await testnetWallet(client)).account.address : undefined;
    const p = await preview(client, dep, s, parseEther(eth), sender as Address | undefined);
    return ok({
      name: s.name, to: s.address, ethIn: eth, verdict: p.reason,
      performanceFeeUsdc: usdc(p.fee), floorUsdc: usdc(p.minOut), expectedUsdc: usdc(p.expectedOut),
      demoted: s.demoted, winRate: s.score?.winRate ?? null, avgUpliftBps: s.score?.avgUpliftBps ?? null, feeCapBps: s.feeBps,
      gasEstimate: p.gasOk === null ? 'no signer configured' : p.gasOk ? 'ok' : `would fail: ${p.gasError}`,
      note: p.reason === 'OK' ? 'Sending this amount should swap.' : 'Sending this amount will be refunded in the same transaction.',
    });
  } catch (e) { return fail(e); }
});

server.registerTool('execute', {
  title: 'Pay a strategy by name',
  description: 'Sends a plain ETH transfer to the strategy ENS name on Sepolia (testnet only, capped per call by S2T_MAX_ETH_PER_CALL). Returns the tx hash and whether it filled or was refunded.',
  inputSchema: { name: z.string(), eth: z.string() },
}, async ({ name, eth }) => {
  try {
    const dep = loadDeployment(); const { client } = clients();
    const { wallet, env, account } = await testnetWallet(client);
    if (!env.allowExecute) throw new Error('execute disabled (S2T_ALLOW_EXECUTE=0)');
    const wei = parseEther(eth);
    if (wei > env.maxEthPerCall) throw new Error(`per-call cap: ${eth} ETH > S2T_MAX_ETH_PER_CALL ${formatEther(env.maxEthPerCall)} ETH`);
    const r = await execute(client, wallet, dep, name, wei);
    const f = r.fill;
    return ok({
      name: r.name, to: r.to, from: account.address, ethIn: eth, status: r.status, txHash: r.txHash, explorer: txUrl(r.txHash), block: r.blockNumber,
      usdcOut: f?.kind === 'executed' ? usdc(f.amountOut) : undefined, oracleUsdc: usdc(f?.oracleOut ?? null) ?? undefined, plainSwapUsdc: usdc(f?.benchmarkOut ?? null) ?? undefined,
      fee: f?.kind === 'executed' ? (f.feeWaived ? 'waived (did not beat plain swap)' : `${usdc(f.fee)} USDC`) : undefined, usdcToSender: f?.kind === 'executed' ? usdc(f.amountOut - f.fee + f.guaranteePaid) : undefined, guaranteePaidUsdc: f?.guaranteePaid ? usdc(f.guaranteePaid) : undefined, reason: f?.kind === 'rejected' ? f.reason : undefined,
    });
  } catch (e) { return fail(e); }
});

server.registerTool('list_runs', {
  title: 'Agent decisions with on-chain notes',
  description: 'Lists past client-agent runs from docs/proof (newest first) with the on-chain decision note: noteTx, summary (considered / skipped / why the pick) and fullHash = keccak256 of the full reasoning text saved in the proof.',
  inputSchema: { limit: z.number().int().min(1).max(50).optional() },
}, async ({ limit }) => {
  try {
    const dir = join(REPO, 'docs', 'proof');
    const files = readdirSync(dir).filter((f) => /^agent-(?!create-|fork-).*\.json$/.test(f)).sort().reverse().slice(0, limit ?? 10);
    return ok(files.map((f) => { const j = JSON.parse(readFileSync(join(dir, f), 'utf8')); return { file: f, at: j.at, picked: j.picked ?? null, txHash: j.txHash ?? null, status: j.status ?? null, noteTx: j.noteTx ?? null, noteExplorer: j.noteExplorer ?? null, summary: j.summary ?? null, fullHash: j.fullHash ?? null }; }));
  } catch (e) { return fail(e); }
});

server.registerTool('create_strategy', {
  title: 'Create a strategy by chat',
  description: "Starts a new Send2Trade strategy from a plain request, e.g. 'a strategy that swaps up to 0.01 ETH, fee 20 bps, max slippage 0.5%, named calm-eth'. Claude Haiku proposes label/maxEth/feeBps/maxSlippageBps/parent; the code enforces the router's hard caps (maxEth <= 0.1, fee <= 100 bps, slippage 1-1000 bps), forks the parent via the factory (owned by the agent's Sepolia key), and returns the ENS records read back. Unsafe or out-of-cap requests are refused with a reason.",
  inputSchema: { prompt: z.string().describe('plain-language strategy request') },
}, async ({ prompt }) => {
  try {
    const { client } = clients();
    const { wallet } = await testnetWallet(client);
    const r = await createByChat(client, wallet, loadDeployment(), prompt);
    return r.ok ? ok(r) : { isError: true, content: [{ type: 'text' as const, text: json(r) }] };
  } catch (e) { return fail(e); }
});

server.registerTool('fork', {
  title: 'Fork a strategy',
  description: "Forks a strategy into <newLabel>.<parent>.eth owned by the agent's Sepolia key, copying its ENS policy records with optional overrides (empty = copy; hard caps apply). The fork pays 20% of any performance fee it earns to the parent strategy's owner.",
  inputSchema: {
    name: z.string().describe('parent strategy label or full ENS name'),
    newLabel: z.string().describe('new subname label, lowercase letters, digits, dashes'),
    overrides: z.object({ maxEth: z.string().optional(), feeBps: z.string().optional(), maxSlippageBps: z.string().optional() }).optional(),
  },
}, async ({ name, newLabel, overrides }) => {
  try {
    const dep = loadDeployment(); const { client } = clients();
    const { wallet, env, account } = await testnetWallet(client);
    if (!env.allowExecute) throw new Error('writes disabled (S2T_ALLOW_EXECUTE=0)');
    const parent = await inspect(client, dep, name);
    const r = await forkStrategy(client, wallet, dep, parent, newLabel, overrides ?? {});
    return ok({ forkedFrom: parent.name, name: r.strategy.name, router: r.strategy.address, owner: account.address, txHash: r.txHash, explorer: txUrl(r.txHash), records: r.strategy.records });
  } catch (e) { return fail(e); }
});

await server.connect(new StdioServerTransport());
console.error('send2trade-mcp ready (stdio)');
