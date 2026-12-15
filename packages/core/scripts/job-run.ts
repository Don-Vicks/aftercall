/**
 * A paid action item from bid to receipt, with no keys, network or money:
 *
 *   pnpm --filter @aftercall/core job:run
 *
 * The answers, terms, checks and receipt are the app's own code (src/agents/job.ts, pull.ts).
 * The agent, the escrow and the pull request are stand-ins, and each line of theirs says so.
 *
 * With a link, it reads that public pull request from GitHub instead and runs the same checks:
 *
 *   pnpm --filter @aftercall/core job:run -- --pull https://github.com/owner/repo/pull/1
 */
import { NETWORK_CONFIG, answerBid, formatUsdc, jobReceipt, jobTerms, newDealSalt, openJobArgs, readPull, receiptIntact, releaseChecks } from "../src/index.ts";
import type { DealCheck, EscrowView, JobBid, JobOffer, JobRound, PullEvidence } from "../src/index.ts";

const say = (who: string, text: string) => console.log(`${who.padEnd(11)} ${text}`);
const show = (checks: DealCheck[]) => checks.forEach((c) => console.log(`  ${c.ok ? "✓" : "✗"} ${c.label}: ${c.detail}`));

const at = process.argv.indexOf("--pull");
const link = at > 0 ? process.argv[at + 1] : undefined;
if (at > 0 && !link) throw new Error("--pull needs a GitHub pull request link.");
const live = link ? await readPull(link) : null;

const offer: JobOffer = {
  meetingId: "1700000000",
  itemId: "a1",
  task: "Fix the flaky checkout test",
  repo: live?.repo ?? "moonbeam/web",
  requiredChecks: live ? [...new Set(live.runs.map((r) => r.name))] : ["test"],
  target: 5_000_000n,
  ceiling: 8_000_000n,
};
if (offer.requiredChecks.length === 0) throw new Error("That pull request has no CI checks to require.");
const wallet = { payees: [{ name: "Fixer", account: "fixer.testnet" }], perPaymentCap: "10000000", leftToday: "20000000" };

const rounds: JobRound[] = [];
for (const amount of [12_000_000n, 7_000_000n]) {
  const bid: JobBid = { agent: "Fixer", payee: "fixer.testnet", github: "fixer-bot", amount };
  say("agent*", `bids ${formatUsdc(amount)} USDC for "${offer.task}"`);
  const reply = answerBid(offer, wallet, rounds, bid);
  rounds.push({ bid, reply });
  say("aftercall", `${reply.kind}: ${reply.reason}`);
}

const terms = jobTerms(offer, rounds.at(-1)!, { network: "testnet", contract: NETWORK_CONFIG.testnet.agentWallet!, owner: "owner.testnet", proofHash: "ab".repeat(32), salt: newDealSalt() });
const open = openJobArgs(terms);
say("owner*", `opens the escrow: ${formatUsdc(BigInt(open.amount))} USDC, terms ${open.terms_hash.slice(0, 16)}…, waits for the work`);

const confirmedMs = Date.now() - 3_600_000;
const escrow: EscrowView = {
  payee: open.payee,
  amount: open.amount,
  proof: { meeting_id: open.meeting_id, proof_hash: terms.proofHash },
  terms_hash: open.terms_hash,
  has_condition: open.has_condition,
  state: "confirmed",
  day: 0,
  opened_at: "0",
  confirmed_at: (BigInt(confirmedMs) * 1_000_000n).toString(),
};
say("agent*", "checks the escrow and confirms the terms");

if (live) {
  console.log(`\n${live.url}, read from GitHub:`);
  const checks = releaseChecks(terms, escrow, live);
  show(checks);
  console.log(checks.every((c) => c.ok) ? "\nThe owner may release it." : "\nNo release is offered.");
} else {
  const green: PullEvidence = {
    url: "https://github.com/moonbeam/web/pull/7",
    repo: offer.repo,
    author: "fixer-bot",
    createdAt: new Date(confirmedMs + 60_000).toISOString(),
    state: "open",
    draft: false,
    jobs: [terms.escrowId],
    base: "main",
    defaultBranch: "main",
    headSha: "c".repeat(40),
    files: ["src/checkout.test.ts"],
    complete: true,
    runs: [{ name: "test", app: "github-actions", status: "completed", conclusion: "success" }],
  };
  say("agent*", "opens a pull request that turns CI green by editing the workflow");
  const cheat = releaseChecks(terms, escrow, { ...green, files: [".github/workflows/ci.yml"] });
  show(cheat.filter((c) => !c.ok));
  say("aftercall", "offers no release");
  say("agent*", "opens one that fixes the test");
  const checks = releaseChecks(terms, escrow, green);
  show(checks);
  say("owner*", "reads the work and releases the money");
  const receipt = jobReceipt(terms, rounds, checks, green, { state: "released", tx: "stand-in" });
  say("receipt", `sha256 ${receipt.hash.slice(0, 16)}… ${receiptIntact(receipt) ? "intact" : "BROKEN"}`);
}
console.log("\n* Stand-in: no agent, wallet or transaction was involved.");
