// Web-only reads layered on the shared core: guarantee records, GuaranteePaid in receipts, shared receipts.
import { decodeEventLog, getAddress, type Hex, type Log } from 'viem';
import { foldLogs, readName, routerAbi, type Deployment, type Fill, type Strategy } from '../../agent/src/core';
import { client } from './data';

export const GUARANTEE_KEYS = ['s2t.guaranteed', 's2t.bond', 's2t.bondUsdc', 's2t.guaranteeBond', 's2t.bondEth'];
export type Guarantee = { on: boolean; bond: string | null };

/** Reads s2t.guaranteed (+ bond size, whichever key the contracts use) for every strategy. */
export async function readGuarantees(dep: Deployment, list: Strategy[]): Promise<Record<string, Guarantee>> {
  const out: Record<string, Guarantee> = {};
  await Promise.all(list.map(async (s) => {
    try {
      const { text } = await readName(client, s.name, GUARANTEE_KEYS, dep.ensRegistry);
      const on = text['s2t.guaranteed'] === '1' || text['s2t.guaranteed'] === 'true';
      const bond = text['s2t.bondUsdc'] ? `${text['s2t.bondUsdc']} USDC` : text['s2t.bondEth'] ? `${text['s2t.bondEth']} ETH` : text['s2t.bond'] || text['s2t.guaranteeBond'] || null;
      out[s.label] = { on, bond };
    } catch { out[s.label] = { on: false, bond: null }; }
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
      const ev: any = decodeEventLog({ abi: routerAbi, data: l.data, topics: l.topics });
      if (ev.eventName === 'GuaranteePaid') {
        const a = ev.args ?? {};
        const v = a.amount ?? a.paid ?? a.topUp ?? Object.values(a).find((x) => typeof x === 'bigint');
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
