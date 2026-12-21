import { invoke } from "@tauri-apps/api/core";
import {
  acceptedRound,
  jobReceipt,
  jobTerms,
  jobTermsHash,
  newDealSalt,
  offerOf,
  openEscrowOrRecover,
  readPull,
  releaseChecks,
  roundOf,
  type ActionItem,
  type Meeting,
  type PaidWork,
} from "@aftercall/core";
import { KeyNeedsUpdate, proofHere } from "./followUpActions";
import { builtInContract, near, signInWallet } from "./near";
import type { SavedNotes } from "./nearai";

/**
 * Paid action items in the Mac app (docs/paid-action-items.md): you offer an item, agents bid
 * over the MCP server and the app answers by fixed rules (agents.rs `answer_bid`). Here you
 * hold the agreed price in escrow, check the agent's pull request, and release it. Each step
 * returns the item's paid work as it is now; the app saves it (`set_paid_work`).
 */

/** Saves your change to an item's paid work, or withdraws the offer (null). Returns the saved notes. */
export const savePaidWork = (meetingId: string, itemId: string, paid: PaidWork | null) => invoke<string>("set_paid_work", { id: meetingId, itemId, paid });

/** "12.50" as USDC base units, in whole cents; null for anything else. */
export function usdcInput(text: string): bigint | null {
  const m = /^\s*(\d{1,9})(?:\.(\d{1,2}))?\s*$/.exec(text.replace(/,/g, ""));
  if (!m) return null;
  const units = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? "").padEnd(2, "0")) * 10_000n;
  return units > 0n ? units : null;
}

function need(item: ActionItem): PaidWork {
  if (!item.paid) throw new Error("This item isn't offered as paid work.");
  return item.paid;
}

/**
 * Holds the agreed price in escrow on Aftercall's contract, with the meeting's proof. Always
 * with a condition, so the agent's confirmation alone never pays it. Over a cap, the contract
 * parks it for your wallet instead.
 */
export async function holdJob(meeting: Meeting, item: ActionItem, saved?: SavedNotes): Promise<PaidWork> {
  const paid = need(item);
  const deal = acceptedRound(paid.rounds);
  if (!deal) throw new Error("No bid has been accepted yet.");
  if (paid.terms) return paid;
  const config = await near.getConfig();
  if (!config) throw new Error("Connect your NEAR account first.");
  if (config.contract !== builtInContract(config.network)) throw new Error(`Paid work is held only on Aftercall's own contract on ${config.network}.`);
  const proof = proofHere(saved, config);
  if (!proof) throw new Error("Record this meeting's proof on NEAR first (Verify), so the escrow points to it.");
  const status = await near.status();
  if (!status.registered || !status.keyAdded) throw new Error("Finish setting up payments in Settings first: this Mac's key isn't on your account.");
  if (!status.keyEscrow) {
    await signInWallet({ kind: "update-key", publicKey: status.publicKey });
    throw new KeyNeedsUpdate("This Mac's key was added before escrows. Approve the update in your wallet, then hold it again.");
  }
  // The contract never reuses an escrow id, so each offer gets its own: when it was made, in seconds.
  const attempt = Math.floor(Date.parse(paid.offer.at) / 1000);
  if (!Number.isFinite(attempt)) throw new Error("This offer has no time it was made, so it can't be held. Offer it again.");
  const terms = jobTerms(offerOf(meeting.id, item.id, paid.offer), roundOf(deal), { network: config.network, contract: config.contract, owner: config.account, ...proof, salt: newDealSalt(), attempt });
  const hash = jobTermsHash(terms);
  const out = await openEscrowOrRecover(
    () => near.openEscrow(terms.escrowId, terms.payee, BigInt(terms.amount), terms.meetingId, hash, true),
    () => near.escrow(terms.escrowId),
    hash,
  );
  return { ...paid, terms, escrow: { state: out.state, on: { network: config.network, contract: config.contract, account: config.account }, ref: "txHash" in out ? out.txHash : undefined } };
}

/** The escrow as the contract has it now. */
export async function refreshJob(item: ActionItem): Promise<PaidWork> {
  const paid = need(item);
  if (!paid.terms || !paid.escrow) return paid;
  const view = await near.escrow(paid.terms.escrowId);
  return view && view.state !== paid.escrow.state ? { ...paid, escrow: { ...paid.escrow, state: view.state } } : paid;
}

/** Reads the agent's pull request from GitHub and the escrow from NEAR, and runs every release check. */
export async function checkJob(item: ActionItem): Promise<PaidWork> {
  const paid = need(item);
  if (!paid.terms) throw new Error("Hold the price in escrow first.");
  const link = item.completed?.link;
  if (!link) throw new Error("The agent hasn't given its pull request yet.");
  const [pull, escrow] = await Promise.all([readPull(link), near.escrow(paid.terms.escrowId)]);
  const checks = releaseChecks(paid.terms, escrow, pull);
  return { ...paid, escrow: paid.escrow && escrow ? { ...paid.escrow, state: escrow.state } : paid.escrow, checked: { at: new Date().toISOString(), pull: pull.url, commit: pull.headSha, checks } };
}

/**
 * Pays the agent. The checks run again first, and the pull request must still be at the commit
 * you checked: a commit pushed since then hasn't been read. Then the receipt is kept.
 */
export async function releaseJob(item: ActionItem): Promise<PaidWork> {
  const paid = need(item);
  if (!paid.terms || !paid.checked) throw new Error("Check the work first.");
  const link = item.completed?.link;
  if (!link) throw new Error("The agent hasn't given its pull request yet.");
  const [pull, escrow] = await Promise.all([readPull(link), near.escrow(paid.terms.escrowId)]);
  const checks = releaseChecks(paid.terms, escrow, pull);
  const now = { at: new Date().toISOString(), pull: pull.url, commit: pull.headSha, checks };
  if (pull.headSha !== paid.checked.commit) return { ...paid, checked: now };
  if (!checks.every((c) => c.ok)) return { ...paid, checked: now };
  const out = await near.releaseEscrow(paid.terms.escrowId);
  const escrowNow = { ...paid.escrow!, state: out.state, releasedRef: out.txHash };
  if (out.state !== "released") return { ...paid, escrow: escrowNow, checked: now };
  const receipt = jobReceipt(paid.terms, (paid.rounds ?? []).map(roundOf), checks, pull, { state: "released", tx: out.txHash ?? "" });
  return { ...paid, escrow: escrowNow, checked: now, receipt };
}
