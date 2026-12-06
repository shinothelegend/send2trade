#!/usr/bin/env node
// Send2Trade demo film: raw takes recorded with Playwright (Chrome, 1920x1080, video on).
// Every number on screen comes from live Sepolia: the web app, the explorer and the real
// agent run. Nothing is mocked or typed into the UI by hand. See docs/FILM.md for the shot list.
//
//   node film/record.mjs check            preflight: web app, deployment, wallet budget, explorer (no txs)
//   node film/record.mjs dry              read-only selector check against web/TESTIDS.md (headless, no txs)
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
//   (live edit: the owner edits s2t.maxEth in the web app side sheet; "reset" restores it with the owner key)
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
  await page.locator('[data-testid^="strategy-row-"]').first().waitFor({ timeout: 60_000 }).catch(() => fail('no strategy rows rendered within 60 s (deployment or RPC problem; check the app)'));
  await page.mouse.move(W / 2, H / 2);
  await sleep(1500);
  return page;
}

// Stable hooks from web/TESTIDS.md
const tid = (page, id) => page.getByTestId(id);
const row = (page, label) => tid(page, `strategy-row-${label}`);

async function connect(page) {
  const btn = tid(page, 'connect-wallet');
  if (await btn.isVisible().catch(() => false)) { await glide(page, btn); await sleep(1200); }
}

async function typeInto(page, loc, text, delay = 110) {
  await glide(page, loc);
  await loc.fill('');
  await loc.pressSequentially(text, { delay });
  await sleep(700);
}

/** Pick the name, type the amount, press Send through the injected wallet; waits for this send's result card. */
async function sendByName(page, label, eth) {
  await connect(page);
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
  await sleep(800);
  await typeInto(page, tid(page, 'amount-input'), eth);
  await glide(page, tid(page, 'name-picker'));
  await sleep(700);
  await glide(page, tid(page, `name-option-${label}`));
  await sleep(700);
  const before = await tid(page, 'result-card').innerText().catch(() => '');
  await glide(page, tid(page, 'send-button'));
  await page.waitForFunction((prev) => {
    const card = document.querySelector('[data-testid="result-card"]');
    const btn = document.querySelector('[data-testid="send-button"]');
    const err = document.querySelector('.hero [role=alert]');
    if (err) return true;
    return !!card && /Your send/.test(card.textContent) && card.textContent !== prev && !!btn && /^Send$/.test(btn.textContent.trim());
  }, before, { timeout: 180_000 }).catch(() => fail(`no result for ${label} within 180 s`));
  const err = await page.locator('.hero [role=alert]').innerText().catch(() => '');
  if (err) fail(`send failed in the app: ${err}`);
  const text = (await tid(page, 'result-card').innerText()).replace(/\s+/g, ' ').trim();
  log(`  ui: ${text}`);
  return text;
}

async function openSheet(page, label) {
  await row(page, label).scrollIntoViewIfNeeded();
  await glide(page, tid(page, `row-menu-${label}`));
  await tid(page, 'sheet').waitFor({ timeout: 10_000 });
  await sleep(1200);
}
async function closeSheet(page) { await page.keyboard.press('Escape'); await sleep(800); }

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
  // Hero open: the product on screen immediately.
  async 's01-open'() {
    const t = await newTake('s01-open');
    const page = await openApp(t.ctx);
    await sleep(2500);
    await glide(page, page.locator('h1'), { click: false }); await sleep(2500);
    await glide(page, tid(page, 'result-card'), { click: false }); await sleep(2500);
    await glide(page, tid(page, 'progress-step-beat'), { click: false }); await sleep(2000);
    return t.done();
  },

  // Green send by name; the progress line fills and the result card shows the USDC and the plain-swap verdict.
  async 's02-green'() {
    const t = await newTake('s02-green');
    const page = await openApp(t.ctx);
    const text = await sendByName(page, 'eth-to-usdc', GREEN_ETH);
    await glide(page, tid(page, 'progress-step-done'), { click: false }); await sleep(2000);
    await glide(page, tid(page, 'result-verdict'), { click: false }); await sleep(4000);
    await glide(page, tid(page, 'share-button')); await sleep(3500);
    await page.keyboard.press('Escape').catch(() => {}); await page.mouse.click(40, H - 40); await sleep(800);
    return t.done({ ui: text, tx: lastTx()[0] });
  },

  // Red: oversized send to tight-guard -> refused at Policy, ETH refunded in the same tx.
  async 's03-red'() {
    const t = await newTake('s03-red');
    const page = await openApp(t.ctx);
    const text = await sendByName(page, 'tight-guard', RED_ETH);
    if (!/Refused/.test(text)) log(`  \x1b[33mwarning: expected a refusal, UI says "${text}"\x1b[0m`);
    await glide(page, tid(page, 'progress-step-policy'), { click: false }); await sleep(2500);
    await glide(page, tid(page, 'result-verdict'), { click: false }); await sleep(3500);
    const [hash] = lastTx();
    const ex = await explorerPage(t.ctx, `/tx/${hash}`);
    if (ex) { await sleep(6000); await ex.page.mouse.wheel(0, 500); await sleep(3000); await ex.page.close(); }
    return t.done({ ui: text, tx: hash, explorer: ex?.base ?? null });
  },

  // Owner edits s2t.maxEth in the side sheet; the same oversized send now passes.
  async 's04-live-edit'() {
    const before = await maxEthOf('tight-guard');
    log(`  tight-guard s2t.maxEth on-chain: ${before}`);
    const owner = await client.readContract({ address: namesAddr, abi: namesAbi, functionName: 'ownerOfNode', args: [nodeOf('tight-guard')] });
    if (!sender || owner.toLowerCase() !== sender.address.toLowerCase()) fail(`the film wallet must be the name owner ${owner} for the in-app edit`);
    const t = await newTake('s04-live-edit');
    const page = await openApp(t.ctx);
    await connect(page);
    await openSheet(page, 'tight-guard');
    await typeInto(page, tid(page, 'edit-maxEth'), NEW_MAX_ETH, 140);
    const n = sentTxs.length;
    await glide(page, tid(page, 'edit-save'));
    await Promise.race([tid(page, 'edit-readback').waitFor({ timeout: 180_000 }), page.locator('.sheet [role=alert]').waitFor({ timeout: 180_000 })]).catch(() => {});
    if (!(await tid(page, 'edit-readback').count())) fail(`no read-back after Save; alert: ${await page.locator('.sheet [role=alert]').innerText().catch(() => 'none')}`);
    const editHash = sentTxs[n]?.hash ?? null;
    if (editHash) sentTxs[n].what = `setTexts s2t.maxEth=${NEW_MAX_ETH} (web app)`;
    await glide(page, tid(page, 'edit-readback'), { click: false }); await sleep(4000);
    await closeSheet(page);
    const text = await sendByName(page, 'tight-guard', RED_ETH);
    await sleep(5000);
    return t.done({ ui: text, editTx: editHash, maxEthBefore: before, maxEthAfter: await maxEthOf('tight-guard') });
  },

  // The AI agent swaps by name from the page (Claude Haiku over MCP, live send, capped).
  async 's05-agent-swap'() {
    const t = await newTake('s05-agent-swap');
    const page = await openApp(t.ctx);
    await page.locator('#agent').scrollIntoViewIfNeeded(); await sleep(1200);
    await glide(page, tid(page, 'agent-mode-swap'));
    await typeInto(page, tid(page, 'agent-input'), `swap ${AGENT_ETH} ETH to USDC`);
    const t0 = Date.now();
    await glide(page, tid(page, 'agent-run'));
    await page.waitForFunction(() => /^Run$/.test(document.querySelector('[data-testid="agent-run"]')?.textContent.trim() ?? ''), null, { timeout: 300_000 }).catch(() => fail('agent run did not finish within 300 s'));
    log(`  agent run took ${Math.round((Date.now() - t0) / 1000)}s`);
    const tl = (await tid(page, 'agent-timeline').innerText().catch(() => '')).trim();
    log('  timeline:\n' + tl.split('\n').map((l) => '    ' + l).join('\n'));
    await glide(page, tid(page, 'agent-timeline'), { click: false }); await sleep(8000);
    return t.done({ timeline: tl, tx: tl.match(/0x[0-9a-f]{4,}/i)?.[0] ?? null });
  },

  // Create a strategy by chat: the agent turns a sentence into a new ENS name with its policy records.
  async 's06-agent-create'() {
    const t = await newTake('s06-agent-create');
    const page = await openApp(t.ctx);
    await page.locator('#agent').scrollIntoViewIfNeeded(); await sleep(1200);
    await glide(page, tid(page, 'agent-mode-create'));
    await typeInto(page, tid(page, 'agent-create-input'), get('CREATE_PROMPT', 'a strategy that swaps up to 0.01 ETH, fee 20 bps, max slippage 0.5%'), 60);
    await glide(page, tid(page, 'agent-create-run'));
    await Promise.race([tid(page, 'agent-create-result').waitFor({ timeout: 300_000 }), page.locator('#agent [role=alert]').waitFor({ timeout: 300_000 })]).catch(() => {});
    const err = await page.locator('#agent [role=alert]').innerText().catch(() => '');
    if (err) fail(`create failed: ${err}`);
    const res = (await tid(page, 'agent-create-result').innerText()).trim();
    log(`  created: ${res.split('\n')[0]}`);
    await glide(page, tid(page, 'agent-create-result'), { click: false }); await sleep(5000);
    await page.locator('#strategies').scrollIntoViewIfNeeded(); await sleep(5000);
    return t.done({ created: res });
  },

  // Guarantee: open the shared receipt of the live bond top-up (GUARANTEE_TX) and show "Guarantee paid".
  async 's07-guarantee'() {
    const hash = get('GUARANTEE_TX', '0x22f658cb5e0c27f1cb53892d04a84a11a1529f932e352b591a9af7dfcd1aa59f');
    const t = await newTake('s07-guarantee');
    const page = await t.ctx.newPage();
    await page.goto(`${WEB}/?tx=${hash}`, { waitUntil: 'domcontentloaded' });
    await tid(page, 'result-guarantee').waitFor({ timeout: 60_000 }).catch(() => fail('no "Guarantee paid" line on the shared receipt within 60 s'));
    await sleep(1500);
    await glide(page, tid(page, 'result-card'), { click: false }); await sleep(2500);
    await glide(page, tid(page, 'result-guarantee'), { click: false }); await sleep(4000);
    const badge = page.locator('[data-testid^="guarantee-badge-"]').first();
    if (await badge.count()) { await badge.scrollIntoViewIfNeeded(); await glide(page, badge, { click: false }); await sleep(4000); }
    return t.done({ tx: hash, line: await tid(page, 'result-guarantee').innerText() });
  },

  // Limit order name (LIMIT_LABEL, s2t.minUsdcPerEth): refused below the floor -> owner lowers it -> same send passes.
  async 's07b-limit'() {
    const label = get('LIMIT_LABEL');
    if (!label) { log('  LIMIT_LABEL not set: skipping (needs a send2trade.eth name with s2t.minUsdcPerEth)'); return; }
    const t = await newTake('s07b-limit');
    const page = await openApp(t.ctx);
    const badge = tid(page, `limit-badge-${label}`);
    if (await badge.count()) { await badge.scrollIntoViewIfNeeded(); await glide(page, badge, { click: false }); await sleep(2500); }
    const eth = get('LIMIT_ETH', GREEN_ETH);
    const first = await sendByName(page, label, eth);
    if (!/Refused/.test(first)) log(`  \x1b[33mwarning: expected a limit refusal, UI says "${first}"\x1b[0m`);
    await glide(page, tid(page, 'result-verdict'), { click: false }); await sleep(3000);
    const lower = get('LIMIT_LOWER');
    if (!lower) { log('  LIMIT_LOWER not set: stopping after the refusal'); return t.done({ ui: first }); }
    await connect(page);
    await openSheet(page, label);
    const field = page.locator('.sheet input[data-testid="edit-minUsdcPerEth"]');
    if (!(await field.count())) { log('  no edit field for s2t.minUsdcPerEth in the sheet: lower it with the owner key, then re-run'); await closeSheet(page); return t.done({ ui: first }); }
    await typeInto(page, field, lower);
    await glide(page, tid(page, 'edit-save'));
    await tid(page, 'edit-readback').waitFor({ timeout: 180_000 }).catch(() => fail('no read-back after lowering the limit'));
    await closeSheet(page);
    const second = await sendByName(page, label, eth);
    await sleep(4000);
    return t.done({ first, second });
  },

  // Strategies list: rows, then one row's sheet with its live ENS records.
  async 's08-strategies'() {
    const t = await newTake('s08-strategies');
    const page = await openApp(t.ctx);
    await page.locator('#strategies').scrollIntoViewIfNeeded(); await sleep(1500);
    for (const l of Object.keys(strat).slice(0, 4)) { if (await row(page, l).count()) { await glide(page, row(page, l), { click: false }); await sleep(1400); } }
    await openSheet(page, 'eth-to-usdc');
    await glide(page, tid(page, 'ens-records'), { click: false }); await sleep(5000);
    await closeSheet(page);
    return t.done();
  },

  // Close on the live product.
  async 's09-close'() {
    const t = await newTake('s09-close');
    const page = await openApp(t.ctx);
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'smooth' }));
    await sleep(8000);
    return t.done();
  },
};

/** Read-only selector check: opens the app headless, checks every test id the shots use. Sends nothing. */
async function dry() {
  const b = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await (await b.newContext({ viewport: { width: W, height: H } })).newPage();
  const res = [];
  const has = async (id) => { const n = await page.getByTestId(id).count(); res.push([id, n]); return n; };
  try {
    await page.goto(WEB, { waitUntil: 'domcontentloaded' });
    await page.locator('[data-testid^="strategy-row-"]').first().waitFor({ timeout: 60_000 });
    for (const id of ['connect-wallet', 'amount-input', 'name-picker', 'send-button', 'result-card', 'progress-step-name', 'progress-step-policy', 'progress-step-uniswap', 'progress-step-beat', 'progress-step-done', 'agent-mode-swap', 'agent-mode-create', 'agent-input', 'agent-run']) await has(id);
    for (const l of ['eth-to-usdc', 'tight-guard']) { await has(`strategy-row-${l}`); await has(`row-menu-${l}`); }
    await page.getByTestId('name-picker').click(); await has('name-option-eth-to-usdc'); await has('name-option-tight-guard'); await page.keyboard.press('Escape'); await page.mouse.click(5, 5);
    if (await page.getByTestId('share-button').count()) { await page.getByTestId('share-button').click(); await has('share-card'); await page.mouse.click(5, 5); }
    await page.getByTestId('row-menu-tight-guard').click(); await has('sheet');
    for (const id of ['edit-maxEth', 'edit-feeBps', 'edit-maxSlippageBps', 'edit-save', 'fork-label', 'fork-maxEth', 'fork-submit', 'ens-records']) await has(id);
    await page.keyboard.press('Escape');
    await page.getByTestId('agent-mode-create').click(); await has('agent-create-input'); await has('agent-create-run');
    await page.getByTestId('agent-mode-swap').click(); await has('agent-timeline');
  } finally { await b.close(); }
  let ok = true;
  for (const [id, n] of res) { if (!n) ok = false; log(`${n ? '\x1b[32m✓' : '\x1b[31m✗'} ${id}\x1b[0m${n > 1 ? ` (${n})` : ''}`); }
  if (!ok) fail('some test ids are missing (agent-timeline needs a recorded run; connect-wallet hides once connected)');
}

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
  else if (cmd === 'dry') await dry();
  else if (cmd === 'reset') await setMaxEth('tight-guard', OLD_MAX_ETH);
  else {
    const list = cmd === 'all' ? Object.keys(SHOTS) : args;
    for (const s of list) if (!SHOTS[s]) fail(`unknown shot "${s}". Shots: ${Object.keys(SHOTS).join(', ')}`);
    const up = await fetch(WEB).then((x) => x.status).catch(() => 0);
    if (up !== 200) fail(`web app not reachable at ${WEB} (status ${up}). Start it first: pnpm --dir web dev`);
    if (list.includes('s04-live-edit') && (await maxEthOf('tight-guard')) !== OLD_MAX_ETH) fail(`tight-guard s2t.maxEth is not ${OLD_MAX_ETH}; run "node film/record.mjs reset" first`);
    for (const s of list) { log(`\n▶ ${s}`); await SHOTS[s](); }
    log(`\nTakes in ${OUT} (index: takes.jsonl). Tight-guard is left at its edited cap; "reset" puts it back.`);
  }
}
