// Send2Trade core library: browser-safe (viem only), shared by the MCP server, the CLI agent and web/.
// Everything here reads live Sepolia state. Nothing is mocked: if the deployment or a read is
// missing, functions throw readable errors and callers show "Waiting for deployment" / the error.
import {
  type Abi, type Address, type Hex, type PublicClient, type WalletClient, type Log,
  createPublicClient, fallback, decodeAbiParameters, decodeEventLog, encodeFunctionData, formatEther,
  http, namehash, parseAbi, parseEther, toHex, getAddress,
} from 'viem';
import { sepolia } from 'viem/chains';
import { routerAbi as routerAbiTyped, namesAbi } from './abi.js';

/** The router ABI from the Foundry build. Kept loosely typed so newer router builds (extra
 *  events such as FeeWaived / Demoted, a scorecard() view) work without code changes. */
const forkExtras = parseAbi(['event ForkRoyalty(address indexed parentOwner, bytes32 indexed parentNode, uint256 amount)']);
export const routerAbi = [
  ...(routerAbiTyped as unknown as Abi),
  ...forkExtras.filter((e) => !(routerAbiTyped as unknown as any[]).some((x) => x.type === 'event' && x.name === e.name)),
] as Abi;
/** Fork factory on Send2TradeNames (src/Send2TradeNames.sol forkStrategy); used until the deployed ABI includes it. */
export const forkAbi = parseAbi([
  'function forkStrategy(string parentLabel_, string label, string maxEth, string feeBps, string maxSlippageBps) returns (address router)',
  'function parentOfNode(bytes32 node) view returns (bytes32)',
  'event StrategyForked(string label, bytes32 indexed node, bytes32 indexed parentNode, address router, address indexed owner)',
]);
export { namesAbi };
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

export const REASONS = ['OK', 'PAUSED', 'OVER_MAX_ETH', 'DAILY_CAP', 'ORACLE_STALE', 'SLIPPAGE_OR_SWAP_FAIL', 'POLICY_UNREADABLE'] as const;
export type Reason = (typeof REASONS)[number] | `REASON_${number}`;
export const reasonName = (n: number | bigint): Reason => REASONS[Number(n)] ?? `REASON_${Number(n)}`;

const hasFn = (name: string) => routerAbi.some((x: any) => x.type === 'function' && x.name === name);
const hasEvent = (name: string) => routerAbi.some((x: any) => x.type === 'event' && x.name === name);

// ---------------------------------------------------------------- deployment

export type Deployment = {
  chainId: number;
  parent: string; // e.g. send2trade.eth
  names?: Address; // Send2TradeNames (resolver + subname registry)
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
  const addrOf = (v: any): Address | undefined => (typeof v === 'string' ? v as Address : v?.address);
  let parent: string = (typeof raw.parent === 'object' ? raw.parent?.name : raw.parent) ?? raw.parentName ?? ens.parent ?? ens.parentName ?? ens.name
    ?? (raw.parentLabel ?? ens.parentLabel ? `${raw.parentLabel ?? ens.parentLabel}.eth` : 'send2trade.eth');
  if (!parent.endsWith('.eth')) parent = `${parent}.eth`;
  let strategies: { label: string; address?: Address }[] = [];
  const s = raw.strategies ?? c.strategies;
  const clean = (l: string) => String(l).replace(`.${parent}`, '');
  if (Array.isArray(s)) strategies = s.map((x: any) => typeof x === 'string' ? { label: clean(x) } : { label: clean(x.label ?? x.name ?? ''), address: x.address ?? x.router ?? x.addr });
  else if (s && typeof s === 'object') strategies = Object.entries(s).map(([k, v]: [string, any]) => ({ label: clean(k), address: typeof v === 'string' ? v as Address : v?.address ?? v?.router }));
  const fb = raw.fromBlock ?? raw.deployBlock ?? raw.startBlock ?? raw.blockNumber ?? c.deployBlock;
  return {
    chainId: Number(raw.chainId ?? 11155111),
    parent,
    names: addrOf(c.names ?? c.Send2TradeNames ?? c.resolver),
    scout: addrOf(c.scoutAgent ?? c.scout ?? c.ScoutAgent),
    ensRegistry: ens.ethRegistry ?? ens.registry ?? raw.external?.ensEthRegistry ?? SEPOLIA.ensEthRegistry,
    stateView: raw.external?.uniswapV4StateView ?? c.stateView ?? SEPOLIA.stateView,
    fromBlock: fb !== undefined ? BigInt(fb) : 0n,
    strategies,
    raw,
  };
}

/** First block worth scanning for router events: the manifest's block, else the block of the names/router deploy tx. */
export async function startBlock(client: PublicClient, dep: Deployment): Promise<bigint> {
  if (dep.fromBlock) return dep.fromBlock;
  const r: any = dep.raw;
  const txs = [r?.contracts?.routerImplementation?.tx, r?.contracts?.names?.tx, ...(r?.strategies ?? []).map((s: any) => s.createTx)].filter(Boolean) as Hex[];
  for (const tx of txs) {
    try { const rc = await client.getTransactionReceipt({ hash: tx }); dep.fromBlock = rc.blockNumber; return rc.blockNumber; } catch { /* try next */ }
  }
  return 0n;
}

/** Small JSON-RPC batches (public gateways reject big ones), with the public node as fallback. */
export function publicClient(rpcUrl?: string): PublicClient {
  const opts = { batch: { batchSize: 8 }, retryCount: 3, retryDelay: 400 };
  const urls = [...new Set([rpcUrl, PUBLIC_RPC].filter(Boolean) as string[])];
  return createPublicClient({ chain: sepolia, transport: fallback(urls.map((u) => http(u, opts))) }) as PublicClient;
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
  const bytes: number[] = [];
  for (const p of name.split('.').filter(Boolean)) {
    const b = new TextEncoder().encode(p);
    if (b.length > 63) throw new Error(`label too long: ${p}`);
    bytes.push(b.length, ...b);
  }
  bytes.push(0);
  return toHex(new Uint8Array(bytes));
}

function ethLabel(name: string): string {
  const parts = name.toLowerCase().split('.');
  if (parts[parts.length - 1] !== 'eth' || parts.length < 2) throw new Error(`${name} is not a .eth name`);
  return parts[parts.length - 2];
}

export async function findResolver(client: PublicClient, name: string, registry: Address = SEPOLIA.ensEthRegistry): Promise<Address> {
  const r = await client.readContract({ address: registry, abi: registryAbi, functionName: 'getResolver', args: [ethLabel(name)] });
  if (!r || /^0x0+$/.test(r)) throw new Error(`ENS: ${ethLabel(name)}.eth has no resolver in the ENSv2 .eth registry yet`);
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

/** Sender's primary ENS name via the Sepolia Universal Resolver. null if none / unsupported. */
export async function primaryName(client: PublicClient, address: Address): Promise<string | null> {
  try { return await client.getEnsName({ address, universalResolverAddress: SEPOLIA.ensUniversalResolver }); } catch { return null; }
}

// ---------------------------------------------------------------- strategies

/** Policy records the router reads on-chain, plus display / track-record keys. */
export const STRATEGY_KEYS = [
  'description', 's2t.maxEth', 's2t.feeBps', 's2t.maxSlippageBps', 's2t.dailyCapEth', 's2t.tokenOut', 's2t.paused',
  's2t.owner', 's2t.executions', 's2t.rejections', 's2t.volumeEthWei', 's2t.volumeOut', 's2t.forkOf',
  's2t.guaranteed', 's2t.bond', // best-execution bond (resolver serves these once the bond build is deployed; '' before)
] as const;
export const POLICY_KEYS = ['s2t.maxEth', 's2t.feeBps', 's2t.maxSlippageBps', 's2t.dailyCapEth', 's2t.paused'];

export type OnchainScore = {
  executions: number; wins: number; upliftBpsTotal: number; rejected: number;
  winRate: number | null; avgUpliftBps: number | null; raw: Record<string, string>;
};

export type Strategy = {
  label: string;
  name: string; // full ENS name
  address: Address; // router clone, resolved via ENS addr()
  resolver: Address;
  records: Record<string, string>;
  description: string;
  maxEth: bigint | null; dailyCap: bigint | null; feeBps: number | null; slippageBps: number | null; paused: boolean;
  policyReadable: boolean;
  owner: Address | null; ownerIsContract: boolean; trust: 'creator' | 'guarded' | 'unknown';
  tokenOut: Address; symbolOut: string; poolFee: number; pool: Hex;
  executions: number; rejections: number; volumeEth: bigint; volumeOut: bigint;
  forkOf: string | null; // parent strategy name if this one is a fork
  guaranteed: boolean; // s2t.guaranteed = "1": a bond tops losing fills up to the plain-swap benchmark
  bond: string | null; // s2t.bond as served by the resolver (null before the bond build)
  demoted: boolean | null; // null = this router build has no demotion flag
  score: OnchainScore | null; // null = this router build has no scorecard()
  spotOutPerEth: number | null; // USDC per 1 ETH at the pool's current price
};

export function parseEthDecimal(s: string | undefined): bigint | null {
  if (!s || !/^\d+(\.\d{1,18})?$/.test(s.trim())) return null;
  try { return parseEther(s.trim()); } catch { return null; }
}
const intOrNull = (s: string | undefined) => (s && /^\d+$/.test(s.trim()) ? Number(s.trim()) : null);
const big = (s: string | undefined) => { try { return BigInt(s || '0'); } catch { return 0n; } };

export async function listLabels(client: PublicClient, dep: Deployment): Promise<string[]> {
  const { text } = await readName(client, dep.parent, ['s2t.strategies'], dep.ensRegistry);
  const fromEns = (text['s2t.strategies'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  return fromEns.length ? fromEns : dep.strategies.map((s) => s.label);
}

async function readScore(client: PublicClient, router: Address): Promise<OnchainScore | null> {
  if (!hasFn('scorecard')) return null;
  const fn = routerAbi.find((x: any) => x.type === 'function' && x.name === 'scorecard') as any;
  const res: any = await client.readContract({ address: router, abi: routerAbi, functionName: 'scorecard' });
  const vals: unknown[] = Array.isArray(res) ? res : fn.outputs.length === 1 && typeof res === 'object' ? Object.values(res) : [res];
  const raw: Record<string, string> = {};
  fn.outputs.forEach((o: any, i: number) => { raw[o.name || `v${i}`] = String(vals[i]); });
  const named = Object.keys(raw).some((k) => /exec/i.test(k));
  const find = (re: RegExp, pos: number) => { const k = named ? Object.keys(raw).find((k) => re.test(k)) : `v${pos}`; return k && raw[k] !== undefined ? Number(raw[k]) : 0; };
  // scorecard() -> (executions, wins, upliftBpsSum, rejections, demoted)
  const executions = find(/exec/i, 0), wins = find(/win/i, 1), upliftBpsTotal = find(/uplift/i, 2), rejected = find(/reject/i, 3);
  return { executions, wins, upliftBpsTotal, rejected, winRate: executions ? wins / executions : null, avgUpliftBps: executions ? upliftBpsTotal / executions : null, raw };
}

export async function inspect(client: PublicClient, dep: Deployment, labelOrName: string): Promise<Strategy> {
  const name = labelOrName.endsWith(`.${dep.parent}`) ? labelOrName : `${labelOrName}.${dep.parent}`;
  const label = name.slice(0, -(dep.parent.length + 1));
  const r = await readName(client, name, [...STRATEGY_KEYS], dep.ensRegistry);
  if (!r.address || /^0x0+$/.test(r.address)) throw new Error(`ENS: ${name} has no address record`);
  const t = r.text;
  const router = r.address;
  const owner = t['s2t.owner'] && /^0x[0-9a-fA-F]{40}$/.test(t['s2t.owner']) ? getAddress(t['s2t.owner']) : null;
  const [code, tokenOut, poolFee, pool, onchainPolicy, demoted, score] = await Promise.all([
    owner ? client.getCode({ address: owner }).catch(() => undefined) : undefined,
    client.readContract({ address: router, abi: routerAbi, functionName: 'tokenOut' }) as Promise<Address>,
    client.readContract({ address: router, abi: routerAbi, functionName: 'poolFee' }) as Promise<number>,
    client.readContract({ address: router, abi: routerAbi, functionName: 'poolId' }) as Promise<Hex>,
    client.readContract({ address: router, abi: routerAbi, functionName: 'policy' }).catch(() => null) as Promise<any>,
    hasFn('demoted') ? (client.readContract({ address: router, abi: routerAbi, functionName: 'demoted' }) as Promise<boolean>).catch(() => null) : Promise.resolve(null),
    readScore(client, router).catch(() => null),
  ]);
  const ownerIsContract = !!code && code !== '0x';
  let spotOutPerEth: number | null = null;
  try {
    const [sqrtP] = await client.readContract({ address: dep.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [pool] });
    if (sqrtP > 0n) spotOutPerEth = Number(spotOut(10n ** 18n, sqrtP)) / 1e6; // poolFee 0 = best tier at execution: no single pool
  } catch { /* leave null */ }
  return {
    label, name, address: router, resolver: r.resolver, records: t,
    description: t.description || '',
    maxEth: parseEthDecimal(t['s2t.maxEth']), dailyCap: parseEthDecimal(t['s2t.dailyCapEth']),
    feeBps: intOrNull(t['s2t.feeBps']), slippageBps: intOrNull(t['s2t.maxSlippageBps']),
    paused: t['s2t.paused'] === '1' || t['s2t.paused'] === 'true',
    policyReadable: onchainPolicy ? Boolean(onchainPolicy[0]) : false,
    owner, ownerIsContract, trust: owner ? (ownerIsContract ? 'guarded' : 'creator') : 'unknown',
    tokenOut, symbolOut: t['s2t.tokenOut'] || 'USDC', poolFee: Number(poolFee), pool,
    executions: Number(t['s2t.executions'] || 0), rejections: Number(t['s2t.rejections'] || 0),
    volumeEth: big(t['s2t.volumeEthWei']), volumeOut: big(t['s2t.volumeOut']),
    forkOf: t['s2t.forkOf'] || null,
    guaranteed: t['s2t.guaranteed'] === '1' || t['s2t.guaranteed'] === 'true', bond: t['s2t.bond'] || null,
    demoted, score, spotOutPerEth,
  };
}

export async function listStrategies(client: PublicClient, dep: Deployment): Promise<Strategy[]> {
  const labels = await listLabels(client, dep);
  return Promise.all(labels.map((l) => inspect(client, dep, l)));
}

/** Output at the pool's spot price (token1 per token0 = (sqrtP / 2^96)^2). */
export function spotOut(amountIn: bigint, sqrtPriceX96: bigint): bigint {
  return (amountIn * sqrtPriceX96 * sqrtPriceX96) >> 192n;
}

// ---------------------------------------------------------------- preview / simulate

export type Preview = {
  name: string; address: Address; ethIn: bigint;
  reason: Reason; // the router's own preview(sender, ethIn)
  minOut: bigint; fee: bigint; // from preview(): the price floor the swap must clear, and the performance fee (tokenOut units, 0 unless it beats a plain swap)
  expectedOut: bigint | null; // to the sender: pool spot after LP fee, minus the fee, before impact (display)
  gasOk: boolean | null; gasError?: string; // eth_estimateGas of the real transfer from `sender`
};

export async function preview(client: PublicClient, dep: Deployment, s: Strategy, ethIn: bigint, sender?: Address): Promise<Preview> {
  const zero = '0x0000000000000000000000000000000000000000' as Address;
  const [r, minOut, fee] = await client.readContract({ address: s.address, abi: routerAbi, functionName: 'preview', args: [sender ?? zero, ethIn] }) as [number, bigint, bigint];
  let expectedOut: bigint | null = null;
  try {
    const [sqrtP] = await client.readContract({ address: dep.stateView, abi: stateViewAbi, functionName: 'getSlot0', args: [s.pool] });
    if (sqrtP > 0n) { const e = (spotOut(ethIn, sqrtP) * BigInt(1_000_000 - s.poolFee)) / 1_000_000n - fee; expectedOut = e > 0n ? e : 0n; }
  } catch { /* leave null */ }
  // Best-tier routers (poolFee 0) pick the pool at execution; back the estimate out of the router's own floor.
  if (expectedOut === null && minOut > 0n && s.slippageBps !== null && s.slippageBps < 10_000) {
    const e = (minOut * 10_000n) / BigInt(10_000 - s.slippageBps) - fee; expectedOut = e > 0n ? e : 0n;
  }
  let gasOk: boolean | null = null, gasError: string | undefined;
  if (sender) {
    try { await client.estimateGas({ account: sender, to: s.address, value: ethIn }); gasOk = true; }
    catch (e: any) { gasOk = false; gasError = (e?.shortMessage || e?.message || String(e)).split('\n')[0]; }
  }
  return { name: s.name, address: s.address, ethIn, reason: reasonName(r), minOut, fee, expectedOut, gasOk, gasError };
}

// ---------------------------------------------------------------- events / receipts

export type Fill = {
  kind: 'executed' | 'rejected';
  router: Address; label?: string;
  sender: Address; ethIn: bigint; fee: bigint /* tokenOut units, taken from amountOut */; amountOut: bigint /* gross swap output */;
  oracleOut: bigint | null; benchmarkOut: bigint | null;
  reason: Reason | null;
  feeWaived: boolean; demotedHere: boolean; refundEscrowed: boolean; royalty: bigint; // royalty: USDC paid to the parent strategy's owner (forks)
  guaranteePaid: bigint; guaranteeShortfall: bigint; // best-execution bond top-up sent to the sender (GuaranteePaid)
  txHash: Hex; blockNumber: bigint; logIndex: number;
};

/** Decodes every router event in a set of logs and folds them into one Fill per tx+router. */
// GuaranteePaid ships with the bond build; decode it even if src/abi.ts predates it (sync-abi replaces this).
const guaranteeEvent = parseAbi(['event GuaranteePaid(address indexed sender, uint256 shortfall, uint256 paid)']);
const hasGuaranteeEvent = routerAbi.some((x: any) => x.type === 'event' && x.name === 'GuaranteePaid');
const decodeAbi = (hasGuaranteeEvent ? routerAbi : [...routerAbi, ...guaranteeEvent]) as Abi;

export function foldLogs(logs: Log[]): Fill[] {
  const byKey = new Map<string, Fill>();
  const side: { key: string; name: string; args: any }[] = [];
  for (const log of logs) {
    let ev: any;
    try { ev = decodeEventLog({ abi: decodeAbi, data: log.data, topics: log.topics }) as any; } catch { continue; }
    const router = getAddress(log.address);
    const key = `${log.transactionHash}:${router}`;
    const a = ev.args ?? {};
    const base = { router, txHash: log.transactionHash as Hex, blockNumber: log.blockNumber ?? 0n, logIndex: log.logIndex ?? 0, feeWaived: false, demotedHere: false, refundEscrowed: false, royalty: 0n, guaranteePaid: 0n, guaranteeShortfall: 0n };
    if (ev.eventName === 'Executed') {
      byKey.set(key, { ...base, kind: 'executed', sender: a.sender, ethIn: a.ethIn, fee: a.fee, amountOut: a.amountOut, oracleOut: a.oracleOut ?? null, benchmarkOut: a.benchmarkOut ?? a.benchmark ?? null, reason: 'OK' });
    } else if (ev.eventName === 'Rejected') {
      byKey.set(key, { ...base, kind: 'rejected', sender: a.sender, ethIn: a.ethIn, fee: 0n, amountOut: 0n, oracleOut: null, benchmarkOut: null, reason: reasonName(a.reason) });
    } else side.push({ key, name: ev.eventName, args: a });
  }
  for (const s of side) {
    const f = byKey.get(s.key);
    if (!f) continue;
    if (s.name === 'FeeWaived') { f.feeWaived = true; if (f.benchmarkOut === null) f.benchmarkOut = s.args.benchmark ?? s.args.benchmarkOut ?? null; }
    if (s.name === 'Demoted') f.demotedHere = true;
    if (s.name === 'RefundEscrowed') f.refundEscrowed = true;
    if (s.name === 'ForkRoyalty') f.royalty += BigInt(s.args.amount ?? 0n);
    if (s.name === 'GuaranteePaid') { f.guaranteePaid += BigInt(s.args.paid ?? 0n); f.guaranteeShortfall += BigInt(s.args.shortfall ?? 0n); }
  }
  return [...byKey.values()];
}

const routerEvents = (decodeAbi as any[]).filter((x: any) => x.type === 'event');

/** All router events of the given strategies, oldest first. Chunked for public RPC log limits. */
export async function history(client: PublicClient, addresses: Address[], fromBlock: bigint, chunk = 45_000n): Promise<Fill[]> {
  if (!addresses.length) return [];
  if (!fromBlock) throw new Error('history: unknown start block (call startBlock(client, dep) first)');
  const latest = await client.getBlockNumber();
  const logs: Log[] = [];
  for (let from = fromBlock; from <= latest; from += chunk) {
    const to = from + chunk - 1n > latest ? latest : from + chunk - 1n;
    logs.push(...(await client.getLogs({ address: addresses, events: routerEvents, fromBlock: from, toBlock: to })) as Log[]);
  }
  return foldLogs(logs).sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : Number(a.blockNumber - b.blockNumber)));
}

/** bps of a vs reference b; negative = a is worse. */
export const bpsVs = (a: bigint, b: bigint | null) => (b && b > 0n ? Number(((a - b) * 100_000n) / b) / 10 : null);
/** Price quality: executed output vs the Chainlink-derived oracleOut the router emitted. */
export const qualityBps = (f: Fill) => (f.kind === 'executed' ? bpsVs(f.amountOut, f.oracleOut) : null);
/** Uplift: executed output vs the plain-Uniswap benchmark the router emitted (if this build emits one). */
export const upliftBps = (f: Fill) => (f.kind === 'executed' ? bpsVs(f.amountOut, f.benchmarkOut) : null);

export type Scorecard = {
  allowed: number; rejected: number; successRate: number | null; volumeEth: string;
  avgQualityBps: number | null; wins: number | null; winRate: number | null; avgUpliftBps: number | null;
  feesPaid: bigint; feesWaived: number; // fees in tokenOut units
};
export function scorecard(fills: Fill[]): Scorecard {
  const ex = fills.filter((f) => f.kind === 'executed');
  const avg = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
  const withBench = ex.filter((f) => f.benchmarkOut !== null);
  const wins = withBench.filter((f) => f.amountOut > (f.benchmarkOut as bigint)).length;
  return {
    allowed: ex.length,
    rejected: fills.length - ex.length,
    successRate: fills.length ? ex.length / fills.length : null,
    volumeEth: formatEther(ex.reduce((a, f) => a + f.ethIn, 0n)),
    avgQualityBps: avg(ex.map(qualityBps)),
    wins: withBench.length ? wins : null,
    winRate: withBench.length ? wins / withBench.length : null,
    avgUpliftBps: avg(withBench.map(upliftBps)),
    feesPaid: ex.reduce((a, f) => a + f.fee, 0n),
    feesWaived: ex.filter((f) => f.feeWaived).length,
  };
}

// ---------------------------------------------------------------- execute

export type ExecResult = { name: string; to: Address; txHash: Hex; status: 'executed' | 'rejected' | 'reverted'; fill: Fill | null; blockNumber: bigint; gasUsed: bigint };

/** Sends a plain ETH transfer to the strategy's ENS name (resolved via ENS right before sending). */
export async function execute(client: PublicClient, wallet: WalletClient, dep: Deployment, labelOrName: string, ethIn: bigint): Promise<ExecResult> {
  const s = await inspect(client, dep, labelOrName);
  const account = wallet.account;
  if (!account) throw new Error('wallet has no account');
  const txHash = await wallet.sendTransaction({ account, chain: sepolia, to: s.address, value: ethIn });
  return receiptOf(client, s, txHash);
}

export async function receiptOf(client: PublicClient, s: Pick<Strategy, 'name' | 'address' | 'label'>, txHash: Hex): Promise<ExecResult> {
  const rcpt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
  const fill = foldLogs(rcpt.logs.filter((l) => getAddress(l.address) === getAddress(s.address)) as Log[])[0] ?? null;
  if (fill) fill.label = s.label;
  return { name: s.name, to: s.address, txHash, status: rcpt.status !== 'success' ? 'reverted' : fill?.kind ?? 'reverted', fill, blockNumber: rcpt.blockNumber, gasUsed: rcpt.gasUsed };
}

// ---------------------------------------------------------------- owner: edit policy records

export const EDITABLE_KEYS = ['s2t.maxEth', 's2t.feeBps', 's2t.maxSlippageBps'] as const;

/** Mirrors the router's fail-closed parser and hard caps, so the UI refuses values the router would reject. */
export function validatePolicy(key: string, v: string): string | null {
  const t = v.trim();
  if (key === 's2t.maxEth') {
    if (!/^\d+(\.\d{1,18})?$/.test(t)) return 'decimal ETH, e.g. 0.02';
    if (parseEther(t) === 0n) return 'must be above 0';
    if (parseEther(t) > parseEther('0.1')) return 'router hard cap is 0.1 ETH (larger sends are refunded anyway)';
    return null;
  }
  if (!/^\d+$/.test(t)) return 'whole number of bps';
  if (key === 's2t.feeBps' && Number(t) > 100) return 'router hard cap is 100 bps';
  if (key === 's2t.maxSlippageBps' && (Number(t) < 1 || Number(t) > 1000)) return '1 to 1000 bps';
  return null;
}

/** Writes changed policy records through the resolver (Send2TradeNames.setTexts, owner-only) and reads them back. */
export async function writePolicy(client: PublicClient, wallet: WalletClient, dep: Deployment, s: Strategy, changes: Record<string, string>) {
  const account = wallet.account;
  if (!account) throw new Error('wallet has no account');
  const entries = Object.entries(changes);
  if (!entries.length) throw new Error('nothing changed');
  for (const [k, v] of entries) { const e = validatePolicy(k, v); if (e) throw new Error(`${k}: ${e}`); }
  const node = namehash(s.name);
  const txHash = await wallet.writeContract({
    account, chain: sepolia, address: s.resolver, abi: namesAbi as unknown as Abi, functionName: 'setTexts',
    args: [node, entries.map(([key, value]) => ({ key, value: value.trim() }))],
  });
  const rcpt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
  if (rcpt.status !== 'success') throw new Error(`setTexts reverted (tx ${txHash})`);
  const back = await readName(client, s.name, entries.map(([k]) => k), dep.ensRegistry);
  return { txHash, blockNumber: rcpt.blockNumber, readBack: back.text };
}

// ---------------------------------------------------------------- fork

export type ForkOverrides = { maxEth?: string; feeBps?: string; maxSlippageBps?: string };

/** Forks a strategy into `<newLabel>.<parent>.eth` owned by the caller (empty override = copy the parent's record).
 *  The fork's router pays 20% of any performance fee it earns to the parent strategy's owner. */
export async function forkStrategy(client: PublicClient, wallet: WalletClient, dep: Deployment, parent: Strategy, newLabel: string, o: ForkOverrides = {}) {
  const account = wallet.account;
  if (!account) throw new Error('wallet has no account');
  if (!/^[a-z0-9-]{1,63}$/.test(newLabel)) throw new Error('label: lowercase letters, digits and dashes only');
  for (const [k, v] of [['s2t.maxEth', o.maxEth], ['s2t.feeBps', o.feeBps], ['s2t.maxSlippageBps', o.maxSlippageBps]] as const) {
    if (v && v.trim()) { const e = validatePolicy(k, v); if (e) throw new Error(`${k}: ${e}`); }
  }
  const args = [parent.label, newLabel, o.maxEth?.trim() ?? '', o.feeBps?.trim() ?? '', o.maxSlippageBps?.trim() ?? ''] as const;
  try {
    await client.simulateContract({ account, address: parent.resolver, abi: forkAbi, functionName: 'forkStrategy', args });
  } catch (e: any) {
    const msg = e?.shortMessage || e?.message || String(e);
    if (/LabelTaken/.test(msg)) throw new Error(`${newLabel}.${dep.parent} is taken`);
    throw new Error(`fork would fail: ${msg.split('\n')[0]} (the deployed resolver may predate the fork factory)`);
  }
  const txHash = await wallet.writeContract({ account, chain: sepolia, address: parent.resolver, abi: forkAbi, functionName: 'forkStrategy', args });
  const rcpt = await client.waitForTransactionReceipt({ hash: txHash, timeout: 180_000 });
  if (rcpt.status !== 'success') throw new Error(`forkStrategy reverted (tx ${txHash})`);
  const child = await inspect(client, dep, newLabel);
  return { txHash, blockNumber: rcpt.blockNumber, strategy: child };
}

// ---------------------------------------------------------------- client-agent selection

export type Ranked = { strategy: Strategy; preview: Preview | null; eligible: boolean; why: string };

/** Selection rule (Nick, Dec 6): strategies are paid only for beating a plain Uniswap swap.
 *  1. drop paused / unreadable / over maxEth, and anything the router's own preview() rejects;
 *  2. demoted strategies only if nothing else fits;
 *  3. rank by on-chain win rate vs plain swap, then guaranteed (bonded) first at equal win rate,
 *     then average uplift, then lower fee, then expected output. */
export async function rankStrategies(client: PublicClient, dep: Deployment, strategies: Strategy[], ethIn: bigint, sender?: Address): Promise<Ranked[]> {
  const ranked = await Promise.all(strategies.map(async (s): Promise<Ranked> => {
    if (s.paused) return { strategy: s, preview: null, eligible: false, why: 'paused (s2t.paused)' };
    if (s.maxEth !== null && ethIn > s.maxEth) return { strategy: s, preview: null, eligible: false, why: `s2t.maxEth ${formatEther(s.maxEth)} ETH < ${formatEther(ethIn)} ETH` };
    const p = await preview(client, dep, s, ethIn, sender);
    if (p.reason !== 'OK') return { strategy: s, preview: p, eligible: false, why: `router preview(): ${p.reason}` };
    if (p.gasOk === false) return { strategy: s, preview: p, eligible: false, why: `simulation failed: ${p.gasError}` };
    return { strategy: s, preview: p, eligible: true, why: `fee cap ${s.feeBps} bps · LP ${s.poolFee / 10_000}%${s.guaranteed ? ' · GUARANTEED' : ''}${s.demoted ? ' · DEMOTED' : ''}` };
  }));
  const key = (r: Ranked) => [
    r.eligible ? 1 : 0,
    r.strategy.demoted ? 0 : 1,
    r.strategy.score?.winRate ?? -1,
    r.strategy.guaranteed ? 1 : 0,
    r.strategy.score?.avgUpliftBps ?? -1e9,
    -(r.strategy.feeBps ?? 1e9),
    Number(r.preview?.expectedOut ?? 0n),
  ];
  return ranked.sort((a, b) => { const ka = key(a), kb = key(b); for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return kb[i] - ka[i]; return 0; });
}

export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: string) => `${EXPLORER}/address/${a}`;
/** EIP-681 payment link that targets the ENS name directly. */
export const eip681 = (name: string, wei: bigint) => `ethereum:${name}@${sepolia.id}?value=${wei.toString()}`;
