// Send2Trade core library: browser-safe (viem only), shared by the MCP server, the CLI agent and web/.
// Everything here reads live Sepolia state. Nothing is mocked: if the deployment or a read is
// missing, functions throw readable errors and callers show "Waiting for deployment" / the error.
import {
  type Address, type Hex, type PublicClient, type WalletClient, type Log,
  createPublicClient, decodeAbiParameters, decodeEventLog, encodeFunctionData, formatEther, formatUnits,
  http, namehash, parseAbi, toHex, getAddress,
} from 'viem';
import { sepolia } from 'viem/chains';
import { strategyAgentAbi } from './abi.js';

export { strategyAgentAbi };
export const CHAIN = sepolia;
export const EXPLORER = 'https://sepolia.etherscan.io';
export const PUBLIC_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

/** Official Sepolia addresses (mirrors src/Sepolia.sol). */
export const SEPOLIA = {
  stateView: '0xE1Dd9c3fA50EDB962E442f60DfBc432e24537E4C' as Address,
  ensEthRegistry: '0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4' as Address,
  ensUniversalResolver: '0x24E1D8e068620B647CA097f961A61055f4f42D72' as Address,
  usdc: '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238' as Address,
};

// ---------------------------------------------------------------- deployment

export type Deployment = {
  chainId: number;
  parent: string; // e.g. send2trade.eth
  market?: Address;
  scout?: Address;
  ensRegistry: Address;
  stateView: Address;
  fromBlock: bigint;
  strategies: { label: string; address?: Address }[];
  raw: unknown;
};

/** Accepts the contracts builder's deployments/sepolia.json, tolerating a few key spellings. */
export function normalizeDeployment(raw: any): Deployment {
  if (!raw || typeof raw !== 'object') throw new Error('deployments/sepolia.json is empty or not JSON');
  const c = raw.contracts ?? raw.addresses ?? raw;
  const ens = raw.ens ?? {};
  const parent: string = raw.parent ?? raw.parentName ?? ens.parent ?? ens.parentName ?? ens.name
    ?? (raw.parentLabel ? `${raw.parentLabel}.eth` : 'send2trade.eth');
  let strategies: { label: string; address?: Address }[] = [];
  const s = raw.strategies ?? c.strategies;
  if (Array.isArray(s)) strategies = s.map((x: any) => typeof x === 'string' ? { label: x } : { label: (x.label ?? x.name ?? '').replace(`.${parent}`, ''), address: x.address ?? x.addr });
  else if (s && typeof s === 'object') strategies = Object.entries(s).map(([k, v]: [string, any]) => ({ label: k.replace(`.${parent}`, ''), address: typeof v === 'string' ? v as Address : v?.address }));
  const fb = raw.fromBlock ?? raw.deployBlock ?? raw.startBlock ?? raw.blockNumber ?? c.deployBlock;
  return {
    chainId: Number(raw.chainId ?? 11155111),
    parent,
    market: c.market ?? c.Send2TradeMarket ?? c.resolver,
    scout: c.scout ?? c.ScoutAgent,
    ensRegistry: ens.ethRegistry ?? ens.registry ?? c.ensEthRegistry ?? SEPOLIA.ensEthRegistry,
    stateView: c.stateView ?? SEPOLIA.stateView,
    fromBlock: fb !== undefined ? BigInt(fb) : 0n,
    strategies,
    raw,
  };
}

export function publicClient(rpcUrl?: string): PublicClient {
  return createPublicClient({ chain: sepolia, transport: http(rpcUrl || PUBLIC_RPC, { batch: true, retryCount: 2 }) }) as PublicClient;
}

// ---------------------------------------------------------------- ENS (ENSv2 on Sepolia, ENSIP-10)

const registryAbi = parseAbi(['function getResolver(string label) view returns (address)']);
const extResolverAbi = parseAbi(['function resolve(bytes name, bytes data) view returns (bytes)']);
const profileAbi = parseAbi([
  'function addr(bytes32 node) view returns (address)',
  'function text(bytes32 node, string key) view returns (string)',
  'function multicall(bytes[] data) returns (bytes[])',
]);
const stateViewAbi = parseAbi(['function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)']);

export function dnsEncode(name: string): Hex {
  const parts = name.split('.').filter(Boolean);
  const bytes: number[] = [];
  for (const p of parts) {
    const b = new TextEncoder().encode(p);
    if (b.length > 63) throw new Error(`label too long: ${p}`);
    bytes.push(b.length, ...b);
  }
  bytes.push(0);
  return toHex(new Uint8Array(bytes));
}

/** The 2LD label under .eth that holds the resolver in the ENSv2 .eth registry. */
function ethLabel(name: string): string {
  const parts = name.toLowerCase().split('.');
  if (parts[parts.length - 1] !== 'eth' || parts.length < 2) throw new Error(`${name} is not a .eth name`);
  return parts[parts.length - 2];
}

export async function findResolver(client: PublicClient, name: string, registry: Address = SEPOLIA.ensEthRegistry): Promise<Address> {
  const r = await client.readContract({ address: registry, abi: registryAbi, functionName: 'getResolver', args: [ethLabel(name)] });
  if (!r || /^0x0+$/.test(r)) throw new Error(`ENS: no resolver set for ${ethLabel(name)}.eth in the ENSv2 .eth registry`);
  return r;
}

/** One ENSIP-10 resolve() round trip: addr + any number of text keys (multicall). */
export async function readName(client: PublicClient, name: string, keys: string[], registry?: Address) {
  const resolver = await findResolver(client, name, registry);
  const node = namehash(name);
  const calls: Hex[] = [
    encodeFunctionData({ abi: profileAbi, functionName: 'addr', args: [node] }),
    ...keys.map((k) => encodeFunctionData({ abi: profileAbi, functionName: 'text', args: [node, k] })),
  ];
  const data = encodeFunctionData({ abi: profileAbi, functionName: 'multicall', args: [calls] });
  const out = await client.readContract({ address: resolver, abi: extResolverAbi, functionName: 'resolve', args: [dnsEncode(name), data] });
  const [results] = decodeAbiParameters([{ type: 'bytes[]' }], out) as [Hex[]];
  const [addr] = decodeAbiParameters([{ type: 'address' }], results[0]) as [Address];
  const text: Record<string, string> = {};
  keys.forEach((k, i) => { text[k] = (decodeAbiParameters([{ type: 'string' }], results[i + 1]) as [string])[0]; });
  return { resolver, node, address: addr, text };
}

/** Sender's primary ENS name via the Sepolia Universal Resolver. Returns null if none / unsupported. */
export async function primaryName(client: PublicClient, address: Address): Promise<string | null> {
  try { return await client.getEnsName({ address, universalResolverAddress: SEPOLIA.ensUniversalResolver }); } catch { return null; }
}

// ---------------------------------------------------------------- strategies

export const STRATEGY_KEYS = [
  'description', 's2t.kind', 's2t.tokenIn', 's2t.tokenOut', 's2t.tokenOutSymbol', 's2t.pool', 's2t.poolFee',
  's2t.minIn', 's2t.maxIn', 's2t.slippageBps', 's2t.feeBps', 's2t.feeRecipient', 's2t.paused', 's2t.owner',
  's2t.fills', 's2t.refusals', 's2t.volumeIn', 's2t.volumeOut', 's2t.feesEarned', 's2t.lastReceipt', 's2t.policy',
] as const;

export type Strategy = {
  label: string;
  name: string; // full ENS name
  address: Address; // resolved via ENS addr()
  resolver: Address;
  records: Record<string, string>;
  description: string;
  minIn: bigint; maxIn: bigint; feeBps: number; slippageBps: number; poolFee: number; paused: boolean;
  owner: Address; ownerIsContract: boolean; trust: 'creator' | 'contract';
  tokenOut: Address; symbolOut: string; pool: Hex;
  fills: number; refusals: number; volumeIn: bigint; volumeOut: bigint; feesEarned: bigint;
  spotOutPerEth: number | null; // output token per 1 ETH at the pool's current price (display units)
};

const big = (s: string | undefined) => { try { return BigInt(s || '0'); } catch { return 0n; } };

export async function listLabels(client: PublicClient, dep: Deployment): Promise<string[]> {
  const { text } = await readName(client, dep.parent, ['s2t.strategies'], dep.ensRegistry);
  const fromEns = (text['s2t.strategies'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fromEns.length ? fromEns : dep.strategies.map((s) => s.label);
}

export async function inspect(client: PublicClient, dep: Deployment, labelOrName: string): Promise<Strategy> {
  const name = labelOrName.endsWith(`.${dep.parent}`) ? labelOrName : `${labelOrName}.${dep.parent}`;
  const label = name.slice(0, -(dep.parent.length + 1));
  const r = await readName(client, name, [...STRATEGY_KEYS], dep.ensRegistry);
  if (!r.address || /^0x0+$/.test(r.address)) throw new Error(`ENS: ${name} has no address`);
  const t = r.text;
  const owner = (t['s2t.owner'] ? getAddress(t['s2t.owner']) : '0x0000000000000000000000000000000000000000') as Address;
  const code = await client.getCode({ address: owner }).catch(() => undefined);
  const ownerIsContract = !!code && code !== '0x';
  let spotOutPerEth: number | null = null;
  const pool = (t['s2t.pool'] || '0x') as Hex;
  if (pool.length === 66) {
    try {
      const [sqrtP] = await client.readContract({ address: dep.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [pool] });
      spotOutPerEth = Number(formatUnits(spotOut(10n ** 18n, sqrtP), decimalsOf(t['s2t.tokenOutSymbol'])));
    } catch { /* pool read failed: leave null, UI shows "n/a" */ }
  }
  return {
    label, name, address: r.address, resolver: r.resolver, records: t,
    description: t.description || '',
    minIn: big(t['s2t.minIn']), maxIn: big(t['s2t.maxIn']),
    feeBps: Number(t['s2t.feeBps'] || 0), slippageBps: Number(t['s2t.slippageBps'] || 0), poolFee: Number(t['s2t.poolFee'] || 0),
    paused: t['s2t.paused'] === '1',
    owner, ownerIsContract, trust: ownerIsContract ? 'contract' : 'creator',
    tokenOut: (t['s2t.tokenOut'] || '0x') as Address, symbolOut: t['s2t.tokenOutSymbol'] || '?', pool,
    fills: Number(t['s2t.fills'] || 0), refusals: Number(t['s2t.refusals'] || 0),
    volumeIn: big(t['s2t.volumeIn']), volumeOut: big(t['s2t.volumeOut']), feesEarned: big(t['s2t.feesEarned']),
    spotOutPerEth,
  };
}

export async function listStrategies(client: PublicClient, dep: Deployment): Promise<Strategy[]> {
  const labels = await listLabels(client, dep);
  return Promise.all(labels.map((l) => inspect(client, dep, l)));
}

export function decimalsOf(symbol?: string) { return symbol === 'USDC' || symbol === 'USDT' ? 6 : 18; }

/** Output at the pool's spot price (token1 per token0 = (sqrtP / 2^96)^2), before LP fee and impact. */
export function spotOut(amountIn: bigint, sqrtPriceX96: bigint): bigint {
  return (amountIn * sqrtPriceX96 * sqrtPriceX96) >> 192n;
}

// ---------------------------------------------------------------- preview / simulate

export type Reason = 'OK' | 'PAUSED' | 'BELOW_MIN' | 'OVER_MAX_ETH' | 'SLIPPAGE_OR_SWAP_FAIL' | 'UNKNOWN';
export function reasonOf(s: string): Reason {
  if (!s) return 'OK';
  if (s === 'paused') return 'PAUSED';
  if (s === 'below-min') return 'BELOW_MIN';
  if (s === 'above-max') return 'OVER_MAX_ETH';
  if (s === 'slippage') return 'SLIPPAGE_OR_SWAP_FAIL';
  return 'UNKNOWN';
}

export type Preview = {
  name: string; address: Address; ethIn: bigint;
  policy: string; reason: Reason; // straight from the contract's policyCheck(amount)
  fee: bigint; swapIn: bigint;
  spotOut: bigint | null; // at pool spot, after LP fee, before impact
  minOut: bigint | null; // the worst fill the slippage cap allows
  gasOk: boolean | null; gasError?: string; // eth_estimateGas of the real transfer from `sender`
};

export async function preview(client: PublicClient, dep: Deployment, s: Strategy, ethIn: bigint, sender?: Address): Promise<Preview> {
  const policy = await client.readContract({ address: s.address, abi: strategyAgentAbi, functionName: 'policyCheck', args: [ethIn] }) as string;
  const fee = (ethIn * BigInt(s.feeBps)) / 10_000n;
  const swapIn = ethIn - fee;
  let so: bigint | null = null, minOut: bigint | null = null;
  if (s.pool.length === 66) {
    try {
      const [sqrtP] = await client.readContract({ address: dep.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [s.pool] });
      so = (spotOut(swapIn, sqrtP) * BigInt(1_000_000 - s.poolFee)) / 1_000_000n;
      minOut = (so * BigInt(10_000 - s.slippageBps)) / 10_000n;
    } catch { /* leave null */ }
  }
  let gasOk: boolean | null = null, gasError: string | undefined;
  if (sender) {
    try { await client.estimateGas({ account: sender, to: s.address, value: ethIn }); gasOk = true; }
    catch (e: any) { gasOk = false; gasError = (e?.shortMessage || e?.message || String(e)).split('\n')[0]; }
  }
  return { name: s.name, address: s.address, ethIn, policy, reason: reasonOf(policy), fee, swapIn, spotOut: so, minOut, gasOk, gasError };
}

// ---------------------------------------------------------------- events / receipts

export type Fill = {
  kind: 'filled' | 'refused';
  strategy: Address; label?: string;
  from: Address; ethIn: bigint; amountOut: bigint; fee: bigint; reason: string;
  txHash: Hex; blockNumber: bigint; logIndex: number;
};

export function parseStrategyLog(log: Log): Fill | null {
  try {
    const ev = decodeEventLog({ abi: strategyAgentAbi, data: log.data, topics: log.topics }) as any;
    const base = { strategy: getAddress(log.address), txHash: log.transactionHash as Hex, blockNumber: log.blockNumber ?? 0n, logIndex: log.logIndex ?? 0 };
    if (ev.eventName === 'Filled') return { ...base, kind: 'filled', from: ev.args.from, ethIn: ev.args.amountIn, amountOut: ev.args.amountOut, fee: ev.args.fee, reason: '' };
    if (ev.eventName === 'Refused') return { ...base, kind: 'refused', from: ev.args.from, ethIn: ev.args.amount, amountOut: 0n, fee: 0n, reason: ev.args.reason };
  } catch { /* not ours */ }
  return null;
}

const filledEvent = strategyAgentAbi.find((x: any) => x.type === 'event' && x.name === 'Filled') as any;
const refusedEvent = strategyAgentAbi.find((x: any) => x.type === 'event' && x.name === 'Refused') as any;

/** All Filled/Refused events of the given strategies, oldest first. Chunked for public RPC limits. */
export async function history(client: PublicClient, addresses: Address[], fromBlock: bigint, chunk = 45_000n): Promise<Fill[]> {
  if (!addresses.length) return [];
  const latest = await client.getBlockNumber();
  const out: Fill[] = [];
  for (let from = fromBlock || latest - 40_000n; from <= latest; from += chunk) {
    const to = from + chunk - 1n > latest ? latest : from + chunk - 1n;
    const logs = await client.getLogs({ address: addresses, events: [filledEvent, refusedEvent], fromBlock: from, toBlock: to });
    for (const l of logs) { const f = parseStrategyLog(l as Log); if (f) out.push(f); }
  }
  return out.sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : Number(a.blockNumber - b.blockNumber)));
}

/** Price quality of a fill in bps vs the pool's spot price one block earlier (after LP fee). Negative = worse than spot. */
export async function priceQualityBps(client: PublicClient, dep: Deployment, s: Pick<Strategy, 'pool' | 'poolFee' | 'feeBps'>, f: Fill): Promise<number | null> {
  if (f.kind !== 'filled' || s.pool.length !== 66) return null;
  try {
    const [sqrtP] = await client.readContract({ address: dep.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [s.pool], blockNumber: f.blockNumber - 1n });
    const swapIn = f.ethIn - f.fee;
    const ref = (spotOut(swapIn, sqrtP) * BigInt(1_000_000 - s.poolFee)) / 1_000_000n;
    if (ref === 0n) return null;
    return Number(((f.amountOut - ref) * 1_000_000n) / ref) / 100;
  } catch { return null; }
}

export type Scorecard = { allowed: number; rejected: number; successRate: number | null; volumeEth: string; avgQualityBps: number | null };
export function scorecard(fills: Fill[], quality: (number | null)[] = []): Scorecard {
  const allowed = fills.filter((f) => f.kind === 'filled');
  const q = quality.filter((x): x is number => x !== null);
  return {
    allowed: allowed.length,
    rejected: fills.length - allowed.length,
    successRate: fills.length ? allowed.length / fills.length : null,
    volumeEth: formatEther(allowed.reduce((a, f) => a + f.ethIn, 0n)),
    avgQualityBps: q.length ? q.reduce((a, b) => a + b, 0) / q.length : null,
  };
}

// ---------------------------------------------------------------- execute

export type ExecResult = { name: string; to: Address; txHash: Hex; status: 'filled' | 'refused' | 'reverted'; fill: Fill | null; blockNumber: bigint; gasUsed: bigint };

/** Sends a plain ETH transfer to the strategy's ENS name (resolved via ENS right before sending). */
export async function execute(client: PublicClient, wallet: WalletClient, dep: Deployment, labelOrName: string, ethIn: bigint): Promise<ExecResult> {
  const s = await inspect(client, dep, labelOrName);
  const account = wallet.account;
  if (!account) throw new Error('wallet has no account');
  const txHash = await wallet.sendTransaction({ account, chain: sepolia, to: s.address, value: ethIn });
  const rcpt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
  let fill: Fill | null = null;
  for (const l of rcpt.logs) {
    if (getAddress(l.address) !== getAddress(s.address)) continue;
    const f = parseStrategyLog(l as Log);
    if (f) { fill = { ...f, label: s.label }; break; }
  }
  return { name: s.name, to: s.address, txHash, status: rcpt.status !== 'success' ? 'reverted' : fill?.kind ?? 'reverted', fill, blockNumber: rcpt.blockNumber, gasUsed: rcpt.gasUsed };
}

// ---------------------------------------------------------------- client-agent selection

export type Ranked = { strategy: Strategy; preview: Preview | null; eligible: boolean; why: string; score: number };

/** Selection rule: drop paused / out-of-band (contract policyCheck), then rank by expected output
 *  after the strategy fee and LP fee (equivalently: fee + price quality), tie-break by more fills. */
export async function rankStrategies(client: PublicClient, dep: Deployment, strategies: Strategy[], ethIn: bigint, sender?: Address): Promise<Ranked[]> {
  const ranked = await Promise.all(strategies.map(async (s): Promise<Ranked> => {
    if (s.paused) return { strategy: s, preview: null, eligible: false, why: 'paused', score: -1 };
    if (ethIn > s.maxIn) return { strategy: s, preview: null, eligible: false, why: `maxIn ${formatEther(s.maxIn)} ETH < ${formatEther(ethIn)} ETH`, score: -1 };
    if (ethIn < s.minIn) return { strategy: s, preview: null, eligible: false, why: `minIn ${formatEther(s.minIn)} ETH > ${formatEther(ethIn)} ETH`, score: -1 };
    const p = await preview(client, dep, s, ethIn, sender);
    if (p.reason !== 'OK') return { strategy: s, preview: p, eligible: false, why: `policyCheck: ${p.policy}`, score: -1 };
    if (p.gasOk === false) return { strategy: s, preview: p, eligible: false, why: `simulation failed: ${p.gasError}`, score: -1 };
    const score = p.spotOut !== null ? Number(p.spotOut) : 1e18 - s.feeBps;
    return { strategy: s, preview: p, eligible: true, why: `fee ${s.feeBps} bps, LP ${s.poolFee / 10_000}%`, score };
  }));
  return ranked.sort((a, b) => (b.score - a.score) || (b.strategy.fills - a.strategy.fills));
}

export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: string) => `${EXPLORER}/address/${a}`;
/** EIP-681 payment link that targets the ENS name directly. */
export const eip681 = (name: string, wei: bigint) => `ethereum:${name}@${sepolia.id}?value=${wei.toString()}`;
