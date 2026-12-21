import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import type { DealCheck, EscrowView } from "../followups/deal.ts";
import { formatUsdc } from "../money.ts";
import { NETWORK_CONFIG, type Network } from "../network.ts";
import { isAccountId } from "../wallet/actions.ts";
import { pullChecks, type PullEvidence } from "./pull.ts";
import type { AgentWalletSnapshot } from "./wallet.ts";

/**
 * Paid action items: an agent bids on an action item, Aftercall answers within the limits
 * the owner set, and the agreed price is held in the same escrow a Handshake uses
 * (docs/paid-action-items.md).
 *
 * Fixed rules decide every answer, not a model, so nothing an agent writes in a bid can talk
 * the price up. Nothing here pays or signs: an accepted bid still waits for the owner to open
 * the escrow, and passing checks only mean the owner may release it.
 */

/** What the owner offers on one action item. */
export interface JobOffer {
  meetingId: string;
  itemId: string;
  /** The action item, as the agent sees it. */
  task: string;
  /** The GitHub repository the work lands in, "owner/name". */
  repo: string;
  /** CI checks that must pass, by name. At least one. */
  requiredChecks: string[];
  /** USDC base units: what the owner would like to pay. A bid at or under it is taken as it is. */
  target: bigint;
  /** USDC base units: the most the owner will pay. Never told to the agent. */
  ceiling: bigint;
}

export interface JobBid {
  agent: string;
  /** The agent's NEAR account, which must be on the owner's payee list. */
  payee: string;
  /** The GitHub login that will open the pull request. */
  github: string;
  amount: bigint;
}

export type JobReply =
  | { kind: "accept"; amount: bigint; reason: string }
  | { kind: "counter"; amount: bigint; reason: string }
  | { kind: "walk-away"; reason: string };

export interface JobRound {
  bid: JobBid;
  reply: JobReply;
}

const CENT = 10_000n;
const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d-]{0,38})$/i;
const REPO = /^[a-z\d](?:[a-z\d-]{0,38})\/[\w.-]{1,100}$/i;

/** Why an offer can't be put to agents, or null when it can. */
export function offerProblem(o: JobOffer): string | null {
  if (!o.task.trim() || o.task.length > 600) return "The task must be 1 to 600 characters.";
  if (!REPO.test(o.repo)) return 'The repository must be "owner/name".';
  if (o.requiredChecks.length === 0 || o.requiredChecks.some((c) => !c.trim())) return "Name at least one CI check that must pass.";
  if (o.target <= 0n || o.ceiling < o.target) return "The most you'll pay must be at least your target, and both above zero.";
  if (o.target % CENT !== 0n || o.ceiling % CENT !== 0n) return "Amounts must be whole cents.";
  return null;
}

/**
 * Aftercall's answer to a bid. It counters once, at the owner's target; the next bid is
 * accepted or it walks away. The most it accepts is the lowest of the owner's ceiling, the
 * per-payment cap and what's left today, so an accepted bid is never over a cap when it is
 * agreed. No reason gives the ceiling or a cap away.
 */
export function answerBid(offer: JobOffer, wallet: AgentWalletSnapshot, earlier: JobRound[], bid: JobBid): JobReply {
  const no = (reason: string): JobReply => ({ kind: "walk-away", reason });
  const problem = offerProblem(offer);
  if (problem) throw new Error(problem);

  const last: JobRound | undefined = earlier[earlier.length - 1];
  if (last && last.reply.kind !== "counter") throw new Error("This bid was already answered for good.");
  if (!wallet.payees.some((p) => p.account === bid.payee)) return no(`${bid.payee} isn't on the owner's payee list.`);
  if (!GITHUB_LOGIN.test(bid.github)) return no("The bid needs the GitHub login that will open the pull request.");
  if (bid.amount <= 0n || bid.amount % CENT !== 0n) return no("The bid must be above zero, in whole cents.");
  if (last && (last.bid.payee !== bid.payee || last.bid.github !== bid.github || last.bid.agent !== bid.agent)) return no("The second bid came from a different agent or account.");
  if (last && bid.amount > last.bid.amount) return no("The second bid was higher than the first.");

  const most = [offer.ceiling, BigInt(wallet.perPaymentCap), BigInt(wallet.leftToday)].reduce((a, b) => (b < a ? b : a));
  if (most < CENT) return no("The owner's agent wallet can't take on paid work right now.");
  const target = offer.target < most ? offer.target : most - (most % CENT);
  if (bid.amount <= target) return { kind: "accept", amount: bid.amount, reason: `${formatUsdc(bid.amount)} USDC is within the budget for this item.` };
  if (!last) return { kind: "counter", amount: target, reason: `The budget for this item is ${formatUsdc(target)} USDC. One more bid, then it's yes or no.` };
  if (bid.amount <= most) return { kind: "accept", amount: bid.amount, reason: `${formatUsdc(bid.amount)} USDC is over the budget, but close enough to agree.` };
  return no(`${formatUsdc(bid.amount)} USDC is more than the owner will pay for this item.`);
}

/** The offer as notes.json keeps it: amounts as base-unit strings, and when it was made. */
export interface StoredJobOffer {
  task: string;
  repo: string;
  requiredChecks: string[];
  target: string;
  ceiling: string;
  at: string;
}

/** A bid and its answer as notes.json keeps them. */
export interface StoredJobRound {
  agent: string;
  payee: string;
  github: string;
  amount: string;
  reply: { kind: JobReply["kind"]; amount?: string; reason: string };
  at: string;
}

export const storeOffer = (o: JobOffer, at: string): StoredJobOffer => ({ task: o.task, repo: o.repo, requiredChecks: [...o.requiredChecks], target: o.target.toString(), ceiling: o.ceiling.toString(), at });

export const offerOf = (meetingId: string, itemId: string, s: StoredJobOffer): JobOffer => ({ meetingId, itemId, task: s.task, repo: s.repo, requiredChecks: s.requiredChecks, target: BigInt(s.target), ceiling: BigInt(s.ceiling) });

export function roundOf(r: StoredJobRound): JobRound {
  const bid = { agent: r.agent, payee: r.payee, github: r.github, amount: BigInt(r.amount) };
  const reply: JobReply = r.reply.kind === "walk-away" ? { kind: "walk-away", reason: r.reply.reason } : { kind: r.reply.kind, amount: BigInt(r.reply.amount ?? "0"), reason: r.reply.reason };
  return { bid, reply };
}

/** The accepted round, if one agent's bid was accepted. One per item: the app takes no bids after it. */
export const acceptedRound = (rounds: StoredJobRound[] | undefined): StoredJobRound | undefined => rounds?.find((r) => r.reply.kind === "accept");

/** Where a paid item stands, in a few words for its row. */
export function paidStatus(p: { rounds?: StoredJobRound[]; terms?: JobTerms; escrow?: { state: string }; checked?: { checks: DealCheck[] }; receipt?: unknown }): string {
  const deal = acceptedRound(p.rounds);
  const price = deal ? `${formatUsdc(BigInt(deal.reply.amount ?? "0"))} USDC` : "";
  if (p.receipt) return `Paid ${price} to ${deal?.agent ?? "the agent"}`;
  if (p.escrow?.state === "parked") return `Over your caps: waiting for your wallet to hold ${price}`;
  if (p.escrow?.state === "open") return `${price} held · waiting for ${deal?.agent} to confirm the terms`;
  if (p.escrow?.state === "confirmed") return p.checked?.checks.every((c) => c.ok) ? `${price} held · the work passed every check` : `${price} held · ${deal?.agent} is working on it`;
  if (p.escrow && ["cancelled", "returned"].includes(p.escrow.state)) return `Called off · ${price} went back to your agent wallet`;
  if (deal) return `Agreed with ${deal.agent} at ${price} · hold it in escrow to start`;
  const n = p.rounds?.length ?? 0;
  return n === 0 ? "Offered as paid work · no bids yet" : `Offered as paid work · ${n} ${n === 1 ? "bid" : "bids"}`;
}

/** What both sides agree to. Only its hash goes on chain. */
export interface JobTerms {
  v: 1;
  network: Network;
  contract: string;
  escrowId: string;
  owner: string;
  payee: string;
  agent: string;
  github: string;
  /** USDC base units. */
  amount: string;
  task: string;
  repo: string;
  requiredChecks: string[];
  meetingId: string;
  proofHash: string;
  /** 32 random hex characters (`newDealSalt`), so the hash can't confirm a guess of the task. */
  salt: string;
}

/**
 * The terms of an accepted bid, or an error when it wasn't accepted. The escrow's id names the
 * item, and the contract never reuses an id, so one item can't be paid twice by accident. A new
 * `attempt` is needed after an escrow was cancelled or given back.
 */
export function jobTerms(
  offer: JobOffer,
  round: JobRound,
  at: { network: Network; contract: string; owner: string; proofHash: string; salt: string; attempt?: number },
): JobTerms {
  if (round.reply.kind !== "accept") throw new Error("Only an accepted bid has terms.");
  const escrowId = `${offer.meetingId}:job:${offer.itemId}:${at.attempt ?? 1}`;
  if (!/^\d{1,20}:job:[\w-]+:\d+$/.test(escrowId)) throw new Error("The meeting or item id can't name a job.");
  if (utf8ToBytes(escrowId).length > 64) throw new Error("The escrow id is over the contract's 64 bytes.");
  if (!isAccountId(at.owner) || !isAccountId(round.bid.payee)) throw new Error("BAD_ACCOUNT");
  if (!/^[0-9a-f]{32}$/.test(at.salt)) throw new Error("BAD_SALT");
  return {
    v: 1,
    network: at.network,
    contract: at.contract,
    escrowId,
    owner: at.owner,
    payee: round.bid.payee,
    agent: round.bid.agent,
    github: round.bid.github,
    amount: round.reply.amount.toString(),
    task: offer.task,
    repo: offer.repo,
    requiredChecks: [...offer.requiredChecks],
    meetingId: offer.meetingId,
    proofHash: at.proofHash,
    salt: at.salt,
  };
}

const hashOf = (value: unknown): string => bytesToHex(sha256(utf8ToBytes(JSON.stringify(value))));

/** sha256 of the terms in a fixed order: the escrow's `terms_hash`. Its own tag keeps it apart from a Handshake's. */
export function jobTermsHash(t: JobTerms): string {
  return hashOf(["aftercall-job-v1", t.network, t.contract, t.escrowId, t.owner, t.payee, t.agent, t.github, t.amount, t.task, t.repo, t.requiredChecks, t.meetingId, t.proofHash, t.salt]);
}

/** `open_escrow`'s arguments. Always conditional, so the agent's confirmation alone never pays it. */
export function openJobArgs(t: JobTerms) {
  return { escrow_id: t.escrowId, payee: t.payee, amount: t.amount, meeting_id: t.meetingId, terms_hash: jobTermsHash(t), has_condition: true };
}

/** The terms against the escrow on NEAR: what an agent checks before it confirms and starts work. */
export function checkJobEscrow(t: JobTerms, escrow: EscrowView | null): DealCheck[] {
  const ours = NETWORK_CONFIG[t.network].agentWallet;
  const contract = { label: "Aftercall's contract", ok: t.contract === ours, detail: `${t.contract} on ${t.network}` };
  if (!escrow) return [contract, { label: "Held on NEAR", ok: false, detail: `No escrow ${t.escrowId} for ${t.owner}` }];
  return [
    contract,
    { label: "Held on NEAR", ok: escrow.state === "open" || escrow.state === "confirmed", detail: `The escrow is ${escrow.state}` },
    { label: "These exact terms", ok: escrow.terms_hash === jobTermsHash(t), detail: `sha256 ${escrow.terms_hash.slice(0, 16)}… on NEAR` },
    { label: "Amount", ok: escrow.amount === t.amount, detail: `${formatUsdc(BigInt(escrow.amount))} USDC on NEAR` },
    { label: "Paid to", ok: escrow.payee === t.payee, detail: escrow.payee },
    { label: "Waits for the work", ok: escrow.has_condition, detail: escrow.has_condition ? "Confirming doesn't pay it" : "Confirming would pay it at once" },
    { label: "The meeting's proof", ok: escrow.proof.meeting_id === t.meetingId && escrow.proof.proof_hash === t.proofHash, detail: `sha256 ${escrow.proof.proof_hash.slice(0, 16)}…` },
  ];
}

/**
 * Everything that must hold before the owner is offered "Release": the agent confirmed the
 * escrow on these terms, and the pull request passes `pullChecks`. Passing releases nothing.
 */
export function releaseChecks(t: JobTerms, escrow: EscrowView | null, pull: PullEvidence): DealCheck[] {
  const confirmed = escrow?.state === "confirmed";
  return [
    ...checkJobEscrow(t, escrow),
    { label: "Confirmed by the agent", ok: confirmed, detail: confirmed ? `From ${t.payee}` : "Not confirmed yet" },
    // Nanoseconds on NEAR, milliseconds here.
    ...pullChecks(pull, { job: t.escrowId, repo: t.repo, github: t.github, requiredChecks: t.requiredChecks, notBefore: confirmed ? Number(BigInt(escrow.confirmed_at) / 1_000_000n) : Infinity }),
  ];
}

/** The record both sides keep of a finished job. */
export interface JobReceipt {
  v: 1;
  terms: JobTerms;
  termsHash: string;
  /** Every bid and answer, amounts in USDC base units. */
  rounds: { bid: string; reply: JobReply["kind"]; amount: string | null; reason: string }[];
  work: { pull: string; commit: string; checks: string[] };
  checks: DealCheck[];
  /** The transaction that released the escrow. */
  releasedTx: string;
  /** sha256 of everything above. */
  hash: string;
}

/** The receipt, only once every release check passed and the escrow was released. */
export function jobReceipt(t: JobTerms, rounds: JobRound[], checks: DealCheck[], pull: PullEvidence, released: { state: EscrowView["state"]; tx: string }): JobReceipt {
  const failed = checks.find((c) => !c.ok);
  if (failed || checks.length === 0) throw new Error(`No receipt: ${failed?.label ?? "nothing was checked"} didn't pass.`);
  if (released.state !== "released" || !released.tx) throw new Error("No receipt: the escrow wasn't released.");
  const body = {
    v: 1 as const,
    terms: t,
    termsHash: jobTermsHash(t),
    rounds: rounds.map(({ bid, reply }) => ({ bid: bid.amount.toString(), reply: reply.kind, amount: reply.kind === "walk-away" ? null : reply.amount.toString(), reason: reply.reason })),
    work: { pull: pull.url, commit: pull.headSha, checks: t.requiredChecks },
    checks,
    releasedTx: released.tx,
  };
  return { ...body, hash: hashOf(body) };
}

/** Whether a receipt is whole: its terms and contents still match their hashes. It doesn't read NEAR or GitHub. */
export function receiptIntact(r: JobReceipt): boolean {
  const { hash, ...body } = r;
  return hashOf(body) === hash && jobTermsHash(r.terms) === r.termsHash;
}
