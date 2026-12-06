// Verifiable agent notes: every agent decision gets a short on-chain note (considered / skipped / why the
// winner) plus keccak256 of the full reasoning text, which is kept in docs/proof.
// With S2T_AGENT_NOTES set, it calls AgentNotes.note(runId, summary, fullHash) (src/AgentNotes.sol, event Note).
// Without it, it sends a 0-ETH tx to the agent's own address whose calldata is the same ABI-encoded note(...) call,
// so the note is still on-chain and decodable with the same ABI.
import { encodeFunctionData, keccak256, parseAbi, toBytes, type Hex, type PublicClient } from 'viem';
import { sepolia } from 'viem/chains';
import { txUrl } from './core.js';
import { testnetWallet } from './node.js';

export const agentNotesAbi = parseAbi([
  'function note(bytes32 runId, string summary, bytes32 fullHash)',
  'event Note(address indexed agent, bytes32 indexed runId, bytes32 fullHash, string summary)',
]);

export type PublishedNote = { runId: Hex; summary: string; fullHash: Hex; noteTx: Hex; noteExplorer: string; noteTarget: string; noteMode: 'contract' | 'calldata' };

export async function publishNote(client: PublicClient, runSeed: string, summary: string, fullText: string): Promise<PublishedNote> {
  const { wallet, account } = await testnetWallet(client);
  const s = summary.slice(0, 1000);
  const runId = keccak256(toBytes(runSeed));
  const fullHash = keccak256(toBytes(fullText));
  const data = encodeFunctionData({ abi: agentNotesAbi, functionName: 'note', args: [runId, s, fullHash] });
  const contract = process.env.S2T_AGENT_NOTES as Hex | undefined;
  const to = contract && /^0x[0-9a-fA-F]{40}$/.test(contract) ? contract : account.address;
  const noteTx = await wallet.sendTransaction({ account, chain: sepolia, to, data, value: 0n });
  const rcpt = await client.waitForTransactionReceipt({ hash: noteTx, timeout: 180_000 });
  if (rcpt.status !== 'success') throw new Error(`agent note tx reverted (${noteTx})`);
  return { runId, summary: s, fullHash, noteTx, noteExplorer: txUrl(noteTx), noteTarget: to, noteMode: to === account.address ? 'calldata' : 'contract' };
}

/** Builds the short summary from the MCP trace: what was considered, why each was skipped, why the pick. */
export function summarize(trace: { tool: string; args: any; result: any; isError?: boolean }[], picked: string | null, why: string): string {
  const sims = trace.filter((t) => t.tool === 'simulate');
  const short = (n: string) => String(n).replace(/\.send2trade\.eth$/, '');
  const considered = sims.map((t) => short(t.args?.name));
  const skipped = sims.filter((t) => t.isError || t.result?.verdict !== 'OK').map((t) => `${short(t.args?.name)} (${t.isError ? 'error' : t.result?.verdict})`);
  return `considered ${considered.length}: ${considered.join(', ')}; skipped: ${skipped.length ? skipped.join(', ') : 'none'}; picked: ${picked ? short(picked) : 'none'}; why: ${why}`.slice(0, 1000);
}
