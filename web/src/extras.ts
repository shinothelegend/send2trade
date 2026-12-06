// Web-only reads layered on the shared core: guarantee records, GuaranteePaid in receipts, shared receipts.
import { decodeEventLog, getAddress, type Hex, type Log } from 'viem';
import { foldLogs, listStrategies, normalizeDeployment, readName, routerAbi, type Deployment, type Fill, type Strategy } from '../../agent/src/core';
import guaranteeAbiRaw from '../../deployments/abi/StrategyRouterGuarantee.json';
import manifest from '../../deployments/sepolia.json';

const guaranteeAbi = (Array.isArray(guaranteeAbiRaw) ? guaranteeAbiRaw : (guaranteeAbiRaw as any).abi) as any[];
const gb: any = (manifest as any).guaranteeBuild;
/** The best-execution bond build lives under its own parent (s2t-guarantee.eth). */
export const guaranteeDep: Deployment | null = gb ? normalizeDeployment({ parent: gb.parent.name, contracts: { names: gb.names }, strategies: gb.strategies.map((x: any) => ({ name: x.name, router: x.router })) }) : null;
export async function listGuaranteeStrategies(): Promise<Strategy[]> { return guaranteeDep ? listStrategies(client, guaranteeDep) : []; }
const usdcStr = (raw: string) => `${(Number(raw) / 1e6).toLocaleString('en-US', { maximumFractionDigits: 2 })} USDC`;
import { client } from './data';

export const GUARANTEE_KEYS = ['s2t.guaranteed', 's2t.bond', 's2t.minUsdcPerEth'];
export type Guarantee = { on: boolean; bond: string | null; limit: string | null; limitRaw: string | null };

/** Reads s2t.guaranteed (+ bond size, whichever key the contracts use) for every strategy. */
export async function readGuarantees(dep: Deployment, list: Strategy[]): Promise<Record<string, Guarantee>> {
  const out: Record<string, Guarantee> = {};
  await Promise.all(list.map(async (s) => {
    try {
      const { text } = await readName(client, s.name, GUARANTEE_KEYS, dep.ensRegistry);
      const on = text['s2t.guaranteed'] === '1' || text['s2t.guaranteed'] === 'true';
      const bond = /^\d+$/.test(text['s2t.bond'] ?? '') ? usdcStr(text['s2t.bond']) : null; // raw USDC base units
      const limit = /^\d+$/.test(text['s2t.minUsdcPerEth'] ?? '') && text['s2t.minUsdcPerEth'] !== '0' ? usdcStr(text['s2t.minUsdcPerEth']).replace(' USDC', '') : null;
      out[s.name] = { on, bond, limit, limitRaw: limit ? text['s2t.minUsdcPerEth'] : null };
    } catch { out[s.name] = { on: false, bond: null, limit: null, limitRaw: null }; }
  }));
  return out;
}

/** The receipt of one tx, folded like the audit log, plus any GuaranteePaid amount (USDC base units). */
export async function receiptByHash(hash: Hex): Promise<{ fill: Fill | null; guarantee: bigint | null }> {
  const rc = await client.getTransactionReceipt({ hash });
  const fill = foldLogs(rc.logs as Log[])[0] ?? null;
  let guarantee: bigint | null = null;
  for (const l of rc.logs) {
    try {
      const ev: any = decodeEventLog({ abi: [...guaranteeAbi, ...(routerAbi as any[])], data: l.data, topics: l.topics });
      if (ev.eventName === 'GuaranteePaid') {
        const a = ev.args ?? {};
        const v = a.amount ?? a.paid ?? a.topUp ?? Object.values(a).filter((x) => typeof x === 'bigint')[0];
        guarantee = (guarantee ?? 0n) + BigInt(v ?? 0n);
      }
    } catch { /* not a router event */ }
  }
  if (fill) fill.router = getAddress(fill.router);
  return { fill, guarantee };
}

/** A clean PNG of a receipt for sharing (drawn on a canvas; no external services). */
export function receiptImage(r: { name: string; ethIn: string; out: string; verdict: string; tx: string }): string {
  const W = 1200, H = 630, c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d')!;
  const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, '#8ea2fb'); bg.addColorStop(1, '#d4dbfe');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.fillStyle = '#ffffff';
  g.font = '500 30px Geist, system-ui, sans-serif'; g.fillText(`Send2Trade · ${r.name}`, 72, 96);
  g.font = '600 150px Geist, system-ui, sans-serif'; g.fillText(r.out, 66, 290);
  g.font = '400 36px Geist, system-ui, sans-serif'; g.fillText(`received for ${r.ethIn}`, 72, 350);
  g.fillStyle = 'rgba(79,95,232,.55)'; g.beginPath(); g.roundRect(72, 400, W - 144, 74, 18); g.fill();
  g.fillStyle = '#ffffff'; g.font = '500 30px Geist, system-ui, sans-serif'; g.fillText(r.verdict, 100, 448);
  g.font = '400 24px "Geist Mono", ui-monospace, monospace'; g.fillText(`Sepolia tx ${r.tx}`, 72, 560);
  return c.toDataURL('image/png');
}
