// Node-only helpers: env loading (never prints secrets), deployment file, wallet with testnet guard.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWalletClient, fallback, http, parseEther, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { PUBLIC_RPC, normalizeDeployment, publicClient, type Deployment } from './core.js';

export const AGENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const REPO = join(AGENT_DIR, '..');
export const DEPLOYMENT_PATH = join(REPO, 'deployments', 'sepolia.json');

function parseEnvFile(p: string): Record<string, string> {
  if (!existsSync(p)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return out;
}

/** agent/.env first, then the repo .env (deployer key) as the fallback signer. Values never logged. */
export function loadEnv() {
  const a = parseEnvFile(join(AGENT_DIR, '.env'));
  const r = parseEnvFile(join(REPO, '.env'));
  const get = (k: string) => process.env[k] ?? a[k] ?? r[k];
  const key = get('AGENT_PRIVATE_KEY') ?? get('DEPLOYER_KEY');
  return {
    rpcUrl: get('SEPOLIA_RPC_URL'),
    privateKey: key ? ((key.startsWith('0x') ? key : `0x${key}`) as Hex) : undefined,
    keySource: get('AGENT_PRIVATE_KEY') ? 'AGENT_PRIVATE_KEY' : get('DEPLOYER_KEY') ? 'DEPLOYER_KEY (repo .env)' : 'none',
    maxEthPerCall: parseEther(get('S2T_MAX_ETH_PER_CALL') ?? '0.01'),
    allowExecute: (get('S2T_ALLOW_EXECUTE') ?? '1') !== '0',
    anthropicKeyFile: get('ANTHROPIC_ENV_FILE') ?? join(process.env.HOME ?? '', '.config', 'grokbot', 'anthropic.env'),
  };
}

export class SetupRequired extends Error {}

export function loadDeployment(): Deployment {
  if (!existsSync(DEPLOYMENT_PATH)) throw new SetupRequired(`Waiting for deployment: ${DEPLOYMENT_PATH} does not exist yet (the contracts builder writes it after the Sepolia deploy).`);
  return normalizeDeployment(JSON.parse(readFileSync(DEPLOYMENT_PATH, 'utf8')));
}

export function clients() {
  const env = loadEnv();
  const client = publicClient(env.rpcUrl);
  return { env, client };
}

/** Wallet for execute(): refuses anything but Sepolia (checked against the RPC, not just config). */
export async function testnetWallet(client: PublicClient) {
  const env = loadEnv();
  if (!env.privateKey) throw new SetupRequired('Setup required: set AGENT_PRIVATE_KEY in agent/.env (a Sepolia-only key).');
  const chainId = await client.getChainId();
  if (chainId !== sepolia.id) throw new Error(`testnet guard: RPC chainId ${chainId} is not Sepolia (11155111); refusing to sign`);
  const account = privateKeyToAccount(env.privateKey);
  const urls = [...new Set([PUBLIC_RPC, env.rpcUrl].filter(Boolean) as string[])];
  return { account, wallet: createWalletClient({ account, chain: sepolia, transport: fallback(urls.map((u) => http(u, { retryCount: 3, retryDelay: 500 }))) }), env };
}

/** Reads ANTHROPIC_API_KEY from the env file without echoing it. */
export function anthropicKey(): string | undefined {
  if (process.env.ANTHROPIC_API_KEY) return process.env.ANTHROPIC_API_KEY;
  return parseEnvFile(loadEnv().anthropicKeyFile).ANTHROPIC_API_KEY;
}
