#!/usr/bin/env node
// send2trade-mcp: lets any MCP-speaking AI agent discover Send2Trade strategies by ENS name,
// read their on-chain policy, pre-flight a trade and pay a strategy by name on Sepolia.
// Run: pnpm --dir agent mcp   (stdio transport)
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { formatEther, formatUnits, parseEther, type Address } from 'viem';
import { z } from 'zod';
import {
  decimalsOf, execute, history, inspect, listStrategies, preview, priceQualityBps, scorecard, txUrl, addrUrl, eip681,
  type Strategy,
} from './core.js';
import { clients, loadDeployment, testnetWallet } from './node.js';

const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: json(v) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: (e as Error)?.message ?? String(e) }] });

function card(s: Strategy) {
  return {
    name: s.name, address: s.address, explorer: addrUrl(s.address),
    description: s.description,
    minInEth: formatEther(s.minIn), maxInEth: formatEther(s.maxIn),
    feeBps: s.feeBps, slippageBps: s.slippageBps, uniswapPoolFeePct: s.poolFee / 10_000,
    tokenOut: s.symbolOut, tokenOutAddress: s.tokenOut, paused: s.paused,
    owner: s.owner, trust: s.trust === 'contract' ? 'contract-owned' : 'creator-controlled (EOA can change policy instantly)',
    trackRecord: { fills: s.fills, refusals: s.refusals, volumeInEth: formatEther(s.volumeIn), feesEarnedEth: formatEther(s.feesEarned) },
    spotOutPerEth: s.spotOutPerEth,
    payLink: eip681(s.name, s.minIn),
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
  description: 'Full ENS record set, owner/trust tier and scorecard (fills vs refusals with tx hashes, volume, price quality vs pool spot) for one strategy name.',
  inputSchema: { name: z.string().describe('strategy label or full ENS name, e.g. swap-usdc or swap-usdc.send2trade.eth') },
}, async ({ name }) => {
  try {
    const dep = loadDeployment(); const { client } = clients();
    const s = await inspect(client, dep, name);
    const fills = await history(client, [s.address], dep.fromBlock);
    const q = await Promise.all(fills.map((f) => priceQualityBps(client, dep, s, f)));
    const d = decimalsOf(s.symbolOut);
    return ok({
      ...card(s), ensResolver: s.resolver, records: s.records,
      scorecard: scorecard(fills, q),
      recent: fills.slice(-10).reverse().map((f, i, arr) => ({ kind: f.kind, from: f.from, ethIn: formatEther(f.ethIn), out: formatUnits(f.amountOut, d), reason: f.reason || undefined, qualityBps: q[fills.length - 1 - i] ?? undefined, tx: txUrl(f.txHash) })),
    });
  } catch (e) { return fail(e); }
});

server.registerTool('simulate', {
  title: 'Pre-flight a trade',
  description: "Runs the strategy's on-chain policyCheck(amount), computes the fee, the expected output at the Uniswap v4 pool's spot price and the worst fill the slippage cap allows, and estimates gas for the real transfer. Read-only.",
  inputSchema: { name: z.string(), eth: z.string().describe('ETH amount as a decimal string, e.g. "0.001"') },
}, async ({ name, eth }) => {
  try {
    const dep = loadDeployment(); const { client, env } = clients();
    const s = await inspect(client, dep, name);
    const sender = env.privateKey ? (await testnetWallet(client)).account.address : undefined;
    const p = await preview(client, dep, s, parseEther(eth), sender as Address | undefined);
    const d = decimalsOf(s.symbolOut);
    return ok({
      name: s.name, to: s.address, ethIn: eth, verdict: p.reason, policyCheck: p.policy || '(passes)',
      feeEth: formatEther(p.fee), swapInEth: formatEther(p.swapIn),
      expectedOut: p.spotOut !== null ? `${formatUnits(p.spotOut, d)} ${s.symbolOut}` : 'n/a',
      worstAllowedOut: p.minOut !== null ? `${formatUnits(p.minOut, d)} ${s.symbolOut}` : 'n/a',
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
    const s = await inspect(client, dep, name);
    return ok({
      name: r.name, to: r.to, from: account.address, ethIn: eth, status: r.status, txHash: r.txHash, explorer: txUrl(r.txHash), block: r.blockNumber,
      amountOut: r.fill ? `${formatUnits(r.fill.amountOut, decimalsOf(s.symbolOut))} ${s.symbolOut}` : undefined,
      feeEth: r.fill ? formatEther(r.fill.fee) : undefined, reason: r.fill?.reason || undefined,
    });
  } catch (e) { return fail(e); }
});

await server.connect(new StdioServerTransport());
console.error('send2trade-mcp ready (stdio)');
