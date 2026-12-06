import { useEffect, useMemo, useState, type ReactNode } from 'react';
import QRCode from 'qrcode';
import { formatEther, formatUnits, parseEther, type Address } from 'viem';
import {
  EDITABLE_KEYS, addrUrl, eip681, forkStrategy, inspect, validatePolicy, writePolicy, preview, qualityBps, receiptOf, routerAbi, scorecard, upliftBps,
  type Fill, type Strategy,
} from '../../agent/src/core';
import { client, useAgentRuns, type AgentProof, deployment, ensureSepolia, useAudit, useNames, useStrategies, useWallet, type Wallet } from './data';
import { Copy, Icon, State, Tx, Wordmark, shortHex } from './ui';

const { dep } = deployment;
const HAS_BENCH = routerAbi.some((x: any) => x.type === 'event' && (x.name === 'FeeWaived' || (x.name === 'Executed' && x.inputs.some((i: any) => /bench/i.test(i.name)))));
const usdc = (x: bigint | null | undefined, d = 2) => (x === null || x === undefined ? '…' : Number(formatUnits(x, 6)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const eth = (x: bigint | null | undefined) => (x === null || x === undefined ? '…' : formatEther(x));
const bps = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${x > 0 ? '+' : ''}${x.toFixed(1)} bps`);
/** Price vs the Chainlink reference. The Sepolia pools trade far from Chainlink, so big gaps are shown as a ratio. */
const vsOracle = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : Math.abs(x) > 2000 ? `${(1 + x / 10_000).toFixed(1)}× Chainlink` : bps(x));
const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${Math.round(x * 100)}%`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const POLICY_REASONS = ['PAUSED', 'OVER_MAX_ETH', 'DAILY_CAP', 'ORACLE_STALE', 'POLICY_UNREADABLE'];

/* ---------------- header + market bar (Seter terminal chrome) ---------------- */
function AppHeader({ wallet }: { wallet: Wallet }) {
  return <header className="ahead">
    <a href="#top" aria-label="Send2Trade"><Wordmark /></a>
    <nav className="ahead-nav" aria-label="Sections"><a href="#strategies">Strategies</a><a href="#xray">X-Ray</a><a href="#audit">Audit log</a></nav>
    <div className="ahead-right">
      <span className="net"><i className="live" />Sepolia testnet</span>
      {wallet.account
        ? <span className="btn btn-ghost btn-sm account-button" title={wallet.account}><span>{shortHex(wallet.account)}</span></span>
        : <button className="btn btn-primary btn-sm" onClick={wallet.connect}><Icon name="wallet" size={15} />Connect wallet</button>}
    </div>
  </header>;
}

function MarketBar({ strategies, fills }: { strategies: Strategy[] | null; fills: Fill[] | null }) {
  const sc = fills ? scorecard(fills) : null;
  const spot = strategies?.find((s) => s.spotOutPerEth)?.spotOutPerEth ?? null;
  const cell = (label: string, value: ReactNode) => <div className="mb-cell"><span>{label}</span><b>{value}</b></div>;
  return <section className="mbar dark" aria-label="Market">
    <div className="mb-pair"><span className="s2t-mark s2t-mark-lg" aria-hidden="true"><Icon name="arrow" size={18} /></span><div><b>{dep?.parent ?? 'send2trade.eth'}</b><small>Send ETH to a name · get USDC back</small></div></div>
    <div className="mb-last"><span className="num">{spot ? spot.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '…'}</span><small>USDC per ETH · Uniswap v4 pool spot</small></div>
    <div className="mb-cells">
      {!dep ? cell('Status', <span className="gold">Waiting for deployment</span>) : <>
        {cell('Strategies', strategies ? strategies.length : '…')}
        {cell('Executed', sc ? <span className="up">{sc.allowed}</span> : '…')}
        {cell('Rejected + refunded', sc ? <span className="down">{sc.rejected}</span> : '…')}
        {cell('Volume', sc ? `${Number(sc.volumeEth).toFixed(4)} ETH` : '…')}
        {cell('Wins vs plain swap', sc ? (sc.winRate === null ? 'n/a' : `${sc.wins}/${sc.allowed} · ${pct(sc.winRate)}`) : '…')}
        {cell('Pool vs Chainlink', sc ? vsOracle(sc.avgQualityBps) : '…')}
        {dep.names && <div className="mb-cell"><span>Resolver</span><b><a href={addrUrl(dep.names)} target="_blank" rel="noreferrer">{shortHex(dep.names)} <Icon name="external" size={11} /></a></b></div>}
      </>}
    </div>
  </section>;
}

/* ---------------- strategy cards ---------------- */
function TrustBadge({ s }: { s: Strategy }) {
  if (s.trust === 'guarded') return <span className="ok-chip" title="The ENS name is owned by a contract: policy edits follow its rules"><Icon name="lock" size={12} />Guarded</span>;
  if (s.trust === 'creator') return <span className="warn-chip" title="The ENS name is owned by an EOA that can edit the policy records instantly"><Icon name="warn" size={12} />Creator-controlled</span>;
  return <span className="bad-chip">Owner unknown</span>;
}

const lpLabel = (s: Strategy) => (s.poolFee === 0 ? 'best tier' : `${s.poolFee / 10_000}%`);

/** Fork into your own subname: same token and pool setting, editable limits; 20% of the fork's fees go to the parent's owner. */
function ForkPanel({ s, wallet, onDone }: { s: Strategy; wallet: Wallet; onDone: () => void }) {
  const [label, setLabel] = useState(`${s.label}-fork`);
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(EDITABLE_KEYS.map((k) => [k, s.records[k] ?? ''])));
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState<{ txHash: string; strategy: Strategy } | null>(null);
  const labelErr = /^[a-z0-9-]{1,63}$/.test(label) ? null : 'lowercase letters, digits and dashes';
  const errors = Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, v.trim() ? validatePolicy(k, v) : null]));
  const invalid = !!labelErr || Object.values(errors).some(Boolean);
  async function fork() {
    setErr(''); setDone(null);
    if (!wallet.account || !wallet.wallet) { await wallet.connect(); return; }
    try {
      setBusy('Switching to Sepolia…'); await ensureSepolia();
      setBusy('Confirm forkStrategy in your wallet…');
      const r = await forkStrategy(client, wallet.wallet, dep!, s, label, { maxEth: vals['s2t.maxEth'], feeBps: vals['s2t.feeBps'], maxSlippageBps: vals['s2t.maxSlippageBps'] });
      setDone(r); onDone();
    } catch (e: any) { setErr(e?.shortMessage || e?.message || String(e)); }
    finally { setBusy(''); }
  }
  return <div className="drawer">
    <p className="label">Fork {s.name} into your own name</p>
    <label className="fld"><span>New name</span><div className="fld-in"><input value={label} onChange={(e) => setLabel(e.target.value.toLowerCase())} aria-label="New strategy label" /><em>.{dep!.parent}</em></div>{labelErr && <small className="warn">{labelErr}</small>}</label>
    <div className="edit-grid">{EDITABLE_KEYS.map((k) => <label key={k} className="fld"><span>{KEY_LABEL[k]}</span>
      <div className="fld-in"><input inputMode="decimal" value={vals[k]} onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))} aria-label={`Fork ${k}`} /></div>
      {errors[k] && <small className="warn">{errors[k]}</small>}</label>)}</div>
    <button className="btn btn-primary btn-sm" disabled={invalid || !!busy} onClick={fork}>{busy || (wallet.account ? `Fork as ${label}.${dep!.parent}` : 'Connect wallet to fork')}</button>
    {err && <p className="form-note down" role="alert">{err}</p>}
    {done && <div className="readback" role="status"><p className="label up">Forked · read back from ENS</p><p className="mono small"><b>{done.strategy.name}</b> → {shortHex(done.strategy.address)}</p><p className="mono small">s2t.forkOf = {done.strategy.forkOf}</p><Tx hash={done.txHash} /></div>}
    <p className="form-note">You own the new name and its fees. Same token and pool setting as the parent; your limits are capped by the router (0.1 ETH, 100 bps fee, 1000 bps slippage). 20% of any performance fee your fork earns goes to the owner of {s.label}.</p>
  </div>;
}

const KEY_LABEL: Record<string, string> = { 's2t.maxEth': 'Max per send (ETH)', 's2t.feeBps': 'Fee cap (bps)', 's2t.maxSlippageBps': 'Slippage cap (bps)' };

/** Owner-only: writes s2t.* policy records through the resolver; the router reads them in the very next send. */
function EditPolicy({ s, wallet, onDone }: { s: Strategy; wallet: Wallet; onDone: () => void }) {
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(EDITABLE_KEYS.map((k) => [k, s.records[k] ?? ''])));
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState<{ txHash: string; readBack: Record<string, string> } | null>(null);
  const isOwner = !!wallet.account && !!s.owner && wallet.account.toLowerCase() === s.owner.toLowerCase();
  const changes = Object.fromEntries(Object.entries(vals).filter(([k, v]) => v.trim() !== (s.records[k] ?? '')));
  const errors = Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, validatePolicy(k, v)]));
  const invalid = Object.values(errors).some(Boolean);
  async function save() {
    setErr(''); setDone(null);
    if (!wallet.wallet) return;
    try {
      setBusy('Switching to Sepolia…'); await ensureSepolia();
      setBusy('Confirm setTexts in your wallet…');
      const r = await writePolicy(client, wallet.wallet, dep!, s, changes);
      setDone(r); onDone();
    } catch (e: any) { setErr(e?.shortMessage || e?.message || String(e)); }
    finally { setBusy(''); }
  }
  return <div className="drawer">
    <p className="label">Edit policy · ENS text records on {s.name}</p>
    {!wallet.account ? <p className="form-note">Only the name owner ({s.owner ? shortHex(s.owner) : '?'}) can edit. <button className="link" onClick={wallet.connect}>Connect wallet</button></p>
      : !isOwner ? <p className="form-note">Connected as {shortHex(wallet.account)}. Only the name owner ({s.owner ? shortHex(s.owner) : '?'}) can edit these records; the resolver rejects anyone else.</p> : null}
    <div className="edit-grid">{EDITABLE_KEYS.map((k) => <label key={k} className="fld"><span>{KEY_LABEL[k]} <code className="dim">{k}</code></span>
      <div className="fld-in"><input inputMode="decimal" value={vals[k]} disabled={!isOwner || !!busy} onChange={(e) => setVals((v) => ({ ...v, [k]: e.target.value }))} aria-label={k} /></div>
      {errors[k] && <small className="warn">{errors[k]}</small>}
    </label>)}</div>
    <button className="btn btn-primary btn-sm" disabled={!isOwner || invalid || !Object.keys(changes).length || !!busy} onClick={save}>{busy || (Object.keys(changes).length ? `Write ${Object.keys(changes).length} record${Object.keys(changes).length > 1 ? 's' : ''}` : 'No changes')}</button>
    {err && <p className="form-note down" role="alert">{err}</p>}
    {done && <div className="readback" role="status"><p className="label up">Written · read back from ENS</p>{Object.entries(done.readBack).map(([k, v]) => <p key={k} className="mono small">{k} = <b>{v}</b></p>)}<Tx hash={done.txHash} /></div>}
    <p className="form-note">The router reads these records inside receive(), so the next send uses the new values. Creator-controlled names change instantly; that is what the ⚠ badge warns about.</p>
  </div>;
}

function StrategyCard({ s, fills, selected, onSelect, onXray, wallet, onChanged }: { s: Strategy; fills: Fill[]; selected: boolean; onSelect: () => void; onXray: () => void; wallet: Wallet; onChanged: () => void }) {
  const [drawer, setDrawer] = useState<'' | 'ens' | 'pay' | 'agent' | 'edit' | 'fork'>('');
  const [qr, setQr] = useState('');
  const sc = scorecard(fills);
  const win = s.score?.winRate ?? sc.winRate;
  const uplift = s.score?.avgUpliftBps ?? sc.avgUpliftBps;
  const payWei = s.maxEth && s.maxEth < 1_000_000_000_000_000n ? s.maxEth : 1_000_000_000_000_000n;
  const link = eip681(s.name, payWei);
  useEffect(() => { if (drawer === 'pay') QRCode.toDataURL(link, { margin: 1, width: 180 }).then(setQr).catch(() => setQr('')); }, [drawer, link]);
  const toggle = (d: typeof drawer) => setDrawer((x) => (x === d ? '' : d));
  const cmd = `pnpm --dir agent agent ${eth(payWei)}`;
  return <article className={`scard${selected ? ' on' : ''}`}>
    <header className="scard-head">
      <div className="scard-title"><b>{s.label}</b><small className="mono">.{dep!.parent}</small></div>
      <div className="scard-badges"><TrustBadge s={s} />{s.demoted && <span className="bad-chip">Demoted</span>}{s.paused && <span className="bad-chip">Paused</span>}{!s.policyReadable && <span className="bad-chip" title="The router cannot parse this name's policy records: every send is refunded">Policy unreadable</span>}</div>
    </header>
    {s.forkOf && <p className="lineage"><Icon name="fork" size={13} />forked from <b>{s.forkOf}</b> · royalties paid to parent <b className="mono">{usdc(fills.reduce((a, f) => a + f.royalty, 0n), 4)} USDC</b></p>}
    <p className="scard-desc">{s.description || <span className="dim">No description record</span>}</p>
    <dl className="scard-grid">
      <div><dt>Fee cap (on uplift only)</dt><dd className="mono">{s.feeBps ?? '?'} bps</dd></div>
      <div><dt>Max per send</dt><dd className="mono">{s.maxEth !== null ? `${eth(s.maxEth)} ETH` : '?'}</dd></div>
      <div><dt>Daily cap</dt><dd className="mono">{s.dailyCap !== null ? `${eth(s.dailyCap)} ETH` : '?'}</dd></div>
      <div><dt>Slippage cap</dt><dd className="mono">{s.slippageBps ?? '?'} bps</dd></div>
      <div><dt>Win rate vs plain swap</dt><dd className="mono">{HAS_BENCH || s.score ? pct(win) : 'n/a'}</dd></div>
      <div><dt>Avg uplift</dt><dd className={`mono ${uplift && uplift > 0 ? 'up' : uplift && uplift < 0 ? 'down' : ''}`}>{HAS_BENCH || s.score ? bps(uplift) : 'n/a'}</dd></div>
      <div><dt>Fees charged / waived</dt><dd className="mono">{usdc(sc.feesPaid, 4)} USDC / {sc.feesWaived}×</dd></div>
      <div><dt>Executed / rejected</dt><dd className="mono"><span className="up">{s.executions}</span> / <span className="down">{s.rejections}</span></dd></div>
    </dl>
    <div className="scard-acts">
      <button className="btn btn-primary btn-xs" onClick={onSelect}>{selected ? 'Selected' : 'Trade'}</button>
      <button className="btn btn-ghost btn-xs" onClick={onXray}>Pre-flight</button>
      <button className="btn btn-ghost btn-xs" aria-expanded={drawer === 'ens'} onClick={() => toggle('ens')}>ENS records</button>
      <button className="btn btn-ghost btn-xs" aria-expanded={drawer === 'pay'} onClick={() => toggle('pay')}><Icon name="qr" size={13} />Pay link</button>
      <button className="btn btn-ghost btn-xs" aria-expanded={drawer === 'agent'} onClick={() => toggle('agent')}><Icon name="agent" size={13} />Run via Client Agent</button>
      <button className="btn btn-ghost btn-xs" aria-expanded={drawer === 'edit'} onClick={() => toggle('edit')}><Icon name="lock" size={13} />Edit policy</button>
      <button className="btn btn-ghost btn-xs" aria-expanded={drawer === 'fork'} onClick={() => toggle('fork')}><Icon name="fork" size={13} />Fork</button>
    </div>
    {drawer === 'fork' && <ForkPanel s={s} wallet={wallet} onDone={onChanged} />}
    {drawer === 'edit' && <EditPolicy s={s} wallet={wallet} onDone={onChanged} />}
    {drawer === 'ens' && <div className="drawer">
      <p className="label">Live from ENS · resolver {shortHex(s.resolver)} · owner {s.owner ? shortHex(s.owner) : '?'}</p>
      <table className="rec"><tbody>{Object.entries(s.records).map(([k, v]) => <tr key={k}><th className="mono">{k}</th><td className="mono">{v || <span className="dim">(empty)</span>}</td></tr>)}</tbody></table>
      <p className="form-note">addr({s.name}) → <a className="tx" href={addrUrl(s.address)} target="_blank" rel="noreferrer">{shortHex(s.address)}<Icon name="external" size={11} /></a> · the router reads s2t.maxEth, s2t.feeBps, s2t.maxSlippageBps, s2t.dailyCapEth and s2t.paused from this resolver inside receive().</p>
    </div>}
    {drawer === 'pay' && <div className="drawer drawer-pay">
      {qr ? <img src={qr} width={140} height={140} alt={`QR code for ${link}`} className="qr" /> : <span className="qr qr-empty" />}
      <div>
        <p className="label">EIP-681 · any wallet that resolves ENS on Sepolia</p>
        <p className="mono link-line">{link}</p>
        <Copy value={link} label="payment link" />
      </div>
    </div>}
    {drawer === 'agent' && <div className="drawer">
      <p className="label">MCP client agent (send2trade-mcp over stdio)</p>
      <p className="mono link-line">{cmd}</p>
      <Copy value={cmd} label="agent command" />
      <p className="form-note">The agent calls list_strategies, skips names that can't take the amount, simulates the rest with the router's preview(), and pays the best one by name. Add <code>--llm</code> to let Claude Haiku drive the same tools. Runs are recorded in docs/proof and listed under Agent runs.</p>
    </div>}
  </article>;
}

/* ---------------- X-Ray pipeline ---------------- */
type StepStatus = 'idle' | 'run' | 'ok' | 'bad' | 'skip';
type Step = { key: string; title: string; status: StepStatus; detail: ReactNode };
const STEP_TITLES = [['caller', 'Caller'], ['ens', 'ENS read'], ['policy', 'Policy'], ['uniswap', 'Uniswap v4'], ['bench', 'Beat plain swap?'], ['receipt', 'Receipt']] as const;
const idleSteps = (): Step[] => STEP_TITLES.map(([key, title]) => ({ key, title, status: 'idle', detail: '' }));

function stepsFromFill(f: Fill, s: Strategy | undefined, names: Record<string, string | null>): Step[] {
  const policyBad = f.kind === 'rejected' && POLICY_REASONS.includes(String(f.reason));
  const swapBad = f.kind === 'rejected' && f.reason === 'SLIPPAGE_OR_SWAP_FAIL';
  const up = upliftBps(f);
  return [
    { key: 'caller', title: 'Caller', status: 'ok', detail: <>{names[f.sender] ?? shortHex(f.sender)} sent <b>{eth(f.ethIn)} ETH</b></> },
    { key: 'ens', title: 'ENS read', status: 'ok', detail: <>{s?.name ?? shortHex(f.router)} → router {shortHex(f.router)}</> },
    { key: 'policy', title: 'Policy', status: policyBad ? 'bad' : 'ok', detail: policyBad ? <b className="down">{f.reason}</b> : <>passed · fee cap {s?.feeBps ?? '?'} bps · max {s?.maxEth !== null && s ? eth(s.maxEth) : '?'} ETH</> },
    { key: 'uniswap', title: 'Uniswap v4', status: policyBad ? 'skip' : swapBad ? 'bad' : 'ok', detail: policyBad ? 'not reached' : swapBad ? <b className="down">swap below the price floor, reverted</b> : <><b>{usdc(f.amountOut)} USDC</b> · Chainlink ref {usdc(f.oracleOut)} ({vsOracle(qualityBps(f))})</> },
    { key: 'bench', title: 'Beat plain swap?', status: f.kind !== 'executed' ? 'skip' : f.benchmarkOut === null ? 'skip' : f.feeWaived || (up !== null && up <= 0) ? 'bad' : 'ok', detail: f.kind !== 'executed' ? 'not reached' : f.benchmarkOut === null ? 'this router build emits no benchmark' : <>{usdc(f.amountOut)} vs {usdc(f.benchmarkOut)} USDC ({bps(up)}) · fee {f.feeWaived ? <b className="gold">waived</b> : <b className="up">paid</b>}</> },
    { key: 'receipt', title: 'Receipt', status: f.kind === 'executed' ? 'ok' : 'bad', detail: <>{f.kind === 'executed' ? <>{usdc(f.amountOut - f.fee)} USDC to sender{f.fee > 0n ? `, ${usdc(f.fee - f.royalty, 4)} USDC fee to the name owner${f.royalty > 0n ? ` + ${usdc(f.royalty, 4)} USDC royalty to the parent's owner` : ''}` : ', no fee'}</> : <>{eth(f.ethIn)} ETH {f.refundEscrowed ? 'escrowed for claimRefund()' : 'refunded in the same tx'}</>} · <Tx hash={f.txHash} /></> },
  ];
}

function XRay({ steps, mode, caption }: { steps: Step[]; mode: string; caption: string }) {
  return <section className="pnl xray dark" id="xray" aria-label="X-Ray pipeline">
    <header className="pnl-tabs"><span className="pnl-tab on">X-Ray</span><span className="xr-mode">{mode}</span><span className="pnl-note">{caption}</span></header>
    <ol className="xr-steps">{steps.map((s, i) => <li key={s.key} className={`xr-step xr-${s.status}`}>
      <span className="xr-dot" aria-hidden="true">{s.status === 'ok' ? <Icon name="check" size={13} /> : s.status === 'bad' ? <Icon name="x" size={13} /> : s.status === 'run' ? <i className="pulse" /> : i + 1}</span>
      <div><b>{s.title}</b><p>{s.detail || <span className="dim">waiting</span>}</p></div>
    </li>)}</ol>
  </section>;
}

/* ---------------- ticket (right column) ---------------- */
function Ticket({ strategies, sel, setSel, wallet, onPreflight, onSent }: { strategies: Strategy[] | null; sel: string; setSel: (l: string) => void; wallet: Wallet; onPreflight: (s: Strategy, wei: bigint) => void; onSent: (f: Fill | null, err?: string) => void }) {
  const [amt, setAmt] = useState('0.001');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const s = strategies?.find((x) => x.label === sel) ?? null;
  let wei: bigint | null = null; try { wei = amt && Number(amt) > 0 ? parseEther(amt) : null; } catch { wei = null; }
  async function send() {
    if (!s || !wei) return;
    setMsg('');
    if (!wallet.account || !wallet.wallet) { await wallet.connect(); return; }
    try {
      setBusy('Switching to Sepolia…'); await ensureSepolia();
      setBusy(`Resolving ${s.name}…`); const fresh = await inspect(client, dep!, s.label);
      setBusy('Confirm in your wallet…');
      const hash = await wallet.wallet.sendTransaction({ account: wallet.account, chain: wallet.wallet.chain, to: fresh.address, value: wei });
      setBusy('Waiting for the receipt…');
      const r = await receiptOf(client, fresh, hash);
      onSent(r.fill, r.status === 'reverted' ? 'Transaction reverted' : undefined);
      setMsg(r.status === 'executed' ? `Executed: ${usdc(r.fill!.amountOut)} USDC` : r.status === 'rejected' ? `Rejected (${r.fill!.reason}): ETH refunded in the same tx` : 'Reverted');
    } catch (e: any) { setMsg(e?.shortMessage || e?.message || String(e)); }
    finally { setBusy(''); }
  }
  return <aside className="pnl form" aria-label="Send to a name">
    <header className="pnl-tabs"><span className="pnl-tab on">Send to a name</span><span className="pnl-note">plain ETH transfer</span></header>
    <div className="form-body">
      {!strategies ? <State kind={dep ? 'loading' : 'setup'} title={dep ? 'Reading strategies from ENS…' : 'Waiting for deployment'}>{dep ? undefined : 'deployments/sepolia.json is not there yet. Nothing on this page is simulated, so it stays empty until the contracts are live.'}</State> : <>
        <label className="fld"><span>Strategy name</span>
          <div className="fld-in"><select value={sel} onChange={(e) => setSel(e.target.value)} aria-label="Strategy">{strategies.map((x) => <option key={x.label} value={x.label}>{x.name}</option>)}</select></div>
        </label>
        <label className="fld"><span>Amount</span>
          <div className="fld-in"><input inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="ETH amount" /><em>ETH</em></div>
          {s?.maxEth !== null && s && wei && wei > s.maxEth && <small className="warn">Above s2t.maxEth ({eth(s.maxEth)} ETH): the router will refund it in the same transaction.</small>}
        </label>
        <div className="pcts">{['0.0005', '0.001', '0.005', '0.05'].map((v) => <button key={v} onClick={() => setAmt(v)}>{v}</button>)}</div>
        {s && <dl className="summ">
          <div><dt>To</dt><dd className="mono">{s.name}</dd></div>
          <div><dt>Resolves to</dt><dd><a className="tx" href={addrUrl(s.address)} target="_blank" rel="noreferrer">{shortHex(s.address)}<Icon name="external" size={11} /></a></dd></div>
          <div><dt>Fee</dt><dd className="mono">0 unless it beats a plain swap · cap {s.feeBps} bps</dd></div>
          <div><dt>You receive</dt><dd className="mono">USDC, same tx</dd></div>
        </dl>}
        <button className="btn btn-ghost btn-block" disabled={!s || !wei} onClick={() => s && wei && onPreflight(s, wei)}><Icon name="eye" size={15} />Pre-flight with preview()</button>
        <button className="btn btn-primary btn-lg btn-block" disabled={!s || !wei || !!busy} onClick={send}>{busy || (wallet.account ? `Send ${amt || 0} ETH to ${s?.label ?? '…'}` : 'Connect wallet to send')}</button>
        {msg && <p className="form-note" role="status"><b>{msg}</b></p>}
        <p className="form-note">Your wallet sends a plain ETH transfer to the address the ENS name resolves to. The router reads its policy from ENS inside the same transaction; if anything fails, the ETH comes back in that transaction.</p>
      </>}
    </div>
  </aside>;
}

/** Strategies ranked by what the router itself recorded: win rate vs a plain swap, then average uplift, then volume. */
function Leaderboard({ strategies, fills, names }: { strategies: Strategy[]; fills: Fill[]; names: Record<string, string | null> }) {
  const rows = strategies.map((s) => {
    const sc = scorecard(fills.filter((f) => f.router.toLowerCase() === s.address.toLowerCase()));
    return { s, sc, win: s.score?.winRate ?? null, up: s.score?.avgUpliftBps ?? null, ex: s.score?.executions ?? s.executions, wins: s.score?.wins ?? null };
  }).sort((a, b) => ((b.win ?? -1) - (a.win ?? -1)) || ((b.up ?? -1e9) - (a.up ?? -1e9)) || (b.s.volumeEth > a.s.volumeEth ? 1 : b.s.volumeEth < a.s.volumeEth ? -1 : 0));
  return <table className="tbl lb">
    <thead><tr><th>#</th><th>Strategy</th><th>Win rate vs plain swap</th><th>Avg uplift</th><th>Volume</th><th>Fees earned</th><th>Fees waived</th><th>Owner</th></tr></thead>
    <tbody>{rows.map((r, i) => <tr key={r.s.label} className={r.s.demoted ? 'lb-demoted' : ''}>
      <td className="mono">{i + 1}</td>
      <td><b>{r.s.label}</b>{r.s.demoted && <span className="bad-chip lb-chip">Demoted</span>}{r.s.forkOf && <small>fork of {r.s.forkOf}</small>}<small>fee cap {r.s.feeBps} bps · LP {lpLabel(r.s)}</small></td>
      <td className="mono">{pct(r.win)}<small>{r.wins ?? 0} of {r.ex} fills</small></td>
      <td className={`mono ${r.up && r.up > 0 ? 'up' : r.up && r.up < 0 ? 'down' : ''}`}>{bps(r.up)}</td>
      <td className="mono">{Number(formatEther(r.s.volumeEth)).toFixed(4)} ETH</td>
      <td className="mono">{usdc(r.sc.feesPaid, 4)} USDC</td>
      <td className="mono">{r.sc.feesWaived}×</td>
      <td>{r.s.owner ? <a className="tx" href={addrUrl(r.s.owner)} target="_blank" rel="noreferrer">{names[r.s.owner] ?? shortHex(r.s.owner)}<Icon name="external" size={11} /></a> : '?'}{r.s.owner && !names[r.s.owner] && <small>no primary ENS name</small>}</td>
    </tr>)}</tbody>
  </table>;
}

/* ---------------- client agent: timeline of real runs + Run agent ---------------- */
type TL = { amount: string; candidates: { name: string; state: 'skip' | 'ok' | 'chosen'; why: string }[]; chosen: string | null; why: string; exec: any | null; error: string };
function timelineOf(p: AgentProof): TL {
  const tr = p.mcpTrace ?? [];
  const list = tr.find((t) => t.tool === 'list_strategies' && !t.isError)?.result?.strategies ?? [];
  const sims = tr.filter((t) => t.tool === 'simulate');
  const ex = tr.find((t) => t.tool === 'execute');
  const amount = String(ex?.args?.eth ?? sims[0]?.args?.eth ?? p.request.match(/\d*\.?\d+/)?.[0] ?? '?');
  const chosen = p.picked ?? ex?.args?.name ?? null;
  const candidates = list.map((s: any) => {
    const sim = sims.find((t) => t.args?.name === s.name);
    const v = s.vsPlainSwap;
    const score = typeof v === 'object' ? `win ${v.winRate === null ? 'n/a' : `${Math.round(v.winRate * 100)}%`}, uplift ${v.avgUpliftBps === null ? 'n/a' : `${Number(v.avgUpliftBps).toFixed(1)} bps`}` : '';
    if (s.paused) return { name: s.name, state: 'skip', why: 'paused' };
    if (s.maxEth !== null && Number(amount) > Number(s.maxEth)) return { name: s.name, state: 'skip', why: `maxEth ${s.maxEth} ETH < ${amount}` };
    if (!sim) return { name: s.name, state: 'skip', why: 'not simulated' };
    if (sim.isError || sim.result?.verdict !== 'OK') return { name: s.name, state: 'skip', why: sim.isError ? String(sim.result) : `preview() ${sim.result?.verdict}` };
    return { name: s.name, state: s.name === chosen ? 'chosen' : 'ok', why: `${score}${s.demoted ? ' · demoted' : ''} · expect ${sim.result?.expectedUsdc} USDC` };
  });
  const why = p.mode === 'rule' ? (p.notes?.[p.notes.length - 1] ?? '') : (p.notes ?? []).find((n) => /win ?rate/i.test(n))?.split('\n').find((l) => /win ?rate/i.test(l))?.replace(/[*#]/g, '').trim() ?? '';
  return { amount, candidates, chosen, why, exec: ex && !ex.isError ? ex.result : null, error: ex?.isError ? String(ex.result) : '' };
}

function AgentView() {
  const { runs, endpoint, refresh, setRuns } = useAgentRuns();
  const [eth, setEth] = useState('0.006');
  const [llm, setLlm] = useState(false);
  const [live, setLive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState('');
  async function run() {
    setBusy(true); setOut('');
    try {
      const r = await fetch('/api/agent/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ eth, llm, live }) });
      const j = await r.json();
      setOut(j.output ?? j.error ?? '');
      if (j.proof) setRuns((xs) => [j.proof, ...xs.filter((x) => x.file !== j.proof.file)]);
      refresh();
    } catch (e: any) { setOut(e?.message || String(e)); }
    finally { setBusy(false); }
  }
  const shown = runs.slice(0, 6);
  return <div className="agentv">
    <div className="agent-run">
      <label className="fld"><span>Amount</span><div className="fld-in"><input inputMode="decimal" value={eth} onChange={(e) => setEth(e.target.value.replace(/[^0-9.]/g, ''))} aria-label="Agent ETH amount" /><em>ETH</em></div></label>
      <label className="chk"><input type="checkbox" checked={llm} onChange={(e) => setLlm(e.target.checked)} />Claude Haiku drives the tools</label>
      <label className="chk"><input type="checkbox" checked={live} onChange={(e) => setLive(e.target.checked)} />Send for real (Sepolia, capped)</label>
      <button className="btn btn-primary btn-sm" disabled={busy || endpoint !== 'up'} onClick={run}><Icon name="agent" size={14} />{busy ? 'Agent running…' : 'Run agent'}</button>
      {endpoint === 'down' && <p className="form-note">The agent runs locally over MCP. Start <code>pnpm --dir agent serve</code> to run it from this page; below are the recorded runs.</p>}
    </div>
    {out && <pre className="agent-out">{out.trim()}</pre>}
    {!shown.length ? <State kind="empty" title="No client-agent runs recorded yet">Run <code>pnpm --dir agent agent 0.006</code>; each run is saved to docs/proof/agent-*.json.</State>
      : shown.map((p) => { const t = timelineOf(p); return <article key={p.file} className="run">
        <header className="run-head"><b>{/^\d*\.?\d+$/.test(p.request) ? `Swap ${p.request} ETH via the best strategy` : p.request}</b><span className="mono dim">{p.at.slice(0, 16).replace('T', ' ')} UTC · {p.mode === 'llm' ? p.model ?? 'Claude' : 'selection rule'}{p.dry ? ' · dry run' : ''}</span></header>
        <ol className="tl">
          <li className="tl-ok"><b>Request</b><span>{t.amount} ETH → USDC · list_strategies read {t.candidates.length} names from ENS</span></li>
          {t.candidates.map((c) => <li key={c.name} className={`tl-${c.state}`}><b>{c.state === 'skip' ? 'Skipped' : c.state === 'chosen' ? 'Chosen' : 'Considered'} · {c.name.split('.')[0]}</b><span>{c.why}</span></li>)}
          {t.chosen && <li className="tl-chosen"><b>Why {t.chosen.split('.')[0]}</b><span>{t.why || 'highest win rate vs plain swap among the names that fit'}</span></li>}
          <li className={t.exec ? (t.exec.status === 'executed' ? 'tl-ok' : 'tl-skip') : p.dry ? 'tl-idle' : 'tl-skip'}><b>{t.exec ? `Paid by name · ${t.exec.status}` : p.dry ? 'Dry run · nothing sent' : t.error ? 'Send failed' : 'Nothing sent'}</b>
            <span>{t.exec ? <>{t.exec.usdcOut ? `${t.exec.usdcOut} USDC · ` : ''}fee {t.exec.fee ?? 'n/a'} · <Tx hash={t.exec.txHash} /></> : t.error}</span></li>
        </ol>
      </article>; })}
  </div>;
}

/* ---------------- audit log + scorecard + agent runs ---------------- */
function Audit({ fills, error, strategies, names, onPick }: { fills: Fill[] | null; error: string; strategies: Strategy[] | null; names: Record<string, string | null>; onPick: (f: Fill) => void }) {
  const [tab, setTab] = useState<'log' | 'board' | 'score' | 'agent'>('log');
  const label = (r: Address) => strategies?.find((s) => s.address.toLowerCase() === r.toLowerCase())?.label ?? shortHex(r);
  const sorted = [...(fills ?? [])].reverse();
  const row = (f: Fill) => <li key={`${f.txHash}${f.router}`}><button className="arow" onClick={() => onPick(f)}>
    <span className="arow-top"><b>{label(f.router)}</b><span className="mono">{eth(f.ethIn)} ETH</span></span>
    <span className="arow-mid">{f.kind === 'executed' ? <><span className="mono up">{usdc(f.amountOut)} USDC</span><span className="mono dim">{vsOracle(qualityBps(f))}</span>{f.benchmarkOut !== null && <span className="mono">{bps(upliftBps(f))} vs plain</span>}{f.feeWaived ? <span className="ev ev-waived">fee waived</span> : f.fee > 0n ? <span className="mono dim">fee {usdc(f.fee, 4)} USDC</span> : null}</> : <span className="ev ev-rej">{f.reason}</span>}</span>
    <span className="arow-bot"><span className="dim" title={names[f.sender] ? f.sender : `${f.sender} (no primary ENS name set)`}>{names[f.sender] ?? shortHex(f.sender)}</span><Tx hash={f.txHash} /></span>
  </button></li>;
  return <section className="pnl bottom" id="audit" aria-label="Audit log">
    <header className="pnl-tabs btabs" role="tablist">
      {([['log', 'Audit log', fills?.length], ['board', 'Leaderboard', strategies?.length], ['score', 'Scorecard', strategies?.length], ['agent', 'Agent', undefined]] as const).map(([k, t, n]) => <button key={k} role="tab" aria-selected={tab === k} className={`pnl-tab${tab === k ? ' on' : ''}`} onClick={() => setTab(k)}>{t}{n !== undefined && <small>{n}</small>}</button>)}
    </header>
    {tab === 'log' && (!dep ? <div className="tbl-wrap"><State kind="setup" title="Waiting for deployment">The audit log reads Executed and Rejected events from the routers once they are on Sepolia.</State></div>
      : error ? <div className="tbl-wrap"><State kind="error" title="Could not read router events">{error}</State></div>
      : !fills ? <div className="tbl-wrap"><State kind="loading" title="Reading router events…" /></div>
      : <div className="audit-cols">
        <div><p className="audit-h up"><Icon name="check" size={14} />Allowed · {sorted.filter((f) => f.kind === 'executed').length}</p><ul className="alist">{sorted.filter((f) => f.kind === 'executed').map(row)}{!sorted.some((f) => f.kind === 'executed') && <li className="book-empty dim">No executed swaps yet</li>}</ul></div>
        <div><p className="audit-h down"><Icon name="ban" size={14} />Rejected + refunded · {sorted.filter((f) => f.kind === 'rejected').length}</p><ul className="alist">{sorted.filter((f) => f.kind === 'rejected').map(row)}{!sorted.some((f) => f.kind === 'rejected') && <li className="book-empty dim">No rejections yet</li>}</ul></div>
      </div>)}
    {tab === 'board' && <div className="tbl-wrap">{!strategies ? <State kind={dep ? 'loading' : 'setup'} title={dep ? 'Loading…' : 'Waiting for deployment'} /> : <Leaderboard strategies={strategies} fills={fills ?? []} names={names} />}</div>}
    {tab === 'score' && <div className="tbl-wrap">{!strategies ? <State kind={dep ? 'loading' : 'setup'} title={dep ? 'Loading…' : 'Waiting for deployment'} /> : <table className="tbl">
      <thead><tr><th>Strategy</th><th>Executed</th><th>Rejected</th><th>Success</th><th>Volume</th><th>vs Chainlink</th><th>Win vs plain</th><th>Avg uplift</th><th>Fees paid (USDC)</th><th>Waived</th></tr></thead>
      <tbody>{strategies.map((s) => { const sc = scorecard((fills ?? []).filter((f) => f.router.toLowerCase() === s.address.toLowerCase())); return <tr key={s.label}>
        <td><b>{s.label}</b>{s.demoted && <small className="down">demoted</small>}</td><td className="mono up">{sc.allowed}</td><td className="mono down">{sc.rejected}</td><td className="mono">{pct(sc.successRate)}</td><td className="mono">{Number(sc.volumeEth).toFixed(4)} ETH</td><td className="mono">{vsOracle(sc.avgQualityBps)}</td><td className="mono">{pct(s.score?.winRate ?? sc.winRate)}</td><td className="mono">{bps(s.score?.avgUpliftBps ?? sc.avgUpliftBps)}</td><td className="mono">{usdc(sc.feesPaid, 4)}</td><td className="mono">{sc.feesWaived}</td>
      </tr>; })}</tbody></table>}</div>}
    {tab === 'agent' && <AgentView />}
  </section>;
}

/* ---------------- page ---------------- */
export default function App() {
  const wallet = useWallet();
  const st = useStrategies(dep);
  const routers = useMemo(() => (st.data ?? []).map((s) => s.address), [st.data]);
  const [steps, setSteps] = useState<Step[]>(idleSteps);
  const [mode, setMode] = useState('idle');
  const [caption, setCaption] = useState(dep ? 'Waiting for the next receipt' : 'Waiting for deployment');
  const [sel, setSel] = useState('');
  const audit = useAudit(dep, routers, (f) => showFill(f, 'live'));
  const names = useNames([...(audit.data ?? []).map((f) => f.sender), ...(st.data ?? []).flatMap((s) => (s.owner ? [s.owner] : []))]);
  useEffect(() => { if (!sel && st.data?.length) setSel(st.data[0].label); }, [st.data, sel]);
  const strategyOf = (r: Address) => st.data?.find((s) => s.address.toLowerCase() === r.toLowerCase());

  function showFill(f: Fill, how: 'live' | 'replay') {
    setMode(how === 'live' ? 'live event' : 'receipt');
    setCaption(`block ${f.blockNumber}`);
    setSteps(stepsFromFill(f, strategyOf(f.router), names));
    if (how === 'live') document.getElementById('xray')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  useEffect(() => { // show the latest real receipt once history loads
    if (mode === 'idle' && audit.data?.length) showFill(audit.data[audit.data.length - 1], 'replay');
  }, [audit.data?.length]);

  async function preflight(s: Strategy, wei: bigint) {
    setMode('pre-flight'); setCaption(`preview() · ${s.name}`);
    const set = (i: number, patch: Partial<Step>) => setSteps((x) => x.map((st, j) => (j === i ? { ...st, ...patch } : st)));
    setSteps(idleSteps());
    try {
      set(0, { status: 'ok', detail: <>{wallet.account ? shortHex(wallet.account) : 'any wallet'} → <b>{eth(wei)} ETH</b></> });
      set(1, { status: 'run' }); const fresh = await inspect(client, dep!, s.label); await sleep(250);
      set(1, { status: 'ok', detail: <>resolver {shortHex(fresh.resolver)} · addr → {shortHex(fresh.address)} · maxEth {fresh.records['s2t.maxEth'] || '?'} · fee {fresh.records['s2t.feeBps'] || '?'} bps</> });
      set(2, { status: 'run' }); const p = await preview(client, dep!, fresh, wei, wallet.account ?? undefined); await sleep(250);
      const ok = p.reason === 'OK';
      set(2, { status: ok ? 'ok' : 'bad', detail: ok ? <>preview(): OK · policy from ENS passed</> : <b className="down">preview(): {p.reason}</b> });
      set(3, ok ? { status: 'ok', detail: <>floor {usdc(p.minOut)} USDC · ~{usdc(p.expectedOut)} USDC to you at spot</> } : { status: 'skip', detail: 'not reached' });
      await sleep(250);
      set(4, ok ? { status: p.fee > 0n ? 'ok' : 'skip', detail: p.fee > 0n ? <>at today's mid prices: yes · fee {usdc(p.fee, 4)} USDC (half the uplift, capped)</> : <>at today's mid prices: no · fee would be waived</> } : { status: 'skip', detail: 'not reached' });
      set(5, { status: ok ? (p.gasOk === false ? 'bad' : 'ok') : 'bad', detail: ok ? (p.gasOk === false ? <>simulation fails: {p.gasError}</> : 'would swap and send USDC back in the same tx') : `would refund ${eth(wei)} ETH in the same tx` });
    } catch (e: any) { set(1, { status: 'bad', detail: e?.shortMessage || e?.message || String(e) }); }
  }

  return <div className="app" id="top">
    {wallet.error && <p className="banner" role="alert">{wallet.error}<button onClick={() => wallet.setError('')} aria-label="Dismiss"><Icon name="x" size={14} /></button></p>}
    <div className="term-page">
      <AppHeader wallet={wallet} />
      <main className="term" id="main">
        <MarketBar strategies={st.data} fills={audit.data} />
        <div className="term-center">
          <section className="pnl" id="strategies" aria-label="Strategies">
            <header className="pnl-tabs"><span className="pnl-tab on">Strategies{st.data && <small>{st.data.length}</small>}</span><span className="pnl-note">live from ENS text records</span></header>
            {!dep ? <div className="pad"><State kind="setup" title="Waiting for deployment">{deployment.error || 'deployments/sepolia.json does not exist yet. The contracts builder writes it once the routers and ENS names are live on Sepolia; this page reads only real chain state.'}</State></div>
              : st.error && !st.data ? <div className="pad"><State kind="error" title="Could not read strategies from ENS" action={<button className="btn btn-ghost btn-sm" onClick={st.reload}>Retry</button>}>{st.error}</State></div>
              : !st.data ? <div className="pad"><State kind="loading" title={`Resolving ${dep.parent}…`} /></div>
              : <div className="scards">{st.data.map((s) => <StrategyCard key={s.label} s={s} fills={(audit.data ?? []).filter((f) => f.router.toLowerCase() === s.address.toLowerCase())} wallet={wallet} onChanged={st.reload} selected={sel === s.label} onSelect={() => setSel(s.label)} onXray={() => { setSel(s.label); preflight(s, s.maxEth && s.maxEth < 1_000_000_000_000_000n ? s.maxEth : 1_000_000_000_000_000n); }} />)}</div>}
          </section>
          <XRay steps={steps} mode={mode} caption={caption} />
        </div>
        <Ticket strategies={st.data} sel={sel} setSel={setSel} wallet={wallet} onPreflight={preflight} onSent={(f, err) => { if (f) showFill(f, 'live'); else if (err) wallet.setError(err); }} />
        <Audit fills={audit.data} error={audit.error} strategies={st.data} names={names} onPick={(f) => showFill(f, 'replay')} />
      </main>
      <footer className="term-foot"><span><i className="live" />Sepolia</span><span>Every number on this page is read from Sepolia: ENS records, router events, Uniswap v4 pool state.</span>{dep?.names && <a href={addrUrl(dep.names)} target="_blank" rel="noreferrer">Resolver <Icon name="external" size={11} /></a>}</footer>
    </div>
  </div>;
}
