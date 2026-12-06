#!/usr/bin/env node
// Send2Trade demo film: raw takes recorded with Playwright (Chrome, 1920x1080, video on).
// Every number on screen comes from live Sepolia: the web app, the explorer and the real
// agent run. Nothing is mocked or typed into the UI by hand. See docs/FILM.md for the shot list.
//
//   node film/record.mjs check            preflight: web app, deployment, wallet budget, explorer (no txs)
//   node film/record.mjs all              record every shot in order (sends real Sepolia txs)
//   node film/record.mjs s03-green s04-red   record selected shots
//   node film/record.mjs reset            put tight-guard s2t.maxEth back (owner tx), for another take
//
// Env (all optional):
//   S2T_WEB_URL      web app (default http://127.0.0.1:5288, from web/vite.config.ts)
//   S2T_EXPLORER     default https://sepolia.etherscan.io  (fallback S2T_EXPLORER_FALLBACK,
//                    default https://eth-sepolia.blockscout.com, used if a bot check appears;
//                    the script never interacts with a challenge page)
//   S2T_ENS_APP      default https://sepolia.app.ens.domains (shown read-only in s05)
//   FILM_OUT         default /private/tmp/claude-501/s/250436157580/scratchpad/send2trade-film
//   GREEN_ETH 0.005  RED_ETH 0.02  NEW_MAX_ETH 0.03  OLD_MAX_ETH 0.01  AGENT_ETH 0.008
//   AGENT_MODE       llm (Claude Haiku drives the MCP tools) | rule
//   AGENT_DRY=1      agent stops before execute (smoke test only, not a film take)
//   S2T_EDIT_MODE    app (owner edits in the web app's Edit policy drawer) | script (owner key sends
//                    setText from here) | manual (wait for an edit made elsewhere)
//   FILM_HEADLESS=1  run without a visible window (video is recorded either way)
//   FILM_CURSOR=0    hide the drawn cursor dot
//
// Keys: the sender key is AGENT_PRIVATE_KEY or DEPLOYER_KEY from agent/.env or the repo .env.
// The live edit needs the subname owner's key (DEPLOYER_KEY). Values are never printed.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, appendFileSync, renameSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createPublicClient, createWalletClient, formatEther, http, parseAbi, parseEther, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';

const FILM_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = join(FILM_DIR, '..');
const AGENT_DIR = join(REPO, 'agent');

// ------------------------------------------------------------------ config

function envFile(p) {
  if (!existsSync(p)) return {};
  const out = {};
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}
const fileEnv = { ...envFile(join(REPO, '.env')), ...envFile(join(AGENT_DIR, '.env')) };
const get = (k, d) => process.env[k] ?? fileEnv[k] ?? d;

const WEB = (get('S2T_WEB_URL', 'http://127.0.0.1:5288')).replace(/\/$/, '');
const EXPLORER = get('S2T_EXPLORER', 'https://sepolia.etherscan.io').replace(/\/$/, '');
const EXPLORER_FALLBACK = get('S2T_EXPLORER_FALLBACK', 'https://eth-sepolia.blockscout.com').replace(/\/$/, '');
const ENS_APP = get('S2T_ENS_APP', 'https://sepolia.app.ens.domains').replace(/\/$/, '');
const OUT = get('FILM_OUT', '/private/tmp/claude-501/s/250436157580/scratchpad/send2trade-film');
const GREEN_ETH = get('GREEN_ETH', '0.005');
const RED_ETH = get('RED_ETH', '0.02');
const OLD_MAX_ETH = get('OLD_MAX_ETH', '0.01');
const NEW_MAX_ETH = get('NEW_MAX_ETH', '0.03');
const AGENT_ETH = get('AGENT_ETH', '0.008');
const FORK_LABEL = get('FORK_LABEL', 'eth-to-usdc-film');
const AGENT_MODE = get('AGENT_MODE', 'llm');
const AGENT_DRY = get('AGENT_DRY', '0') === '1'; // smoke test: the agent stops before execute
const EDIT_MODE = get('S2T_EDIT_MODE', 'app');
const HEADLESS = get('FILM_HEADLESS', '0') === '1';
const CURSOR = get('FILM_CURSOR', '1') !== '0';
const W = 1920, H = 1080;

const depPath = join(REPO, 'deployments', 'sepolia.json');
class FilmError extends Error {}
function fail(msg) { throw new FilmError(msg); }
if (!existsSync(depPath)) fail('Setup required: deployments/sepolia.json not found (contracts not deployed yet).');
const dep = JSON.parse(readFileSync(depPath, 'utf8'));
const parent = typeof dep.parent === 'string' ? dep.parent : dep.parent?.name ?? 'send2trade.eth';
const namesAddr = dep.contracts?.names?.address ?? dep.names;
const strat = Object.fromEntries((dep.strategies ?? []).map((s) => [s.label, s]));
for (const l of ['eth-to-usdc', 'tight-guard', 'fast-lane']) if (!strat[l]) fail(`deployments/sepolia.json has no strategy "${l}"`);
const ROUTERS = new Set(Object.values(strat).map((s) => s.router.toLowerCase()));
const RPC = get('SEPOLIA_RPC_URL') || dep.rpc || 'https://ethereum-sepolia-rpc.publicnode.com';

const keyOf = (v) => (v ? (v.startsWith('0x') ? v : `0x${v}`) : undefined);
const senderKey = keyOf(get('AGENT_PRIVATE_KEY') ?? get('DEPLOYER_KEY'));
const ownerKey = keyOf(get('DEPLOYER_KEY'));
const client = createPublicClient({ chain: sepolia, transport: http(RPC) });
const sender = senderKey ? privateKeyToAccount(senderKey) : null;
const senderWallet = sender ? createWalletClient({ account: sender, chain: sepolia, transport: http(RPC) }) : null;

const namesAbi = parseAbi([
  'function text(bytes32 node, string key) view returns (string)',
  'function setText(bytes32 node, string key, string value)',
  'function ownerOfNode(bytes32 node) view returns (address)',
]);
const routerAbi = parseAbi([
  'function scorecard() view returns (uint256 executions, uint256 wins, int256 upliftBpsSum, uint256 rejections, bool demoted)',
]);

const POLICY_SELECTORS = ['function setText(bytes32,string,string)', 'function setTexts(bytes32,(string,string)[])', 'function forkStrategy(string,string,string,string,string)'].map((f) => toFunctionSelector(f).toLowerCase());
const MAX_SEND = parseEther(get('FILM_MAX_SEND_ETH', '0.025')); // film wallet refuses anything larger
const sentTxs = [];
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
mkdirSync(OUT, { recursive: true });
const TAKES = join(OUT, 'takes.jsonl');

// ------------------------------------------------------------------ film wallet (EIP-1193, real signer)
// The page sees a minimal injected wallet. Reads go to the Sepolia RPC; eth_sendTransaction is
// signed here with the testnet key and only to Send2Trade routers, capped by FILM_MAX_SEND_ETH.

let rpcId = 0;
async function rpc(method, params) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; e.data = j.error.data; throw e; }
  return j.result;
}

async function walletRequest(method, params) {
  if (!sender) throw Object.assign(new Error('Setup required: no AGENT_PRIVATE_KEY / DEPLOYER_KEY for the film wallet'), { code: 4100 });
  switch (method) {
    case 'eth_requestAccounts':
    case 'eth_accounts': return [sender.address];
    case 'eth_chainId': return '0xaa36a7';
    case 'net_version': return '11155111';
    case 'wallet_switchEthereumChain': return null;
    case 'eth_sendTransaction': {
      const tx = params[0] ?? {};
      if (tx.from && tx.from.toLowerCase() !== sender.address.toLowerCase()) throw Object.assign(new Error('film wallet: wrong from'), { code: 4100 });
      const value = tx.value ? BigInt(tx.value) : 0n;
      const isPolicyEdit = !!tx.to && !!namesAddr && tx.to.toLowerCase() === namesAddr.toLowerCase() && value === 0n
        && typeof tx.data === 'string' && POLICY_SELECTORS.includes(tx.data.slice(0, 10).toLowerCase());
      if (!isPolicyEdit && (!tx.to || !ROUTERS.has(tx.to.toLowerCase()))) throw Object.assign(new Error('film wallet only pays Send2Trade routers or edits their policy records'), { code: 4001 });
      if (value > MAX_SEND) throw Object.assign(new Error(`film wallet cap: ${formatEther(value)} ETH > ${formatEther(MAX_SEND)} ETH`), { code: 4001 });
      const hash = await senderWallet.sendTransaction({ to: tx.to, value, data: tx.data && tx.data !== '0x' ? tx.data : undefined, gas: tx.gas ? BigInt(tx.gas) : undefined });
      sentTxs.push({ hash, to: tx.to, valueEth: formatEther(value) });
      log(`  tx ${hash} → ${tx.to} (${formatEther(value)} ETH)`);
      return hash;
    }
    default: return rpc(method, params ?? []);
  }
}

const initScript = (webOrigin, cursor) => `(() => {
  if (location.origin !== ${JSON.stringify(webOrigin)}) return;
  const ls = {};
  window.ethereum = {
    isS2TFilmWallet: true,
    request: async ({ method, params }) => {
      const r = JSON.parse(await window.__s2tWallet(method, JSON.stringify(params ?? [])));
      if (r.error) { const e = new Error(r.error.message); e.code = r.error.code; throw e; }
      return r.result;
    },
    on: (ev, fn) => { (ls[ev] ||= []).push(fn); },
    removeListener: (ev, fn) => { ls[ev] = (ls[ev] || []).filter((f) => f !== fn); },
  };
})();
${cursor ? `(() => {
  const add = () => {
    if (document.getElementById('__film_cursor')) return;
    const d = document.createElement('div');
    d.id = '__film_cursor';
    d.style.cssText = 'position:fixed;z-index:2147483647;left:-40px;top:-40px;width:18px;height:18px;margin:-9px 0 0 -9px;border-radius:50%;background:rgba(255,255,255,.85);box-shadow:0 0 0 2px rgba(0,0,0,.45),0 2px 10px rgba(0,0,0,.5);pointer-events:none;transition:transform .12s';
    document.documentElement.appendChild(d);
    addEventListener('mousemove', (e) => { d.style.left = e.clientX + 'px'; d.style.top = e.clientY + 'px'; }, true);
    addEventListener('mousedown', () => { d.style.transform = 'scale(.7)'; }, true);
    addEventListener('mouseup', () => { d.style.transform = ''; }, true);
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', add); else add();
})();` : ''}`;

// ------------------------------------------------------------------ browser helpers

let browser;
async function openBrowser() {
  browser ??= await chromium.launch({ channel: 'chrome', headless: HEADLESS, args: [`--window-size=${W},${H + 120}`] });
  return browser;
}

async function newTake(shot) {
  const b = await openBrowser();
  const tmp = join(OUT, '.tmp', shot);
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  const ctx = await b.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, recordVideo: { dir: tmp, size: { width: W, height: H } }, colorScheme: 'dark' });
  await ctx.exposeBinding('__s2tWallet', async (_src, method, paramsJson) => {
    try { return JSON.stringify({ result: await walletRequest(method, JSON.parse(paramsJson)) }); } catch (e) { return JSON.stringify({ error: { code: e.code ?? -32603, message: e.shortMessage ?? e.message } }); }
  });
  await ctx.addInitScript({ content: initScript(new URL(WEB).origin, CURSOR) });
  const opened = [];
  ctx.on('page', (p) => opened.push(p));
  const t0 = Date.now();
  const before = sentTxs.length;
  return {
    ctx, tmp, shot,
    async done(extra = {}) {
      const pages = opened;
      await ctx.close();
      const files = [];
      let i = 0;
      for (const p of pages) {
        const v = p.video();
        if (!v) continue;
        const src = await v.path();
        const dst = join(OUT, `${shot}${pages.length > 1 ? `-tab${++i}` : ''}-${stamp()}.webm`);
        if (existsSync(src)) { renameSync(src, dst); files.push(dst); }
      }
      const rec = { shot, files, seconds: Math.round((Date.now() - t0) / 1000), txs: sentTxs.slice(before), at: new Date().toISOString(), ...extra };
      appendFileSync(TAKES, JSON.stringify(rec) + '\n');
      log(`\x1b[32m✓ ${shot}\x1b[0m ${files.map((f) => f.replace(OUT + '/', '')).join(', ')} (${rec.seconds}s)`);
      return rec;
    },
  };
}

async function glide(page, locator, { click = true, pause = 350 } = {}) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`not visible: ${locator}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 28 });
  await sleep(pause);
  if (click) await locator.click();
}

async function openApp(ctx) {
  const page = await ctx.newPage();
  const res = await page.goto(WEB, { waitUntil: 'domcontentloaded' }).catch((e) => fail(`web app not reachable at ${WEB}: ${e.message}. Start it: pnpm --dir web dev`));
  if (!res?.ok()) fail(`web app at ${WEB} answered ${res?.status()}`);
  await page.locator('article.scard').first().waitFor({ timeout: 60_000 }).catch(() => fail('no strategy cards rendered within 60 s (deployment or RPC problem; check the app)'));
  await page.mouse.move(W / 2, H / 2);
  await sleep(1500);
  return page;
}

const card = (page, label) => page.locator('article.scard').filter({ has: page.locator('.scard-title b', { hasText: new RegExp(`^${label}$`) }) });

async function connect(page) {
  const btn = page.getByRole('button', { name: /Connect wallet/ }).first();
  if (await btn.isVisible().catch(() => false)) { await glide(page, btn); await sleep(1200); }
}

/** Fill the ticket and send through the injected wallet; returns the status line text. */
async function sendFromTicket(page, label, eth, { preflight = true } = {}) {
  await connect(page);
  const select = page.locator('aside.form').getByLabel('Strategy');
  await glide(page, select, { click: false });
  await select.selectOption(label);
  await sleep(600);
  const amt = page.locator('aside.form').getByLabel('ETH amount');
  await glide(page, amt);
  await amt.fill('');
  await amt.pressSequentially(eth, { delay: 110 });
  await sleep(900);
  if (preflight) {
    await glide(page, page.locator('aside.form').getByRole('button', { name: /Pre-flight/ }));
    await sleep(4500);
  }
  await glide(page, page.locator('aside.form').getByRole('button', { name: new RegExp(`^Send .*ETH to`) }));
  await sleep(600); // send() clears the old status line synchronously
  await page.waitForFunction(() => {
    const st = document.querySelector('aside.form [role=status]');
    const btn = [...document.querySelectorAll('aside.form button')].find((b) => b.className.includes('btn-lg'));
    return !!st && st.textContent.trim().length > 0 && !!btn && /^Send /.test(btn.textContent.trim());
  }, null, { timeout: 180_000 }).catch(() => fail(`no receipt shown for ${label} within 180 s`));
  const text = (await page.locator('aside.form [role=status]').innerText()).trim();
  log(`  ui: ${text}`);
  await page.locator('#xray').scrollIntoViewIfNeeded();
  return text;
}

async function explorerPage(ctx, path) {
  const page = await ctx.newPage();
  for (const base of [EXPLORER, EXPLORER_FALLBACK]) {
    await page.goto(`${base}${path}`, { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    await sleep(2500);
    const title = (await page.title().catch(() => '')) || '';
    const body = (await page.locator('body').innerText().catch(() => '')).slice(0, 4000);
    if (/just a moment|attention required/i.test(title) || /verify you are human|checking your browser|enable javascript and cookies/i.test(body)) {
      log(`  explorer ${base} shows a bot check: not touching it, trying the fallback`);
      continue;
    }
    return { page, base };
  }
  log('  \x1b[33mboth explorers show a bot check; record the explorer beat by hand in your own browser\x1b[0m');
  await page.close();
  return null;
}

const lastTx = (n = 1) => sentTxs.slice(-n).map((t) => t.hash);

// ------------------------------------------------------------------ chain helpers

const nodeOf = (label) => strat[label].node;
async function maxEthOf(label) { return client.readContract({ address: namesAddr, abi: namesAbi, functionName: 'text', args: [nodeOf(label), 's2t.maxEth'] }); }

async function setMaxEth(label, value) {
  if (!ownerKey) fail('Setup required: DEPLOYER_KEY (the subname owner) is needed for the live edit');
  const owner = privateKeyToAccount(ownerKey);
  const onChainOwner = await client.readContract({ address: namesAddr, abi: namesAbi, functionName: 'ownerOfNode', args: [nodeOf(label)] });
  if (onChainOwner.toLowerCase() !== owner.address.toLowerCase()) fail(`${label} is owned by ${onChainOwner}, not the DEPLOYER_KEY account`);
  const w = createWalletClient({ account: owner, chain: sepolia, transport: http(RPC) });
  const hash = await w.writeContract({ address: namesAddr, abi: namesAbi, functionName: 'setText', args: [nodeOf(label), 's2t.maxEth', value] });
  log(`  setText(${label}, s2t.maxEth, ${value}) ${hash}`);
  const r = await client.waitForTransactionReceipt({ hash });
  if (r.status !== 'success') fail(`setText reverted: ${hash}`);
  sentTxs.push({ hash, to: namesAddr, valueEth: '0', what: `setText s2t.maxEth=${value}` });
  return hash;
}

// ------------------------------------------------------------------ terminal page for the agent run

const TERM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>send2trade client agent</title>
<link href="https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&display=swap" rel="stylesheet">
<style>html,body{margin:0;height:100%;background:#0d0b12;color:#e8e4f0;font:20px/1.55 'Space Mono',ui-monospace,monospace}
.bar{height:52px;display:flex;align-items:center;gap:10px;padding:0 22px;background:#17141f;border-bottom:1px solid #26222f;color:#9a93a8;font-size:16px}
.bar i{width:13px;height:13px;border-radius:50%;background:#3a3445;display:inline-block}
#t{padding:22px 30px;white-space:pre-wrap;word-break:break-word;height:calc(100% - 96px);overflow:auto;box-sizing:border-box}
.dim{color:#8b8499}.b{font-weight:700;color:#fff}.g{color:#5ee08f}.r{color:#ff6b7a}.y{color:#f5c96b}
.cmd{color:#c9b8ff}</style></head><body><div class="bar"><i></i><i></i><i></i><span style="margin-left:12px" id="title"></span></div><div id="t"></div></body></html>`;

function ansiToHtml(s) {
  const esc = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const map = { 2: 'dim', 1: 'b', 32: 'g', 31: 'r', 33: 'y' };
  let open = 0;
  const out = esc.replace(/\x1b\[(\d+)m/g, (_, n) => {
    if (n === '0') { const c = '</span>'.repeat(open); open = 0; return c; }
    open++; return `<span class="${map[n] ?? ''}">`;
  });
  return out + '</span>'.repeat(open);
}

async function runAgentOnScreen(page, args, env) {
  await page.setContent(TERM_HTML, { waitUntil: 'load' });
  const shown = `$ pnpm --dir agent agent ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`;
  await page.evaluate(([title, cmd]) => { document.getElementById('title').textContent = title; document.getElementById('t').innerHTML = `<span class="cmd">${cmd.replace(/</g, '&lt;')}</span>\n`; }, ['send2trade client agent · real MCP run on Sepolia', shown]);
  await sleep(1500);
  const child = spawn(process.execPath, ['--import', 'tsx', join(AGENT_DIR, 'src', 'cli.ts'), ...args], { cwd: AGENT_DIR, env: { ...process.env, ...env, FORCE_COLOR: '1' } });
  let buf = '';
  const push = async (chunk) => {
    buf += chunk.toString();
    const lines = buf.split('\n'); buf = lines.pop();
    for (const l of lines) {
      process.stdout.write(`  agent| ${l}\n`);
      await page.evaluate((h) => { const t = document.getElementById('t'); t.insertAdjacentHTML('beforeend', h + '\n'); t.scrollTop = t.scrollHeight; }, ansiToHtml(l)).catch(() => {});
    }
  };
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  const code = await new Promise((r) => child.on('close', r));
  if (buf) await push('\n');
  return code;
}

// ------------------------------------------------------------------ shots

const SHOTS = {
  // 0:00 product on screen immediately; narration states the problem over the live app.
  async 's01-open'() {
    const t = await newTake('s01-open');
    const page = await openApp(t.ctx);
    await sleep(3000);
    for (const l of ['eth-to-usdc', 'tight-guard', 'fast-lane']) { await glide(page, card(page, l).locator('.scard-title'), { click: false }); await sleep(1800); }
    await sleep(2500);
    return t.done();
  },

  // ENS records are the rules: open the live record drawer.
  async 's02-records'() {
    const t = await newTake('s02-records');
    const page = await openApp(t.ctx);
    const c = card(page, 'eth-to-usdc');
    await glide(page, c.getByRole('button', { name: 'ENS records' }));
    await sleep(1500);
    const row = c.locator('table.rec tr', { hasText: 's2t.maxEth' }).locator('th');
    if (await row.count()) await glide(page, row.first(), { click: false });
    await sleep(6000);
    return t.done();
  },

  // Green: eth-to-usdc, pre-flight, send; X-Ray lights up incl. "Beat plain swap?".
  async 's03-green'() {
    const t = await newTake('s03-green');
    const page = await openApp(t.ctx);
    const text = await sendFromTicket(page, 'eth-to-usdc', GREEN_ETH);
    await sleep(2000);
    await glide(page, page.locator('.xr-step', { hasText: 'Beat plain swap?' }), { click: false });
    await sleep(7000);
    return t.done({ ui: text });
  },

  // Red: oversized send to tight-guard -> OVER_MAX_ETH -> refunded in the same tx, shown on the explorer.
  async 's04-red'() {
    const t = await newTake('s04-red');
    const page = await openApp(t.ctx);
    const text = await sendFromTicket(page, 'tight-guard', RED_ETH);
    if (!/Rejected/.test(text)) log(`  \x1b[33mwarning: expected a rejection, UI says "${text}"\x1b[0m`);
    await sleep(2500);
    await glide(page, page.locator('.xr-step', { hasText: 'Policy' }), { click: false });
    await sleep(5000);
    const [hash] = lastTx();
    const ex = await explorerPage(t.ctx, `/tx/${hash}`);
    if (ex) { await sleep(6000); await ex.page.mouse.wheel(0, 500); await sleep(3500); }
    if (ex?.base === EXPLORER) { // Etherscan: event log shows Rejected(sender, ethIn, reason=2)
      await ex.page.goto(`${EXPLORER}/tx/${hash}#eventlog`, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(6000);
    }
    return t.done({ ui: text, tx: hash, explorer: ex?.base ?? null });
  },

  // Live edit: s2t.maxEth on tight-guard goes up in ENS; the same oversized send now passes.
  async 's05-live-edit'() {
    const before = await maxEthOf('tight-guard');
    log(`  tight-guard s2t.maxEth on-chain: ${before}`);
    const t = await newTake('s05-live-edit');
    const page = await openApp(t.ctx);
    await connect(page);
    const c = card(page, 'tight-guard');
    await glide(page, c.getByRole('button', { name: 'ENS records' }));
    await glide(page, c.locator('table.rec tr', { hasText: 's2t.maxEth' }).locator('th').first(), { click: false });
    await sleep(4000);
    let editHash = null;
    if (EDIT_MODE === 'app') {
      const owner = await client.readContract({ address: namesAddr, abi: namesAbi, functionName: 'ownerOfNode', args: [nodeOf('tight-guard')] });
      if (!sender || owner.toLowerCase() !== sender.address.toLowerCase()) fail(`S2T_EDIT_MODE=app needs the film wallet to be the name owner ${owner}; use S2T_EDIT_MODE=script`);
      await glide(page, c.getByRole('button', { name: /Edit policy/ }));
      await sleep(1200);
      const input = c.getByLabel('s2t.maxEth');
      await glide(page, input);
      await input.fill('');
      await input.pressSequentially(NEW_MAX_ETH, { delay: 140 });
      await sleep(900);
      const n = sentTxs.length;
      await glide(page, c.getByRole('button', { name: /^Write \d+ record/ }));
      await Promise.race([c.getByText(/read back from ENS/).waitFor({ timeout: 180_000 }), c.locator('[role=alert]').waitFor({ timeout: 180_000 })]).catch(() => {});
      if (!(await c.getByText(/read back from ENS/).count())) { await page.screenshot({ path: join(OUT, 's05-fail.png') }); fail(`no read-back after Write; alert: ${await c.locator('[role=alert]').innerText().catch(() => 'none')}`); }
      editHash = sentTxs[n]?.hash ?? null;
      if (editHash) sentTxs[n].what = `setTexts s2t.maxEth=${NEW_MAX_ETH} (web app)`;
      await glide(page, c.locator('.readback'), { click: false });
      await sleep(5000);
      if (editHash) {
        const ex = await explorerPage(t.ctx, `/tx/${editHash}`);
        if (ex) { await sleep(6000); await ex.page.close(); }
        await page.bringToFront();
      }
    } else if (EDIT_MODE === 'manual') {
      log(`  waiting up to 5 min for s2t.maxEth to change on-chain (edit it in the ENS app or with cast)…`);
      for (let i = 0; i < 100 && (await maxEthOf('tight-guard')) === before; i++) await sleep(3000);
      if ((await maxEthOf('tight-guard')) === before) fail('s2t.maxEth did not change');
    } else {
      editHash = await setMaxEth('tight-guard', NEW_MAX_ETH);
      const ex = await explorerPage(t.ctx, `/tx/${editHash}`);
      if (ex) { await sleep(7000); await ex.page.close(); }
      await page.bringToFront();
    }
    if (ENS_APP) { // read-only view of the same record in the ENS app, if it renders our ENSv2 wildcard name
      const ens = await t.ctx.newPage();
      await ens.goto(`${ENS_APP}/tight-guard.${parent}?tab=records`, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
      await sleep(8000);
      await ens.close();
      await page.bringToFront();
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator('article.scard').first().waitFor({ timeout: 60_000 });
    await sleep(1500);
    const c2 = card(page, 'tight-guard');
    await glide(page, c2.getByRole('button', { name: 'ENS records' }));
    await glide(page, c2.locator('table.rec tr', { hasText: 's2t.maxEth' }).locator('th').first(), { click: false });
    await sleep(4000);
    const text = await sendFromTicket(page, 'tight-guard', RED_ETH, { preflight: true });
    await sleep(7000);
    return t.done({ ui: text, editTx: editHash, maxEthBefore: before, maxEthAfter: await maxEthOf('tight-guard') });
  },

  // AI agent over MCP, started from the app's Run agent button (Claude Haiku drives the tools, live send).
  async 's06-agent'() {
    const t = await newTake('s06-agent');
    const page = await openApp(t.ctx);
    await glide(page, page.getByRole('tab', { name: /^Agent/ }));
    await sleep(1500);
    const amt = page.getByLabel('Agent ETH amount');
    await glide(page, amt);
    await amt.fill('');
    await amt.pressSequentially(AGENT_ETH, { delay: 120 });
    await sleep(600);
    const llm = page.getByLabel('Claude Haiku drives the tools');
    await glide(page, llm, { click: false }); await llm.check(); await sleep(500);
    const live = page.getByLabel(/Send for real/);
    await glide(page, live, { click: false }); await live.check(); await sleep(700);
    await glide(page, page.getByRole('button', { name: 'Run agent' }));
    const t0 = Date.now();
    await page.getByRole('button', { name: 'Run agent' }).waitFor({ timeout: 300_000 }).catch(() => fail('agent run did not finish within 300 s'));
    log(`  agent run took ${Math.round((Date.now() - t0) / 1000)}s`);
    const out = (await page.locator('pre.agent-out').innerText().catch(() => '')).trim();
    log('  agent output:\n' + out.split('\n').map((l) => '    ' + l).join('\n'));
    await sleep(1500);
    await glide(page, page.locator('pre.agent-out'), { click: false });
    await sleep(5000);
    const run = page.locator('article.run').first();
    await run.scrollIntoViewIfNeeded();
    await glide(page, run, { click: false });
    await sleep(8000);
    const hash = out.match(/0x[0-9a-f]{64}/i)?.[0] ?? null;
    return t.done({ agentOutput: out, tx: hash, mode: 'llm-app' });
  },

  // Explorer close-up of an already indexed tx (EXPLORER_TX), opened on the event log.
  async 's04x-explorer'() {
    const hash = get('EXPLORER_TX');
    if (!hash) fail('EXPLORER_TX not set');
    const t = await newTake('s04x-explorer');
    const ex = await explorerPage(t.ctx, `/tx/${hash}`);
    if (ex) { await sleep(5000); await ex.page.mouse.wheel(0, 400); await sleep(3000);
      if (ex.base === EXPLORER) { await ex.page.goto(`${EXPLORER}/tx/${hash}#eventlog`, { waitUntil: 'domcontentloaded' }).catch(() => {}); await sleep(7000); await ex.page.mouse.wheel(0, 300); await sleep(4000); } }
    return t.done({ tx: hash, explorer: ex?.base ?? null });
  },

  // Fork: anyone can fork a strategy into their own subname; 20% of the fork's fees go to the parent's owner.
  async 's06b-fork'() {
    const t = await newTake('s06b-fork');
    const page = await openApp(t.ctx);
    await connect(page);
    const c = card(page, 'eth-to-usdc');
    await glide(page, c.getByRole('button', { name: /^Fork$/ }));
    await sleep(1200);
    const lab = c.getByLabel('New strategy label');
    await glide(page, lab);
    await lab.fill('');
    await lab.pressSequentially(FORK_LABEL, { delay: 110 });
    await sleep(800);
    const n = sentTxs.length;
    await glide(page, c.getByRole('button', { name: /^Fork as / }));
    await c.getByText(/Forked · read back from ENS/).waitFor({ timeout: 180_000 }).catch(() => fail('no fork read-back within 180 s'));
    const hash = sentTxs[n]?.hash ?? null;
    if (hash) sentTxs[n].what = `forkStrategy eth-to-usdc -> ${FORK_LABEL}`;
    await glide(page, c.locator('.readback'), { click: false });
    await sleep(6000);
    const lin = page.locator('p.lineage');
    log(`  lineage lines: ${(await lin.allInnerTexts()).join(' | ')}`);
    if (await lin.count()) { await glide(page, lin.first(), { click: false }); await sleep(5000); }
    await glide(page, page.getByRole('tab', { name: /^Leaderboard/ }));
    await sleep(7000);
    return t.done({ tx: hash, forkLabel: FORK_LABEL, lineage: await lin.allInnerTexts().catch(() => []) });
  },

  // Scorecard: win rate vs plain swap, fees waived, demotion.
  async 's07-scorecard'() {
    const sc = {};
    for (const l of Object.keys(strat)) {
      const r = await client.readContract({ address: strat[l].router, abi: routerAbi, functionName: 'scorecard' }).catch((e) => ({ error: e.shortMessage ?? e.message }));
      sc[l] = Array.isArray(r) ? { executions: String(r[0]), wins: String(r[1]), upliftBpsSum: String(r[2]), rejections: String(r[3]), demoted: r[4] } : r;
    }
    log('  on-chain scorecards:', JSON.stringify(sc));
    const t = await newTake('s07-scorecard');
    const page = await openApp(t.ctx);
    await glide(page, page.getByRole('tab', { name: /Scorecard/ }));
    await sleep(6000);
    for (const l of ['eth-to-usdc', 'fast-lane']) { await glide(page, card(page, l).locator('dl.scard-grid'), { click: false }); await sleep(4000); }
    return t.done({ scorecards: sc });
  },

  // Close on the live product.
  async 's08-close'() {
    const t = await newTake('s08-close');
    const page = await openApp(t.ctx);
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
    await sleep(9000);
    return t.done();
  },
};

// ------------------------------------------------------------------ commands

async function check() {
  log(`web       ${WEB}`);
  const r = await fetch(WEB).then((x) => x.status).catch((e) => `unreachable (${e.message})`);
  log(`          → ${r}${r === 200 ? '' : '   start it: pnpm --dir web dev'}`);
  log(`parent    ${parent}   names ${namesAddr}`);
  for (const l of Object.keys(strat)) log(`strategy  ${l.padEnd(12)} router ${strat[l].router}  s2t.maxEth=${await maxEthOf(l).catch((e) => `ERR ${e.shortMessage ?? e.message}`)}`);
  if (!sender) { log('wallet    Setup required: AGENT_PRIVATE_KEY or DEPLOYER_KEY'); return; }
  const bal = await client.getBalance({ address: sender.address });
  const need = parseEther(GREEN_ETH) + parseEther(RED_ETH) + parseEther(AGENT_ETH) + parseEther('0.004');
  log(`wallet    ${sender.address}  ${formatEther(bal)} ETH  (all shots need ~${formatEther(need)} ETH: green ${GREEN_ETH} + resend ${RED_ETH} + agent ${AGENT_ETH} + gas; the red send is refunded)`);
  if (bal < need) log('\x1b[31m          not enough Sepolia ETH for every shot; lower the amounts or fund the wallet\x1b[0m');
  log(`owner key ${ownerKey ? 'present (DEPLOYER_KEY)' : 'missing: live edit needs S2T_EDIT_MODE=manual'}`);
  log(`amounts   green ${GREEN_ETH} · red ${RED_ETH} (tight-guard cap ${OLD_MAX_ETH} → ${NEW_MAX_ETH}) · agent ${AGENT_ETH} (${AGENT_MODE})`);
  if (parseEther(RED_ETH) <= parseEther(OLD_MAX_ETH) || parseEther(RED_ETH) > parseEther(NEW_MAX_ETH)) log('\x1b[33m          RED_ETH must be > OLD_MAX_ETH and ≤ NEW_MAX_ETH for the red → edit → pass story\x1b[0m');
  log(`out       ${OUT}`);
}

const args = process.argv.slice(2);
const cmd = args[0] ?? 'check';
try {
  await main();
} catch (e) {
  console.error(`\x1b[31m✗ ${e instanceof FilmError ? e.message : e.stack ?? e}\x1b[0m`);
  process.exitCode = 1;
} finally {
  await browser?.close().catch(() => {});
  rmSync(join(OUT, '.tmp'), { recursive: true, force: true });
}

async function main() {
  if (cmd === 'check') await check();
  else if (cmd === 'reset') await setMaxEth('tight-guard', OLD_MAX_ETH);
  else {
    const list = cmd === 'all' ? Object.keys(SHOTS) : args;
    for (const s of list) if (!SHOTS[s]) fail(`unknown shot "${s}". Shots: ${Object.keys(SHOTS).join(', ')}`);
    const up = await fetch(WEB).then((x) => x.status).catch(() => 0);
    if (up !== 200) fail(`web app not reachable at ${WEB} (status ${up}). Start it first: pnpm --dir web dev`);
    if (list.includes('s05-live-edit') && EDIT_MODE !== 'manual' && (await maxEthOf('tight-guard')) !== OLD_MAX_ETH) fail(`tight-guard s2t.maxEth is not ${OLD_MAX_ETH}; run "node film/record.mjs reset" first`);
    for (const s of list) { log(`\n▶ ${s}`); await SHOTS[s](); }
    log(`\nTakes in ${OUT} (index: takes.jsonl). Tight-guard is left at its edited cap; "reset" puts it back.`);
  }
}
