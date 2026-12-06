// Create a strategy by chat ("agents start businesses"): Claude Haiku turns a plain request into
// validated policy params, then the agent forks a parent strategy via the factory, which writes the
// ENS records, and reads them back from ENS. Out-of-cap or unsafe requests are refused with a reason.
import { formatEther, namehash, parseEther, type Abi, type PublicClient, type WalletClient } from 'viem';
import { sepolia } from 'viem/chains';
import { forkStrategy, inspect, listLabels, namesAbi, txUrl, validatePolicy, type Deployment } from './core.js';
import { anthropicKey } from './node.js';

export type CreateParams = { label: string; maxEth: string; feeBps: string; maxSlippageBps: string; parent: string };
export type CreateResult =
  | { ok: true; prompt: string; model: string; params: CreateParams; name: string; router: string; owner: string; forkedFrom: string; records: Record<string, string>; txs: { fork: string; explorer: string; block: string; description?: string; descriptionExplorer?: string } }
  | { ok: false; prompt: string; model: string; params: Partial<CreateParams> | null; refused: string };

const TOOL = {
  name: 'propose_strategy',
  description: 'Propose the policy for a new Send2Trade strategy, or refuse the request.',
  input_schema: {
    type: 'object',
    properties: {
      refuse: { type: 'string', description: 'Set ONLY if the request is unsafe, not a swap strategy, or asks for values outside the hard caps. One sentence reason.' },
      label: { type: 'string', description: 'ENS label: lowercase letters, digits, dashes, 3-40 chars' },
      maxEth: { type: 'string', description: 'max ETH per swap as a decimal string, e.g. "0.01"' },
      feeBps: { type: 'string', description: 'performance fee cap in whole bps' },
      maxSlippageBps: { type: 'string', description: 'max slippage in whole bps (0.5% = 50)' },
      parent: { type: 'string', description: 'existing strategy label to fork from' },
    },
  },
};

/** Haiku proposes; the code (not the model) enforces the router's hard caps. */
export async function proposeStrategy(prompt: string, parents: string[]): Promise<{ model: string; params: Partial<CreateParams> | null; refused: string | null }> {
  const key = anthropicKey();
  if (!key) throw new Error('Setup required: ANTHROPIC_API_KEY not found (~/.config/grokbot/anthropic.env)');
  const model = process.env.S2T_HAIKU_MODEL || 'claude-haiku-4-5';
  const system = `You turn a plain-language request into a Send2Trade swap strategy policy (Sepolia ETH -> USDC router named on ENS).
Router hard caps: maxEth > 0 and <= 0.1 ETH; feeBps 0..100; maxSlippageBps 1..1000. Convert percents to bps (1% = 100 bps).
If the request asks for anything outside these caps, for custody of user funds, for withdrawing other people's money, or is not a swap strategy, call the tool with refuse set and no other fields. Never clamp an out-of-cap number to the cap: refuse instead.
Parent strategies you can fork from: ${parents.join(', ')}. Default parent: ${parents[0]}. If no name is given, invent a short label.
Always answer by calling propose_strategy exactly once.`;
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: 400, system, tools: [TOOL], tool_choice: { type: 'tool', name: TOOL.name }, messages: [{ role: 'user', content: prompt }] }),
  });
  const body: any = await r.json();
  if (!r.ok) throw new Error(`Anthropic API ${r.status}: ${body?.error?.message ?? 'error'}`);
  const use = body.content?.find((b: any) => b.type === 'tool_use');
  if (!use) throw new Error('Haiku returned no proposal');
  const i = use.input ?? {};
  if (i.refuse) return { model, params: null, refused: String(i.refuse) };
  const s = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());
  return { model, params: { label: s(i.label).toLowerCase(), maxEth: s(i.maxEth), feeBps: s(i.feeBps), maxSlippageBps: s(i.maxSlippageBps), parent: s(i.parent) || parents[0] }, refused: null };
}

/** Code-side checks: the model's proposal must pass the same validation the router enforces. */
export function checkParams(p: Partial<CreateParams>, parents: string[]): string | null {
  if (!p.label || !/^[a-z0-9-]{3,40}$/.test(p.label)) return `label "${p.label ?? ''}": 3-40 lowercase letters, digits or dashes`;
  if (!p.parent || !parents.includes(p.parent)) return `parent "${p.parent ?? ''}" is not a listed strategy (${parents.join(', ')})`;
  for (const [k, v] of [['s2t.maxEth', p.maxEth], ['s2t.feeBps', p.feeBps], ['s2t.maxSlippageBps', p.maxSlippageBps]] as const) {
    if (!v) return `${k} missing`;
    const e = validatePolicy(k, v);
    if (e) return `${k}=${v}: ${e}`;
  }
  return null;
}

export async function createByChat(client: PublicClient, wallet: WalletClient, dep: Deployment, prompt: string): Promise<CreateResult> {
  const text = prompt.trim().slice(0, 500);
  if (!text) throw new Error('prompt is empty');
  const parents = await listLabels(client, dep);
  const { model, params, refused } = await proposeStrategy(text, parents);
  if (refused || !params) return { ok: false, prompt: text, model, params: null, refused: `Haiku refused: ${refused}` };
  const bad = checkParams(params, parents);
  if (bad) return { ok: false, prompt: text, model, params, refused: `Out of the router's hard caps: ${bad}` };
  const exists = await inspect(client, dep, params.label!).then(() => true, () => false);
  if (exists) return { ok: false, prompt: text, model, params, refused: `${params.label}.${dep.parent} already exists` };
  const parent = await inspect(client, dep, params.parent!);
  const r = await forkStrategy(client, wallet, dep, parent, params.label!, { maxEth: params.maxEth, feeBps: params.feeBps, maxSlippageBps: params.maxSlippageBps });
  // the factory copies the parent's description; replace it so it matches the new policy (owner-only setTexts)
  const description = `Created by chat: "${text.slice(0, 160)}". Fork of ${parent.name}: ETH to USDC, up to ${params.maxEth} ETH per swap, fee cap ${params.feeBps} bps, max slippage ${params.maxSlippageBps} bps.`;
  const descTx = await wallet.writeContract({
    account: wallet.account!, chain: sepolia, address: r.strategy.resolver, abi: namesAbi as unknown as Abi, functionName: 'setTexts',
    args: [namehash(r.strategy.name), [{ key: 'description', value: description }]],
  });
  const descRcpt = await client.waitForTransactionReceipt({ hash: descTx, timeout: 180_000 });
  if (descRcpt.status !== 'success') throw new Error(`setTexts(description) reverted (tx ${descTx}); fork ${r.txHash} succeeded`);
  const child = await inspect(client, dep, params.label!);
  if (child.records.description !== description) throw new Error(`ENS read-back: description not updated after ${descTx}`);
  // read-back from ENS must match what Haiku proposed (maxEth compared as wei)
  const rec = child.records;
  const mismatch = [
    parseEther(rec['s2t.maxEth'] || '0') !== parseEther(params.maxEth!) && `s2t.maxEth ${rec['s2t.maxEth']}`,
    rec['s2t.feeBps'] !== params.feeBps && `s2t.feeBps ${rec['s2t.feeBps']}`,
    rec['s2t.maxSlippageBps'] !== params.maxSlippageBps && `s2t.maxSlippageBps ${rec['s2t.maxSlippageBps']}`,
  ].filter(Boolean);
  if (mismatch.length) throw new Error(`ENS read-back mismatch after fork ${r.txHash}: ${mismatch.join(', ')}`);
  return {
    ok: true, prompt: text, model, params: params as CreateParams,
    name: child.name, router: child.address, owner: wallet.account!.address, forkedFrom: parent.name,
    records: Object.fromEntries(Object.entries(rec).filter(([, v]) => v !== '')),
    txs: { fork: r.txHash, explorer: txUrl(r.txHash), block: r.blockNumber.toString(), description: descTx, descriptionExplorer: txUrl(descTx) },
  };
}

export const describeParams = (p: CreateParams) => `${p.label}: max ${formatEther(parseEther(p.maxEth))} ETH, fee cap ${p.feeBps} bps, slippage ${p.maxSlippageBps} bps, fork of ${p.parent}`;
