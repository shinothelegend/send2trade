import { useCallback, useEffect, useRef, useState } from 'react';
import { createWalletClient, custom, getAddress, type Address, type Hex, type Log, type WalletClient } from 'viem';
import { sepolia } from 'viem/chains';
import {
  PUBLIC_RPC, foldLogs, history, startBlock, listStrategies, normalizeDeployment, primaryName, publicClient, routerAbi,
  type Deployment, type Fill, type Strategy,
} from '../../agent/src/core';

export const client = publicClient(import.meta.env.VITE_SEPOLIA_RPC || PUBLIC_RPC);

/* deployments/sepolia.json is written by the contracts builder; until it exists the app says so. */
const depFiles = import.meta.glob('../../deployments/sepolia.json', { eager: true, import: 'default' }) as Record<string, unknown>;
export const deployment: { dep: Deployment | null; error: string } = (() => {
  const raw = Object.values(depFiles)[0];
  if (!raw) return { dep: null, error: '' };
  try { return { dep: normalizeDeployment(raw), error: '' }; } catch (e) { return { dep: null, error: (e as Error).message }; }
})();

/* Client-agent runs recorded by `pnpm --dir agent agent` (docs/proof/agent-*.json). Bundled at build time;
   refreshed from the local agent endpoint (pnpm --dir agent serve) when it is running. */
const proofFiles = import.meta.glob('../../docs/proof/agent-*.json', { eager: true, import: 'default' }) as Record<string, any>;
export type AgentProof = { file: string; request: string; mode: 'rule' | 'llm'; dry?: boolean; at: string; picked: string | null; txHash?: string; status?: string; model?: string; notes?: string[]; mcpTrace: { tool: string; args: any; result: any; isError?: boolean }[] };
const bundled: AgentProof[] = Object.entries(proofFiles).map(([file, p]) => ({ ...p, file: file.split('/').pop()!, dry: p.dry ?? file.includes('-dry') }));
// Only client-agent runs have a request; fork proofs (agent-fork-*.json) are a different tool's record.
const newest = (xs: AgentProof[]) => xs.filter((x) => typeof x.request === 'string').sort((a, b) => b.at.localeCompare(a.at));
export const agentRuns = newest(bundled);

export function useAgentRuns() {
  const [runs, setRuns] = useState<AgentProof[]>(agentRuns);
  const [endpoint, setEndpoint] = useState<'unknown' | 'up' | 'down'>('unknown');
  const refresh = useCallback(async () => {
    try {
      const r = await fetch('/api/agent/runs');
      if (!r.ok) throw new Error(String(r.status));
      setRuns(newest(await r.json())); setEndpoint('up');
    } catch { setEndpoint('down'); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  return { runs, endpoint, refresh, setRuns };
}

export type Load<T> = { data: T | null; error: string; loading: boolean };

export function useStrategies(dep: Deployment | null) {
  const [st, setSt] = useState<Load<Strategy[]>>({ data: null, error: '', loading: !!dep });
  const reload = useCallback(async () => {
    if (!dep) return;
    try { const data = await listStrategies(client, dep); setSt({ data, error: '', loading: false }); }
    catch (e: any) { setSt((s) => ({ data: s.data, error: e?.shortMessage || e?.message || String(e), loading: false })); }
  }, [dep]);
  useEffect(() => { reload(); const t = setInterval(reload, 20_000); return () => clearInterval(t); }, [reload]);
  return { ...st, reload };
}

const routerEvents = routerAbi.filter((x: any) => x.type === 'event') as any[];

/** Full history once, then polls new blocks for router events. onNew fires for each new receipt. */
export function useAudit(dep: Deployment | null, routers: Address[], onNew?: (f: Fill) => void) {
  const [st, setSt] = useState<Load<Fill[]>>({ data: null, error: '', loading: true });
  const last = useRef<bigint>(0n);
  const key = routers.join(',');
  const cb = useRef(onNew); cb.current = onNew;
  useEffect(() => {
    if (!dep || !routers.length) return;
    let stop = false;
    (async () => {
      try {
        const head = await client.getBlockNumber();
        const fills = await history(client, routers, await startBlock(client, dep));
        if (stop) return;
        last.current = head;
        setSt({ data: fills, error: '', loading: false });
      } catch (e: any) { if (!stop) setSt({ data: null, error: e?.shortMessage || e?.message || String(e), loading: false }); }
    })();
    const t = setInterval(async () => {
      if (!last.current) return;
      try {
        const head = await client.getBlockNumber();
        if (head <= last.current) return;
        const logs = await client.getLogs({ address: routers, events: routerEvents, fromBlock: last.current + 1n, toBlock: head });
        last.current = head;
        const fresh = foldLogs(logs as Log[]);
        if (!fresh.length || stop) return;
        setSt((s) => ({ ...s, data: [...(s.data ?? []), ...fresh.filter((f) => !(s.data ?? []).some((x) => x.txHash === f.txHash && x.router === f.router))] }));
        fresh.forEach((f) => cb.current?.(f));
      } catch { /* transient RPC error: next tick retries */ }
    }, 8_000);
    return () => { stop = true; clearInterval(t); };
  }, [dep, key]);
  return st;
}

/** Primary ENS names for senders (Sepolia Universal Resolver), cached. */
export function useNames(addrs: Address[]) {
  const [names, setNames] = useState<Record<string, string | null>>({});
  const key = [...new Set(addrs)].sort().join(',');
  useEffect(() => {
    const todo = [...new Set(addrs)].filter((a) => !(a in names));
    if (!todo.length) return;
    Promise.all(todo.map(async (a) => [a, await primaryName(client, a)] as const)).then((r) => setNames((n) => ({ ...n, ...Object.fromEntries(r) })));
  }, [key]);
  return names;
}

/* ---------------- injected wallet (MetaMask) ---------------- */
declare global { interface Window { ethereum?: any } }
export type Wallet = { account: Address | null; wallet: WalletClient | null; connect: () => Promise<void>; error: string; setError: (s: string) => void; has: boolean };

export function useWallet(): Wallet {
  const [account, setAccount] = useState<Address | null>(null);
  const [error, setError] = useState('');
  const has = typeof window !== 'undefined' && !!window.ethereum;
  const wallet = has && account ? createWalletClient({ account, chain: sepolia, transport: custom(window.ethereum) }) : null;
  useEffect(() => {
    if (!has) return;
    const on = (a: string[]) => setAccount(a[0] ? getAddress(a[0]) : null);
    window.ethereum.request({ method: 'eth_accounts' }).then(on).catch(() => {});
    window.ethereum.on?.('accountsChanged', on);
    return () => window.ethereum.removeListener?.('accountsChanged', on);
  }, [has]);
  const connect = async () => {
    setError('');
    if (!has) { setError('No browser wallet found. Install MetaMask (or any injected wallet) to send from this page.'); return; }
    try {
      const a: string[] = await window.ethereum.request({ method: 'eth_requestAccounts' });
      setAccount(a[0] ? getAddress(a[0]) : null);
    } catch (e: any) { setError(e?.message || 'Wallet connection was rejected'); }
  };
  return { account, wallet, connect, error, setError, has };
}

export async function ensureSepolia() {
  const id = await window.ethereum.request({ method: 'eth_chainId' });
  if (Number(id) === sepolia.id) return;
  await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xaa36a7' }] });
}

export type { Fill, Strategy, Hex };
