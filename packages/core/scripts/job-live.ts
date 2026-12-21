// pnpm --filter @aftercall/core job:live -- --repo owner/name --github login --checks "test"
//
// One paid action item on NEAR testnet, from bid to receipt, with real transactions and a real
// pull request: the offer, two bids answered by the app's rules, the agreed price held in
// escrow, the agent confirming the terms from its own account, its pull request read from
// GitHub, every release check, your typed go-ahead, the release and the receipt. Written to
// docs/paid-item-run.md.
//
// What's real: the contract (wallet.aftercall.testnet) and every transaction on it, the wallet's
// caps and payee list read from it, the pull request and its CI, and the app's own code for the
// answers, terms, checks and receipt (src/agents/job.ts, pull.ts, wallet.ts). The Mac app answers
// bids in Rust against the same cases (bid-vectors.json); here core's answerBid answers them,
// because the Mac app can't run headless. The bids are typed by this script, not sent by an
// agent over MCP, and the log says so.
//
// Flags:
//   --repo owner/name   where the agent's pull request will land (public, with GitHub Actions)
//   --github login      the GitHub login that will open it
//   --checks "a,b"      CI checks (GitHub Actions job names) that must pass
//   --target 0.05       your budget in USDC (default 0.05)
//   --most 0.10         the most you'll pay (default 0.10)
//   --meeting <id>      a meeting whose proof OWNER already recorded (digits). Without it, the run
//                       records a stand-in proof for a new meeting id and says so.
//   --pull <url>        the pull request, if it's already open (it must be opened after the
//                       escrow is confirmed, so normally you paste it when asked)
//
// Needs, in the environment (or .env at the repo root):
//   APP_KEY       the private key of OWNER's limited app key, as `ed25519:...`. Never printed.
//                 Without it the run reads and answers the bids, prints what it would sign, and stops.
//   OWNER         the wallet owner (default demo-owner.aftercall.testnet), with PAYEE listed and a
//                 balance of at least --most
//   PAYEE         the agent's NEAR account (default demo-freelancer.aftercall.testnet), whose key is
//                 in near-cli's keychain: it confirms the escrow
//   GITHUB_TOKEN  optional; any token, so GitHub's read limit doesn't stop the wait for CI
// and near-cli-rs on the PATH. Nothing is paid until you type `release`.

import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { answerBid, checkJobEscrow, jobReceipt, offerProblem, releaseChecks, jobTerms, jobTermsHash, openJobArgs, receiptIntact, type JobOffer, type JobRound } from "../src/agents/job.ts";
import { readPull, type PullEvidence } from "../src/agents/pull.ts";
import { agentWallet, type WalletCaps } from "../src/agents/wallet.ts";
import { newDealSalt, type EscrowView, type DealCheck } from "../src/followups/deal.ts";
import { formatUsdc } from "../src/money.ts";
import { NETWORK_CONFIG, explorerTxUrl } from "../src/network.ts";
import { readSendTx, scrub, signedTxFrom, type NearAnswer } from "../src/node/attack.ts";
import { sha256Hex } from "../src/notes/verify.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
if (existsSync(join(root, ".env"))) process.loadEnvFile(join(root, ".env"));

const NETWORK = "testnet" as const;
const CONTRACT = NETWORK_CONFIG.testnet.agentWallet as string;
const RPC = NETWORK_CONFIG.testnet.rpcUrl;
const OWNER = process.env.OWNER?.trim() || "demo-owner.aftercall.testnet";
const PAYEE = process.env.PAYEE?.trim() || "demo-freelancer.aftercall.testnet";
const APP_KEY = process.env.APP_KEY?.trim() || "";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN?.trim() || "";
const OUT = join(root, "docs", "paid-item-run.md");

const flag = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1]?.trim() : undefined;
};
const stop = (why: string): never => {
  console.error(why);
  process.exit(2);
};
const usdc = (text: string, name: string): bigint => {
  const m = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) stop(`--${name} must be USDC in whole cents, like 0.05.`);
  return BigInt(m![1]) * 1_000_000n + BigInt((m![2] ?? "").padEnd(2, "0")) * 10_000n;
};

const repo = flag("repo") ?? stop("Set --repo owner/name: where the agent's pull request will land.");
const github = flag("github") ?? stop("Set --github: the GitHub login that will open the pull request.");
const requiredChecks = (flag("checks") ?? stop('Set --checks "name": the CI checks that must pass.')).split(",").map((s) => s.trim()).filter(Boolean);
const target = usdc(flag("target") ?? "0.05", "target");
const most = usdc(flag("most") ?? "0.10", "most");
const meetingFlag = flag("meeting");
if (meetingFlag && !/^\d{1,20}$/.test(meetingFlag)) stop("--meeting must be a meeting id in digits, as the app makes them.");
let pullLink = flag("pull");

// ---------- the log ----------

const lines: string[] = [];
const say = (s: string) => {
  const line = APP_KEY ? scrub(s, APP_KEY) : s;
  console.log(line);
  lines.push(line);
};
const rows: string[] = [];
const row = (step: string, result: string, tx: string | null) => rows.push(`| ${step} | ${result} | ${tx ? `[${tx.slice(0, 10)}…](${explorerTxUrl(NETWORK, tx)})` : "none"} |`);
const show = (checks: DealCheck[]) => checks.forEach((c) => say(`  ${c.ok ? "✓" : "✗"} ${c.label}: ${c.detail}`));

// ---------- NEAR ----------

async function rpc(method: string, params: unknown): Promise<unknown> {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: "job-live", method, params }) });
  return res.json();
}

async function view<T>(method: string, args: unknown): Promise<T> {
  const body = (await rpc("query", { request_type: "call_function", finality: "final", account_id: CONTRACT, method_name: method, args_base64: Buffer.from(JSON.stringify(args)).toString("base64") })) as {
    result?: { result?: number[] };
    error?: unknown;
  };
  if (!body.result?.result) throw new Error(`${method}: ${JSON.stringify(body.error ?? body)}`);
  return JSON.parse(Buffer.from(body.result.result).toString()) as T;
}

/** near-cli signs (the app key, or PAYEE's key from its keychain); the script sends it to NEAR's RPC itself. */
async function call(method: string, args: unknown, as: "app" | "payee", deposit = "0 NEAR"): Promise<NearAnswer> {
  const account = as === "app" ? OWNER : PAYEE;
  const signer = as === "app" ? ["sign-with-plaintext-private-key", APP_KEY] : ["sign-with-keychain"];
  const what = ["contract", "call-function", "as-transaction", CONTRACT, method, "json-args", JSON.stringify(args), "prepaid-gas", "100.0 Tgas", "attached-deposit", deposit, "sign-as", account];
  const r = spawnSync("near", [...what, "network-config", NETWORK, ...signer, "display"], { encoding: "utf8" });
  // near-cli's output can repeat the key it signed with: it's parsed, never printed.
  const out = scrub(`${r.stdout ?? ""}\n${r.stderr ?? ""}`, APP_KEY);
  const signed = signedTxFrom(out);
  if (!signed) {
    const why = /Error:\s*\n?\s*0:\s*(.+)/.exec(out.replace(/\x1b\[[0-9;]*m/g, ""))?.[1]?.trim() ?? `near-cli exited ${r.status}`;
    return { outcome: "error", tx: null, error: `near-cli didn't sign: ${why}`, value: null };
  }
  return readSendTx(await rpc("send_tx", { signed_tx_base64: signed, wait_until: "FINAL" }));
}

const must = (a: NearAnswer, what: string): NearAnswer => {
  if (a.outcome !== "ok") stop(`${what}: ${a.outcome === "failed" || a.outcome === "refused" ? `NEAR said ${a.error}` : a.error}${a.tx ? ` (${explorerTxUrl(NETWORK, a.tx)})` : ""}. Nothing after it ran.`);
  return a;
};

// ---------- GitHub ----------

/** GitHub allows 60 unsigned reads an hour, and each read of a pull request is three. */
const github$ = (input: string | URL | Request, init?: RequestInit) =>
  fetch(input, GITHUB_TOKEN ? { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${GITHUB_TOKEN}` } } : init);
const settled = (p: PullEvidence) => requiredChecks.every((name) => p.runs.some((r) => r.name === name && r.status === "completed"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- the run ----------

const ask = createInterface({ input: process.stdin, output: process.stdout });
const runId = `job-live-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")}`;
say(`# Paid item run ${runId}`);
say(`Contract ${CONTRACT} on ${NETWORK}, owner ${OWNER}, agent's account ${PAYEE}, GitHub ${github} in ${repo}`);
if (!APP_KEY) say("No APP_KEY: a dry run. It reads NEAR and answers the bids, then stops before signing anything.");

// 1. The wallet, as the app reads it before answering a bid.
const wallet = await view<WalletCaps & { balance: string; paused: boolean } | null>("get_wallet", { owner: OWNER });
if (!wallet) stop(`${OWNER} has no agent wallet on ${CONTRACT}.`);
const payees = (await view<{ account: string; label: string }[]>("get_payees", { owner: OWNER })).map((p) => ({ name: p.label, account: p.account }));
const snapshot = agentWallet(wallet, payees, Date.now())!;
say(`\n== The wallet\nBalance ${formatUsdc(BigInt(wallet!.balance))} USDC, per payment up to ${formatUsdc(BigInt(snapshot.perPaymentCap))}, ${formatUsdc(BigInt(snapshot.leftToday))} left today${wallet!.paused ? ", PAUSED" : ""}`);
say(`Payees: ${payees.map((p) => `${p.account} ("${p.name}")`).join(", ") || "none"}`);
if (wallet!.paused) stop("Payments are paused; unpause them in your wallet first.");
if (!payees.some((p) => p.account === PAYEE)) stop(`${PAYEE} isn't on ${OWNER}'s payee list, so every bid would be refused.`);
if (BigInt(wallet!.balance) < most) {
  const short = `The wallet holds less than --most (${formatUsdc(most)} USDC). Deposit testnet USDC first.`;
  if (APP_KEY) stop(short);
  say(`${short} (A dry run carries on.)`);
}

// 2. The meeting whose proof the escrow will point to.
const meetingId = meetingFlag ?? String(Math.floor(Date.now() / 1000));
const existing = await view<{ proof_hash: string } | null>("get_proof", { owner: OWNER, meeting_id: meetingId });
if (meetingFlag && !existing) stop(`${OWNER} has no proof recorded for meeting ${meetingFlag}.`);

// 3. The offer and two bids, answered by the app's rules.
const offer: JobOffer = { meetingId, itemId: "a1", task: flag("task") ?? `Paid item run ${runId}: a small change to ${repo}`, repo, requiredChecks, target, ceiling: most };
say(`\n== The offer\n"${offer.task}" in ${repo}, checks: ${requiredChecks.join(", ")}. Budget ${formatUsdc(target)}, most ${formatUsdc(most)} USDC (agents never see either).`);
const problem = offerProblem(offer);
if (problem) stop(problem);
const cents = (n: bigint) => (n / 10_000n) * 10_000n;
const rounds: JobRound[] = [];
for (const amount of [cents((most * 12n) / 10n), cents((target + most) / 2n)]) {
  const bid = { agent: "job-live", payee: PAYEE, github, amount };
  const reply = answerBid(offer, snapshot, rounds, bid);
  rounds.push({ bid, reply });
  say(`bid (typed by this script) ${formatUsdc(amount)} USDC → ${reply.kind}${reply.kind === "walk-away" ? "" : ` at ${formatUsdc(reply.amount)}`}: ${reply.reason}`);
  if (reply.kind !== "counter") break;
}
const deal = rounds[rounds.length - 1];
if (deal.reply.kind !== "accept") stop("No bid was accepted, so there's nothing to hold. Try a higher --most.");
const price = deal.bid.amount;

if (!APP_KEY) {
  say(`\nWith APP_KEY it would now ${existing ? "" : "record a stand-in proof for meeting " + meetingId + ", then "}hold ${formatUsdc(price)} USDC in escrow for ${PAYEE}, have ${PAYEE} confirm the terms, and wait for the pull request.`);
  ask.close();
  process.exit(0);
}

// 4. The proof. A real meeting's, or a stand-in that says what it is.
let proofHash: string = existing?.proof_hash ?? "";
if (!proofHash) {
  proofHash = sha256Hex(`aftercall-job-live-v1:${runId}:${meetingId}`);
  const a = must(await call("record_proof", { meeting_id: meetingId, proof_hash: proofHash, model: "none: job:live stand-in" }, "app"), "record_proof");
  say(`\n== A stand-in proof\nNo meeting was given, so meeting ${meetingId} has a stand-in proof: sha256 of the run id, not of any notes. ${explorerTxUrl(NETWORK, a.tx!)}`);
  row(`A stand-in proof for meeting ${meetingId} (\`record_proof\`), since no meeting was given`, "recorded", a.tx);
}

// 5. The price held in escrow, with a condition, so confirming alone never pays it.
const terms = jobTerms(offer, deal, { network: NETWORK, contract: CONTRACT, owner: OWNER, proofHash, salt: newDealSalt(), attempt: Math.floor(Date.now() / 1000) });
const held = must(await call("open_escrow", openJobArgs(terms), "app"), "open_escrow");
const heldState = (held.value as { state?: string } | null)?.state;
say(`\n== Held\n${formatUsdc(price)} USDC in escrow ${terms.escrowId}: ${heldState}. Terms sha256 ${jobTermsHash(terms)}. ${explorerTxUrl(NETWORK, held.tx!)}`);
row(`${formatUsdc(price)} USDC held for the work (\`open_escrow\`, with a condition)`, heldState ?? "?", held.tx);
if (heldState !== "open") stop(`The escrow is ${heldState}, not open: it went over a cap and waits for your wallet. Approve or cancel it there.`);

// 6. The agent checks the escrow against the terms, then confirms them from its own account.
const before = await view<EscrowView | null>("get_escrow", { owner: OWNER, escrow_id: terms.escrowId });
say("\n== The agent checks the escrow on NEAR");
const agentChecks = checkJobEscrow(terms, before);
show(agentChecks);
if (!agentChecks.every((c) => c.ok)) stop("The agent wouldn't confirm: the escrow doesn't match the terms.");
const confirmed = must(await call("confirm_escrow", { owner: OWNER, escrow_id: terms.escrowId, terms_hash: jobTermsHash(terms) }, "payee", "1 yoctoNEAR"), "confirm_escrow");
say(`${PAYEE} confirmed the terms: ${JSON.stringify(confirmed.value)}. ${explorerTxUrl(NETWORK, confirmed.tx!)}`);
row(`The agent confirms these terms from ${PAYEE} (\`confirm_escrow\`)`, String(confirmed.value), confirmed.tx);

// 7. The work: a pull request opened after the confirmation, naming the escrow id.
say(`\n== The work\nOpen a pull request in ${repo} as ${github}, against its default branch, not a draft, changing nothing under .github/. Put this line in its description:\n\n  Aftercall job ${terms.escrowId}\n`);
while (!pullLink) pullLink = (await ask.question("Paste the pull request's link: ")).trim() || undefined;
let pull = await readPull(pullLink, github$);
for (let waited = 0; !settled(pull) && waited < 45 * 60_000; waited += GITHUB_TOKEN ? 30_000 : 90_000) {
  say(`Waiting for CI: ${requiredChecks.map((n) => `${n} ${pull.runs.find((r) => r.name === n)?.status ?? "not started"}`).join(", ")}`);
  await sleep(GITHUB_TOKEN ? 30_000 : 90_000);
  pull = await readPull(pullLink, github$);
}

// 8. Every release check, as the app runs them.
const escrowNow = await view<EscrowView | null>("get_escrow", { owner: OWNER, escrow_id: terms.escrowId });
const checks = releaseChecks(terms, escrowNow, pull);
say(`\n== ${pull.url} at ${pull.headSha.slice(0, 12)}`);
show(checks);
if (!checks.every((c) => c.ok)) {
  say(`\nNo release is offered. The money stays in escrow ${terms.escrowId}; cancel it from your wallet (cancel_escrow), or ask ${PAYEE} to return it (return_escrow).`);
  ask.close();
  process.exit(1);
}

// 9. Your go-ahead. Passing the checks pays nothing.
say(`\nEvery check passed. Read the change before you release: green CI doesn't prove the work is good.`);
const go = (await ask.question(`Type "release" to pay ${formatUsdc(price)} USDC to ${PAYEE}, anything else to stop: `)).trim();
ask.close();
if (go !== "release") {
  say(`Stopped. The money stays in escrow ${terms.escrowId}.`);
  process.exit(1);
}
const again = await readPull(pullLink, github$);
if (again.headSha !== pull.headSha) stop("The pull request moved since it was checked. Run the checks again before releasing.");
const released = must(await call("release_escrow", { escrow_id: terms.escrowId }, "app"), "release_escrow");
const after = await view<EscrowView | null>("get_escrow", { owner: OWNER, escrow_id: terms.escrowId });
say(`\n== Released\n${formatUsdc(price)} USDC to ${PAYEE}: ${after?.state}. ${explorerTxUrl(NETWORK, released.tx!)}`);
row(`You typed "release": ${formatUsdc(price)} USDC paid (\`release_escrow\`)`, after?.state ?? "?", released.tx);

// 10. The receipt.
const receipt = jobReceipt(terms, rounds, checks, pull, { state: after?.state ?? "open", tx: released.tx! });
say(`Receipt sha256 ${receipt.hash}, intact: ${receiptIntact(receipt)}`);

writeFileSync(
  OUT,
  [
    `# Paid item run ${runId}`,
    "",
    `Written by \`pnpm --filter @aftercall/core job:live\` (packages/core/scripts/job-live.ts): one paid action item on NEAR testnet, contract \`${CONTRACT}\`, owner \`${OWNER}\`, the agent's account \`${PAYEE}\`, its pull request ${pull.url}.`,
    "",
    "**What's real:** every transaction below, the wallet's caps and payee list as read from the contract, the pull request and its CI, and the app's code for the answers, terms, checks and receipt. **What isn't:** the two bids were typed by the script, not sent by an agent over MCP, and they were answered by core's `answerBid`; the Mac app answers in Rust against the same cases (packages/core/src/agents/bid-vectors.json).",
    existing ? "" : `**The proof** for meeting ${meetingId} is a stand-in (sha256 of the run id), recorded because no meeting was given; a real run points at a meeting's notes.`,
    "",
    "| Step | Result | Transaction |",
    "| --- | --- | --- |",
    ...rows,
    "",
    "## The receipt",
    "",
    "```json",
    JSON.stringify(receipt, null, 2),
    "```",
    "",
    "## The log",
    "",
    "```",
    ...lines,
    "```",
    "",
  ].join("\n"),
);
console.log(`\nWritten to ${OUT}`);
