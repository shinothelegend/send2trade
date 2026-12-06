import { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { formatEther, formatUnits, parseEther } from 'viem';
import {
  EDITABLE_KEYS, addrUrl, eip681, forkStrategy, inspect, receiptOf, upliftBps, validatePolicy, writePolicy,
  type Fill, type Strategy,
} from '../../agent/src/core';
import { client, deployment, ensureSepolia, useAgentRuns, useAudit, useStrategies, useWallet, type AgentProof, type Wallet } from './data';
import { Copy, Icon, Tx, shortHex } from './ui';
import { guaranteeDep, listGuaranteeStrategies, readGuarantees, receiptByHash, receiptImage, type Guarantee } from './extras';
import type { Hex } from 'viem';

const { dep } = deployment;
const usdc = (x: bigint, d = 2) => Number(formatUnits(x, 6)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const eth = (x: bigint) => formatEther(x);
const pct = (x: number | null | undefined) => (x === null || x === undefined ? '–' : `${Math.round(x * 100)}%`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const REASON_TEXT: Record<string, string> = {
  OVER_MAX_ETH: "over this name's limit", DAILY_CAP: "over this name's daily cap", PAUSED: 'this name is paused',
  ORACLE_STALE: 'price feed is stale', LIMIT_NOT_MET: "price is below this name's limit", REASON_7: "price is below this name's limit", POLICY_UNREADABLE: "this name's policy can't be read", SLIPPAGE_OR_SWAP_FAIL: 'price moved past the slippage cap',
};

/* ---------------- progress: Name → Policy → Uniswap → Beat plain swap? → Done ---------------- */
type Dot = 'idle' | 'run' | 'ok' | 'bad' | 'skip';
const STEPS = [['name', 'Name'], ['policy', 'Policy'], ['uniswap', 'Uniswap'], ['beat', 'Beat plain swap?'], ['done', 'Done']] as const;
function dotsFor(f: Fill): Dot[] {
  const policyBad = f.kind === 'rejected' && f.reason !== 'SLIPPAGE_OR_SWAP_FAIL';
  if (policyBad) return ['ok', 'bad', 'skip', 'skip', 'bad'];
  if (f.kind === 'rejected') return ['ok', 'ok', 'bad', 'skip', 'bad'];
  const up = upliftBps(f);
  return ['ok', 'ok', 'ok', f.benchmarkOut === null ? 'skip' : f.fee > 0n || (up !== null && up > 0) ? 'ok' : 'bad', 'ok'];
}
function Progress({ dots }: { dots: Dot[] }) {
  return <ol className="prog" aria-label="Progress">{STEPS.map(([k, t], i) => <li key={k} data-testid={`progress-step-${k}`} data-state={dots[i]} className={`p-${dots[i]}`}><i aria-hidden="true" /><span>{t}</span></li>)}</ol>;
}

/* ---------------- result card ---------------- */
const verdictOf = (f: Fill) => {
  if (f.kind !== 'executed') return `${eth(f.ethIn)} ETH refunded`;
  const up = upliftBps(f);
  return f.fee > 0n ? `Beat a plain swap by ${up !== null ? `+${up.toFixed(1)} bps` : 'a margin'} · fee ${usdc(f.fee, 4)} USDC` : "Didn't beat a plain swap · fee waived";
};

function Share({ f, label }: { f: Fill; label: string | null }) {
  const [img, setImg] = useState('');
  const url = `${location.origin}${location.pathname}?tx=${f.txHash}`;
  function open() {
    setImg(receiptImage({ name: `${label ?? shortHex(f.router)}.${dep?.parent ?? 'send2trade.eth'}`, ethIn: `${eth(f.ethIn)} ETH`, out: f.kind === 'executed' ? `${usdc(f.amountOut - f.fee)} USDC` : 'Refused', verdict: f.kind === 'executed' ? verdictOf(f) : `${REASON_TEXT[String(f.reason)] ?? f.reason} · ${verdictOf(f)}`, tx: `${f.txHash.slice(0, 18)}…${f.txHash.slice(-6)}` }));
  }
  return <>
    <button className="share-btn" data-testid="share-button" onClick={open}><Icon name="share" size={14} />Share</button>
    {img && <div className="sheet-bg center" onClick={() => setImg('')}><div className="share" data-testid="share-card" role="dialog" aria-label="Share this receipt" onClick={(e) => e.stopPropagation()}>
      <img src={img} alt="Receipt image" />
      <p className="mono small wrap">{url}</p>
      <div className="share-acts"><Copy value={url} label="receipt link" /><a className="btn btn-sm" href={img} download={`send2trade-${f.txHash.slice(0, 10)}.png`} data-testid="share-download">Download image</a><button className="btn btn-sm btn-light" onClick={() => setImg('')}>Close</button></div>
    </div></div>}
  </>;
}

function ResultCard({ f, label, own, guarantee }: { f: Fill | null; label: string | null; own: boolean; guarantee: bigint | null }) {
  if (!dep) return <aside className="result" data-testid="result-card" data-state="waiting"><p className="r-kicker">Result</p><p className="r-big">Waiting</p><p className="r-sub">for the Sepolia deployment</p></aside>;
  if (!f) return <aside className="result" data-testid="result-card" data-state="empty"><p className="r-kicker">Result</p><p className="r-big">–</p><p className="r-sub">Send to a name and the result lands here.</p></aside>;
  const up = upliftBps(f);
  return <aside className="result" data-testid="result-card" data-state={f.kind}>
    <p className="r-kicker">{own ? 'Your send' : new URLSearchParams(location.search).get('tx') ? 'Shared receipt' : 'Latest send on Sepolia'} · {label ?? shortHex(f.router)}</p>
    {f.kind === 'executed' ? <>
      <p className="r-big">{usdc(f.amountOut - f.fee)}</p>
      <p className="r-sub">USDC received for {eth(f.ethIn)} ETH</p>
      <p className="r-pill" data-testid="result-verdict">{verdictOf(f)}</p>
      {guarantee !== null && guarantee > 0n && <p className="r-pill r-guar" data-testid="result-guarantee"><Icon name="shield" size={16} />Guarantee paid +{usdc(guarantee, 4)} USDC</p>}
    </> : <>
      <p className="r-big r-refused">Refused</p>
      <p className="r-sub">{REASON_TEXT[String(f.reason)] ?? f.reason}</p>
      <p className="r-pill" data-testid="result-verdict">{eth(f.ethIn)} ETH {f.refundEscrowed ? 'held for claimRefund()' : 'refunded in the same transaction'}</p>
    </>}
    <div className="r-foot"><p className="r-tx">block {String(f.blockNumber)} · <Tx hash={f.txHash} /></p><Share f={f} label={label} /></div>
  </aside>;
}

/* ---------------- name picker ---------------- */
function Picker({ list, sel, setSel }: { list: Strategy[]; sel: string; setSel: (l: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { const h = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); }; addEventListener('mousedown', h); return () => removeEventListener('mousedown', h); }, []);
  const s = list.find((x) => x.label === sel);
  return <div className="picker" ref={ref}>
    <button type="button" className="pick-btn" data-testid="name-picker" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
      <span className="pick-name">{s ? s.label : 'Pick a name'}<small>.{dep?.parent ?? 'send2trade.eth'}</small></span><Icon name="chevron" size={16} />
    </button>
    {open && <ul className="pick-list" role="listbox">{list.map((x) => <li key={x.label} role="option" aria-selected={x.label === sel}>
      <button type="button" data-testid={`name-option-${x.label}`} onClick={() => { setSel(x.label); setOpen(false); }}>
        <b>{x.label}</b><span>max {x.maxEth !== null ? eth(x.maxEth) : '?'} ETH · win {pct(x.score?.winRate)}</span>
      </button></li>)}</ul>}
  </div>;
}

/* ---------------- side sheet: records, pay link, edit policy, fork ---------------- */
const KEY_LABEL: Record<string, string> = { 's2t.minUsdcPerEth': 'Limit: min USDC per ETH (base units)', 's2t.maxEth': 'Max per send (ETH)', 's2t.feeBps': 'Fee cap (bps)', 's2t.maxSlippageBps': 'Slippage cap (bps)' };
const short = (k: string) => k.replace('s2t.', '');

function EditPolicy({ s, wallet, onDone, limitRaw }: { s: Strategy; wallet: Wallet; onDone: () => void; limitRaw: string | null }) {
  const keys: string[] = limitRaw !== null ? [...EDITABLE_KEYS, 's2t.minUsdcPerEth'] : [...EDITABLE_KEYS];
  const current = (k: string) => (k === 's2t.minUsdcPerEth' ? limitRaw ?? '' : s.records[k] ?? '');
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(keys.map((k) => [k, current(k)])));
  const [busy, setBusy] = useState(''); const [err, setErr] = useState('');
  const [done, setDone] = useState<{ txHash: string; readBack: Record<string, string> } | null>(null);
  const isOwner = !!wallet.account && !!s.owner && wallet.account.toLowerCase() === s.owner.toLowerCase();
  const changes = Object.fromEntries(Object.entries(vals).filter(([k, v]) => v.trim() !== current(k)));
  const errors = Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, validatePolicy(k, v)]));
  async function save() {
    if (!wallet.wallet) return; setErr(''); setDone(null);
    try { setBusy('Confirm in wallet…'); await ensureSepolia(); const r = await writePolicy(client, wallet.wallet, dep!, s, changes); setDone(r); onDone(); }
    catch (e: any) { setErr(e?.shortMessage || e?.message || String(e)); } finally { setBusy(''); }
  }
  return <section className="sh-sec">
    <h3>Edit policy</h3>
    {!isOwner && <p className="muted">Only the owner of this name ({s.owner ? shortHex(s.owner) : '?'}) can edit. {!wallet.account && <button className="link" onClick={wallet.connect}>Connect wallet</button>}</p>}
    {keys.map((k) => <label key={k} className="field"><span>{KEY_LABEL[k]}</span>
      <input data-testid={`edit-${short(k)}`} inputMode="decimal" value={vals[k]} disabled={!isOwner || !!busy} onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))} />
      {errors[k] && <small className="warn">{errors[k]}</small>}</label>)}
    <button className="btn" data-testid="edit-save" disabled={!isOwner || Object.values(errors).some(Boolean) || !Object.keys(changes).length || !!busy} onClick={save}>{busy || 'Save to ENS'}</button>
    {err && <p className="err" role="alert">{err}</p>}
    {done && <div className="ok" data-testid="edit-readback" role="status"><b>Saved. Read back from ENS:</b>{Object.entries(done.readBack).map(([k, v]) => <span key={k} className="mono">{k} = {v}</span>)}<Tx hash={done.txHash} /></div>}
  </section>;
}

function ForkPanel({ s, wallet, onDone }: { s: Strategy; wallet: Wallet; onDone: () => void }) {
  const [label, setLabel] = useState(`${s.label}-fork`);
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(EDITABLE_KEYS.map((k) => [k, s.records[k] ?? ''])));
  const [busy, setBusy] = useState(''); const [err, setErr] = useState('');
  const [done, setDone] = useState<{ txHash: string; strategy: Strategy } | null>(null);
  const bad = !/^[a-z0-9-]{1,63}$/.test(label) || Object.entries(vals).some(([k, v]) => v.trim() && validatePolicy(k, v));
  async function fork() {
    if (!wallet.account || !wallet.wallet) { await wallet.connect(); return; }
    setErr(''); setDone(null);
    try { setBusy('Confirm in wallet…'); await ensureSepolia(); const r = await forkStrategy(client, wallet.wallet, dep!, s, label, { maxEth: vals['s2t.maxEth'], feeBps: vals['s2t.feeBps'], maxSlippageBps: vals['s2t.maxSlippageBps'] }); setDone(r); onDone(); }
    catch (e: any) { setErr(e?.shortMessage || e?.message || String(e)); } finally { setBusy(''); }
  }
  return <section className="sh-sec">
    <h3>Fork into your own name</h3>
    <p className="muted">You own the new name and its fees; 20% of any fee it earns goes to the owner of {s.label}.</p>
    <label className="field"><span>New name</span><div className="suffix"><input data-testid="fork-label" value={label} onChange={(e) => setLabel(e.target.value.toLowerCase())} /><em>.{dep!.parent}</em></div></label>
    {EDITABLE_KEYS.map((k) => <label key={k} className="field"><span>{KEY_LABEL[k]}</span><input data-testid={`fork-${short(k)}`} inputMode="decimal" value={vals[k]} onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))} /></label>)}
    <button className="btn" data-testid="fork-submit" disabled={bad || !!busy} onClick={fork}>{busy || (wallet.account ? 'Fork' : 'Connect wallet to fork')}</button>
    {err && <p className="err" role="alert">{err}</p>}
    {done && <div className="ok" data-testid="fork-result" role="status"><b>Forked: {done.strategy.name}</b><span className="mono">forkOf = {done.strategy.forkOf}</span><Tx hash={done.txHash} /></div>}
  </section>;
}

function Sheet({ s, wallet, onClose, onChanged, limitRaw }: { s: Strategy; wallet: Wallet; onClose: () => void; onChanged: () => void; limitRaw: string | null }) {
  const [qr, setQr] = useState('');
  const link = eip681(s.name, s.maxEth && s.maxEth < 10n ** 15n ? s.maxEth : 10n ** 15n);
  useEffect(() => { QRCode.toDataURL(link, { margin: 1, width: 160 }).then(setQr).catch(() => setQr('')); }, [link]);
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k); }, [onClose]);
  return <div className="sheet-bg" onClick={onClose}>
    <aside className="sheet" data-testid="sheet" role="dialog" aria-modal="true" aria-label={s.name} onClick={(e) => e.stopPropagation()}>
      <header className="sh-head"><div><b>{s.label}</b><small>.{dep!.parent}</small></div><button className="icon-btn" onClick={onClose} aria-label="Close"><Icon name="x" size={16} /></button></header>
      {s.forkOf && <p className="muted">Forked from {s.forkOf}</p>}
      <EditPolicy s={s} wallet={wallet} onDone={onChanged} limitRaw={limitRaw} />
      <ForkPanel s={s} wallet={wallet} onDone={onChanged} />
      <section className="sh-sec">
        <h3>ENS records</h3>
        <dl className="recs" data-testid="ens-records">{Object.entries(s.records).filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        <p className="muted small">Resolves to <a href={addrUrl(s.address)} target="_blank" rel="noreferrer">{shortHex(s.address)}</a>. The router reads these records inside every send.</p>
      </section>
      <section className="sh-sec">
        <h3>Pay link</h3>
        <div className="pay">{qr && <img src={qr} width={120} height={120} alt={`QR code for ${link}`} />}<div><p className="mono small wrap">{link}</p><Copy value={link} label="pay link" /></div></div>
      </section>
    </aside>
  </div>;
}

/* ---------------- agent ---------------- */
function lines(p: AgentProof) {
  const tr = p.mcpTrace ?? [];
  const list: any[] = tr.find((t) => t.tool === 'list_strategies' && !t.isError)?.result?.strategies ?? [];
  const sims = tr.filter((t) => t.tool === 'simulate');
  const ex = tr.find((t) => t.tool === 'execute');
  const amount = String(ex?.args?.eth ?? sims[0]?.args?.eth ?? p.request.match(/\d*\.?\d+/)?.[0] ?? '?');
  const skipped = list.filter((s) => s.paused || (s.maxEth !== null && Number(amount) > Number(s.maxEth)) || sims.some((t) => t.args?.name === s.name && t.result?.verdict && t.result.verdict !== 'OK'))
    .map((s) => `${s.name.split('.')[0]} (${s.paused ? 'paused' : Number(amount) > Number(s.maxEth) ? `max ${s.maxEth} ETH` : 'policy said no'})`);
  const chosen = p.picked ?? ex?.args?.name ?? null;
  const c = list.find((s) => s.name === chosen);
  const v = c?.vsPlainSwap;
  return {
    considered: `Considered ${list.length} names for ${amount} ETH`,
    skipped: skipped.length ? `Skipped ${skipped.join(', ')}` : 'Skipped none',
    chose: chosen ? `Chose ${chosen.split('.')[0]}: win rate vs plain swap ${typeof v === 'object' && v.winRate !== null ? `${Math.round(v.winRate * 100)}%` : 'n/a'}${typeof v === 'object' && v.avgUpliftBps !== null ? `, uplift ${Number(v.avgUpliftBps).toFixed(1)} bps` : ''}` : 'Nothing fit',
    tx: ex && !ex.isError ? ex.result : null,
    dry: !!p.dry,
    note: (p as any).noteTx as string | undefined, summary: (p as any).summary as string | undefined,
  };
}

function Agent({ onCreated }: { onCreated: () => void }) {
  const { runs, endpoint, refresh, setRuns } = useAgentRuns();
  const [mode, setMode] = useState<'swap' | 'create'>('swap');
  const [q, setQ] = useState('swap 0.008 ETH to USDC');
  const [cq, setCq] = useState('a strategy that swaps up to 0.01 ETH, fee 20 bps, max slippage 0.5%');
  const [created, setCreated] = useState<any | null>(null);
  async function create() {
    setBusy(true); setErr(''); setCreated(null);
    try {
      const r = await fetch('/api/agent/create', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: cq }) });
      if (r.status === 404) throw new Error('The agent endpoint has no /create yet. Restart pnpm --dir agent serve once it lands.');
      const j = await r.json();
      if (!r.ok || j.ok === false || j.error) throw new Error(j.error || 'create failed');
      setCreated(j.result ?? j.proof?.result ?? j); onCreated();
    } catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const latest = runs[0];
  async function run() {
    setBusy(true); setErr('');
    const amt = q.match(/\d*\.?\d+/)?.[0] ?? '0.008';
    try {
      const r = await fetch('/api/agent/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eth: amt, llm: true, live: true, request: q }) });
      const j = await r.json();
      if (j.proof) setRuns((xs) => [j.proof, ...xs.filter((x) => x.file !== j.proof.file)]);
      if (!j.ok) setErr(j.error || 'agent run failed');
      refresh();
    } catch (e: any) { setErr(e?.message || String(e)); } finally { setBusy(false); }
  }
  const l = latest ? lines(latest) : null;
  return <section className="sec" id="agent">
    <h2>Ask the agent</h2>
    <p className="muted">An AI agent reads every name over MCP, skips the ones that can't take your amount, and pays the one that beats a plain swap most often.</p>
    <div className="seg" role="tablist" aria-label="Agent mode">
      <button role="tab" aria-selected={mode === 'swap'} data-testid="agent-mode-swap" onClick={() => setMode('swap')}>Swap</button>
      <button role="tab" aria-selected={mode === 'create'} data-testid="agent-mode-create" onClick={() => setMode('create')}>Create a strategy</button>
    </div>
    {mode === 'swap' ? <div className="ask">
      <input data-testid="agent-input" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Ask the agent" />
      <button className="btn" data-testid="agent-run" disabled={busy || endpoint !== 'up'} onClick={run}>{busy ? 'Running…' : 'Run'}</button>
    </div> : <div className="ask">
      <input data-testid="agent-create-input" value={cq} onChange={(e) => setCq(e.target.value)} aria-label="Describe a strategy" />
      <button className="btn" data-testid="agent-create-run" disabled={busy || endpoint !== 'up'} onClick={create}>{busy ? 'Creating…' : 'Create'}</button>
    </div>}
    {mode === 'create' && created && <div className="created" data-testid="agent-create-result">
      <b>{created.name ?? created.ensName ?? 'New strategy'}</b>
      {created.records && <dl className="recs">{Object.entries(created.records as Record<string, string>).filter(([, v]) => v).slice(0, 8).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
      {(created.txHash ?? created.tx) && <Tx hash={created.txHash ?? created.tx} />}
    </div>}
    {endpoint === 'down' && <p className="muted small">The agent runs on your machine: start <code>pnpm --dir agent serve</code> to run it here. Showing the latest recorded run.</p>}
    {err && <p className="err" role="alert">{err}</p>}
    {mode === 'swap' && l && <ol className="tl" data-testid="agent-timeline">
      <li>{l.considered}</li>
      <li>{l.skipped}</li>
      <li className="tl-chose">{l.chose}</li>
      {(l.note || l.summary) && <li data-testid="agent-note">{l.summary ?? 'Run note'}{l.note && <> · on-chain note <Tx hash={l.note} /></>}</li>}
      <li>{l.tx ? <>Paid by name: {l.tx.usdcOut ? `${l.tx.usdcOut} USDC` : l.tx.status} · <Tx hash={l.tx.txHash} /></> : l.dry ? 'Dry run: nothing sent' : 'Nothing sent'}</li>
    </ol>}
  </section>;
}

/* ---------------- page ---------------- */
export default function App() {
  const wallet = useWallet();
  const st = useStrategies(dep);
  const routers = useMemo(() => (st.data ?? []).map((s) => s.address), [st.data]);
  const audit = useAudit(dep, routers);
  const [sel, setSel] = useState('');
  const [amt, setAmt] = useState('0.005');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [mine, setMine] = useState<Fill | null>(null);
  const [dots, setDots] = useState<Dot[]>(['idle', 'idle', 'idle', 'idle', 'idle']);
  const [sheet, setSheet] = useState<string | null>(null);
  const [guar, setGuar] = useState<Record<string, Guarantee>>({});
  const [shared, setShared] = useState<Fill | null>(null);
  const [guarAmt, setGuarAmt] = useState<bigint | null>(null);
  const [gList, setGList] = useState<Strategy[]>([]);
  useEffect(() => { listGuaranteeStrategies().then(setGList).catch(() => setGList([])); }, []);
  useEffect(() => { if (dep && st.data) readGuarantees(dep, st.data).then((g) => setGuar((x) => ({ ...x, ...g }))).catch(() => {}); }, [st.data]);
  useEffect(() => { if (guaranteeDep && gList.length) readGuarantees(guaranteeDep, gList).then((g) => setGuar((x) => ({ ...x, ...g }))).catch(() => {}); }, [gList]);
  useEffect(() => { // a shared receipt link: ?tx=0x...
    const h = new URLSearchParams(location.search).get('tx');
    if (h && /^0x[0-9a-fA-F]{64}$/.test(h)) receiptByHash(h as Hex).then((r) => { if (r.fill) { setShared(r.fill); setGuarAmt(r.guarantee); } }).catch(() => {});
  }, []);
  useEffect(() => { if (!sel && st.data?.length) setSel(st.data[0].label); }, [st.data, sel]);
  const shown = mine ?? shared ?? (audit.data?.length ? audit.data[audit.data.length - 1] : null);
  const labelOf = (r: string) => st.data?.find((s) => s.address.toLowerCase() === r.toLowerCase())?.label ?? gList.find((s) => s.address.toLowerCase() === r.toLowerCase())?.name ?? null;
  useEffect(() => { if (shown && !busy) setDots(dotsFor(shown)); }, [shown?.txHash]);
  useEffect(() => { if (shown) receiptByHash(shown.txHash).then((r) => setGuarAmt(r.guarantee)).catch(() => setGuarAmt(null)); }, [shown?.txHash]);
  const s = st.data?.find((x) => x.label === sel) ?? null;
  let wei: bigint | null = null; try { wei = amt && Number(amt) > 0 ? parseEther(amt) : null; } catch { wei = null; }

  async function send() {
    if (!s || !wei) return;
    setMsg('');
    if (!wallet.account || !wallet.wallet) { await wallet.connect(); return; }
    try {
      setDots(['run', 'idle', 'idle', 'idle', 'idle']); setBusy('Resolving…');
      await ensureSepolia();
      const fresh = await inspect(client, dep!, s.label);
      setDots(['ok', 'run', 'idle', 'idle', 'idle']); setBusy('Confirm in wallet…');
      const hash = await wallet.wallet.sendTransaction({ account: wallet.account, chain: wallet.wallet.chain, to: fresh.address, value: wei });
      setBusy('Waiting for the block…'); setDots(['ok', 'run', 'run', 'idle', 'idle']);
      const r = await receiptOf(client, fresh, hash);
      if (!r.fill) throw new Error(`Transaction ${r.status}`);
      const final = dotsFor(r.fill);
      for (let i = 1; i <= final.length; i++) { setDots([...final.slice(0, i), ...final.slice(i).map(() => 'idle' as Dot)]); await sleep(280); }
      setMine(r.fill);
    } catch (e: any) { setMsg(e?.shortMessage || e?.message || String(e)); setDots((d) => d.map((x) => (x === 'run' ? 'bad' : x))); }
    finally { setBusy(''); }
  }

  return <div className="page">
    <nav className="nav" aria-label="Main">
      <a className="brand" href="#top"><span className="mark" aria-hidden="true"><Icon name="arrow" size={14} /></span>Send2Trade</a>
      <div className="nav-links"><a href="#top">Send</a><a href="#strategies">Strategies</a><a href="#agent">Agent</a></div>
      {wallet.account ? <span className="btn btn-sm btn-light" title={wallet.account}>{shortHex(wallet.account)}</span>
        : <button className="btn btn-sm" data-testid="connect-wallet" onClick={wallet.connect}>Connect wallet</button>}
    </nav>
    {wallet.error && <p className="banner" role="alert">{wallet.error} <button className="link" onClick={() => wallet.setError('')}>Dismiss</button></p>}

    <main id="top">
      <section className="hero">
        <div className="hero-l">
          <span className="chip"><i className="live" />Live on Sepolia</span>
          <h1>Send ETH to a name. Get the better trade.</h1>
          <p className="lede">Each name is a trading strategy with its rules in ENS. It swaps on Uniswap and only earns a fee when it beats a plain swap.</p>
          <div className="send">
            <label className="amt"><span className="sr">Amount in ETH</span><input data-testid="amount-input" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ''))} /><em>ETH</em></label>
            
            {st.data ? <Picker list={st.data} sel={sel} setSel={setSel} /> : <div className="pick-btn pick-wait">{dep ? 'Loading names…' : 'Waiting for deployment'}</div>}
            <button className="btn btn-send" data-testid="send-button" disabled={!s || !wei || !!busy} onClick={send}>{busy || (wallet.account ? 'Send' : 'Connect & send')}</button>
          </div>
          {s && wei && s.maxEth !== null && wei > s.maxEth && <p className="hint warn">Over {s.label}'s limit of {eth(s.maxEth)} ETH: the router will refund it in the same transaction.</p>}
          {msg && <p className="err" role="alert">{msg}</p>}
          <Progress dots={dots} />
        </div>
        <ResultCard f={shown} label={shown ? labelOf(shown.router) : null} own={!!mine} guarantee={guarAmt} />
      </section>

      <section className="sec" id="strategies">
        <h2>Strategies</h2>
        {!dep ? <p className="muted">Waiting for the Sepolia deployment.</p> : st.error && !st.data ? <p className="err">{st.error}</p> : !st.data ? <p className="muted">Reading names from ENS…</p> :
          <ul className="rows">
            <li className="row row-head" aria-hidden="true"><span>Name</span><span>Win rate vs plain swap</span><span>Fee cap</span><span>Max per send</span><span>Owner</span><span /></li>
            {st.data.map((x) => <li key={x.label} className={`row${x.label === sel ? ' on' : ''}`} data-testid={`strategy-row-${x.label}`}>
              <button className="row-main" onClick={() => { setSel(x.label); document.getElementById('top')?.scrollIntoView({ behavior: 'smooth' }); }}>
                <span className="r-name"><b>{x.label}</b><small>{x.forkOf ? `fork of ${x.forkOf.split('.')[0]}` : `.${dep.parent}`}</small></span>
                <span className="r-cell" data-k="Win rate">{pct(x.score?.winRate)}{x.score && <small> of {x.score.executions}</small>}</span>
                <span className="r-cell" data-k="Fee cap">{x.feeBps ?? '?'} bps</span>
                <span className="r-cell" data-k="Max">{x.maxEth !== null ? `${eth(x.maxEth)} ETH` : '?'}</span>
                <span className="r-badges">{guar[x.name]?.on && <span className="badge b-guar" data-testid={`guarantee-badge-${x.label}`} title="Never worse than a plain swap"><Icon name="shield" size={12} />Never worse than a plain swap{guar[x.name]?.bond ? ` · bond ${guar[x.name]!.bond}` : ''}</span>}{guar[x.name]?.limit && <span className="badge b-lim" data-testid={`limit-badge-${x.label}`}>Limit ≥ {guar[x.name]!.limit} USDC/ETH</span>}{x.demoted ? <span className="badge b-bad">Demoted</span> : null}<span className={`badge ${x.trust === 'guarded' ? 'b-ok' : 'b-warn'}`}>{x.trust === 'guarded' ? 'Guarded' : 'Creator-controlled'}</span></span>
              </button>
              <button className="more" data-testid={`row-menu-${x.label}`} aria-label={`More for ${x.label}`} onClick={() => setSheet(x.label)}>⋯</button>
            </li>)}
            {gList.map((x) => <li key={x.name} className="row" data-testid={`strategy-row-g-${x.label}`}>
              <div className="row-main">
                <span className="r-name"><b>{x.label}</b><small>.{guaranteeDep!.parent}</small></span>
                <span className="r-cell" data-k="Win rate">{pct(x.score?.winRate)}{x.score && <small> of {x.score.executions}</small>}</span>
                <span className="r-cell" data-k="Fee cap">{x.feeBps ?? '?'} bps</span>
                <span className="r-cell" data-k="Max">{x.maxEth !== null ? `${eth(x.maxEth)} ETH` : '?'}</span>
                <span className="r-badges">{guar[x.name]?.on ? <span className="badge b-guar" data-testid={`guarantee-badge-g-${x.label}`} title="Never worse than a plain swap"><Icon name="shield" size={12} />Never worse than a plain swap{guar[x.name]?.bond ? ` · bond ${guar[x.name]!.bond}` : ''}</span> : <span className="badge b-warn">No bond</span>}</span>
              </div>
            </li>)}
          </ul>}
      </section>

      <Agent onCreated={st.reload} />
    </main>
    <footer className="foot">Sepolia testnet · every number here is read from the chain · <a href={dep?.names ? addrUrl(dep.names) : '#'} target="_blank" rel="noreferrer">resolver</a></footer>
    {sheet && st.data?.find((x) => x.label === sheet) && <Sheet s={st.data.find((x) => x.label === sheet)!} wallet={wallet} onClose={() => setSheet(null)} onChanged={() => { st.reload(); if (dep && st.data) readGuarantees(dep, st.data).then((g) => setGuar((x) => ({ ...x, ...g }))).catch(() => {}); }} limitRaw={guar[st.data.find((x) => x.label === sheet)!.name]?.limitRaw ?? null} />}
  </div>;
}
