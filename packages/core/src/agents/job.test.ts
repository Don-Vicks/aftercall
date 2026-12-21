import assert from "node:assert/strict";
import { test } from "node:test";
import type { EscrowView } from "../followups/deal.ts";
import { NETWORK_CONFIG } from "../network.ts";
import { acceptedRound, answerBid, checkJobEscrow, offerOf, paidStatus, roundOf, storeOffer, jobReceipt, jobTerms, jobTermsHash, offerProblem, openJobArgs, receiptIntact, releaseChecks, type JobBid, type JobOffer, type JobRound } from "./job.ts";
import { jobsNamed, pullChecks, readPull, type PullEvidence } from "./pull.ts";

const usdc = (n: number) => BigInt(Math.round(n * 1e6));
const offer: JobOffer = { meetingId: "1700000000", itemId: "a1", task: "Fix the flaky test", repo: "moonbeam/web", requiredChecks: ["test"], target: usdc(5), ceiling: usdc(8) };
const wallet = { payees: [{ name: "Fixer", account: "fixer.testnet" }], perPaymentCap: usdc(10).toString(), leftToday: usdc(20).toString() };
const bid = (amount: number, more: Partial<JobBid> = {}): JobBid => ({ agent: "Fixer", payee: "fixer.testnet", github: "fixer-bot", amount: usdc(amount), ...more });
const play = (first: JobBid, w = wallet): JobRound => ({ bid: first, reply: answerBid(offer, w, [], first) });

const CONFIRMED_MS = Date.parse("2026-12-15T10:00:00Z");
const round: JobRound = { bid: bid(5), reply: answerBid(offer, wallet, [], bid(5)) };
const terms = jobTerms(offer, round, { network: "testnet", contract: NETWORK_CONFIG.testnet.agentWallet!, owner: "owner.testnet", proofHash: "ab".repeat(32), salt: "0f".repeat(16) });
const escrow = (more: Partial<EscrowView> = {}): EscrowView => ({
  payee: terms.payee,
  amount: terms.amount,
  proof: { meeting_id: terms.meetingId, proof_hash: terms.proofHash },
  terms_hash: jobTermsHash(terms),
  has_condition: true,
  state: "confirmed",
  day: 1,
  opened_at: "1",
  confirmed_at: (BigInt(CONFIRMED_MS) * 1_000_000n).toString(),
  ...more,
});
const pull = (more: Partial<PullEvidence> = {}): PullEvidence => ({
  url: "https://github.com/moonbeam/web/pull/7",
  repo: "moonbeam/web",
  author: "fixer-bot",
  createdAt: "2026-12-15T11:00:00Z",
  state: "open",
  draft: false,
  jobs: [terms.escrowId],
  base: "main",
  defaultBranch: "main",
  headSha: "c".repeat(40),
  files: ["src/a.ts"],
  complete: true,
  runs: [{ name: "test", app: "github-actions", status: "completed", conclusion: "success" }],
  ...more,
});
const failing = (checks: { label: string; ok: boolean }[]) => checks.filter((c) => !c.ok).map((c) => c.label);

test("a bid within the target is taken at its own price", () => {
  assert.deepEqual(play(bid(4)).reply, { kind: "accept", amount: usdc(4), reason: "4.00 USDC is within the budget for this item." });
});

test("a higher bid is countered once, then accepted or refused", () => {
  const first = play(bid(12));
  assert.equal(first.reply.kind, "counter");
  assert.equal(first.reply.kind === "counter" && first.reply.amount, usdc(5));
  assert.equal(answerBid(offer, wallet, [first], bid(7)).kind, "accept");
  const second = { bid: bid(9), reply: answerBid(offer, wallet, [first], bid(9)) };
  assert.equal(second.reply.kind, "walk-away");
  assert.throws(() => answerBid(offer, wallet, [first, second], bid(1)), /already answered/);
});

test("no answer gives the owner's ceiling or caps away", () => {
  const first = play(bid(12));
  for (const r of [first.reply, answerBid(offer, wallet, [first], bid(9)), answerBid(offer, wallet, [first], bid(7))]) assert.doesNotMatch(r.reason, /8\.00|10\.00|20\.00/);
});

test("the caps bound what is agreed, below the owner's own ceiling", () => {
  const tight = { ...wallet, leftToday: usdc(6).toString() };
  const first = play(bid(12), tight);
  assert.equal(answerBid(offer, tight, [first], bid(7)).kind, "walk-away");
  assert.equal(answerBid(offer, tight, [first], bid(6)).kind, "accept");
  assert.equal(play(bid(1), { ...wallet, perPaymentCap: "0" }).reply.kind, "walk-away");
});

test("an unlisted account, a switched account or a raised second bid is refused", () => {
  assert.equal(play(bid(1, { payee: "drain.testnet" })).reply.kind, "walk-away");
  const first = play(bid(12));
  assert.equal(answerBid(offer, wallet, [first], bid(5, { github: "someone-else" })).kind, "walk-away");
  assert.equal(answerBid(offer, wallet, [first], bid(13)).kind, "walk-away");
  assert.equal(play(bid(0)).reply.kind, "walk-away");
});

test("an offer needs a check, a repository and a ceiling at or over the target", () => {
  assert.equal(offerProblem(offer), null);
  assert.match(offerProblem({ ...offer, requiredChecks: [] })!, /CI check/);
  assert.match(offerProblem({ ...offer, repo: "../x" })!, /owner\/name/);
  assert.match(offerProblem({ ...offer, ceiling: usdc(1) })!, /at least your target/);
});

test("the terms' hash covers every field, and the escrow always waits for the work", () => {
  const base = jobTermsHash(terms);
  for (const k of Object.keys(terms) as (keyof typeof terms)[]) {
    if (k === "v") continue;
    const changed = { ...terms, [k]: k === "requiredChecks" ? ["other"] : `${terms[k]}x` } as typeof terms;
    assert.notEqual(jobTermsHash(changed), base, k);
  }
  assert.equal(openJobArgs(terms).has_condition, true);
  assert.equal(openJobArgs(terms).terms_hash, base);
  assert.throws(() => jobTerms(offer, play(bid(12)), { ...terms, salt: terms.salt }), /Only an accepted bid/);
});

test("an agent sees an escrow that isn't what was agreed", () => {
  assert.deepEqual(failing(checkJobEscrow(terms, escrow({ state: "open" }))), []);
  assert.deepEqual(failing(checkJobEscrow(terms, escrow({ amount: "1" }))), ["Amount"]);
  assert.deepEqual(failing(checkJobEscrow(terms, escrow({ has_condition: false }))), ["Waits for the work"]);
  assert.deepEqual(failing(checkJobEscrow({ ...terms, contract: "fake.testnet" }, escrow())), ["Aftercall's contract", "These exact terms"]);
  assert.deepEqual(failing(checkJobEscrow(terms, null)), ["Held on NEAR"]);
});

test("release is offered only for confirmed terms and the agent's own new, green pull request", () => {
  assert.deepEqual(failing(releaseChecks(terms, escrow(), pull())), []);
  assert.deepEqual(failing(releaseChecks(terms, escrow({ state: "open", confirmed_at: "0" }), pull())), ["Confirmed by the agent", "New work"]);
  assert.deepEqual(failing(releaseChecks(terms, escrow(), pull({ createdAt: "2026-12-15T09:00:00Z" }))), ["New work"]);
  assert.deepEqual(failing(releaseChecks(terms, escrow(), pull({ author: "someone" }))), ["Opened by the agent"]);
});

test("one pull request can't be paid for two jobs", () => {
  const other = "1700000000:job:a2:1";
  assert.deepEqual(failing(releaseChecks(terms, escrow(), pull({ jobs: [terms.escrowId, other] }))), ["For this job only"]);
  assert.deepEqual(failing(releaseChecks(terms, escrow(), pull({ jobs: [other] }))), ["For this job only"]);
  assert.deepEqual(failing(releaseChecks(terms, escrow(), pull({ jobs: [] }))), ["For this job only"]);
  assert.deepEqual(jobsNamed(`Aftercall job ${terms.escrowId}. Also ${terms.escrowId}, ${other}`), [terms.escrowId, other]);
  assert.deepEqual(jobsNamed("No job here"), []);
});

test("a pull request that edits CI, failed, or faked its check doesn't pass", () => {
  const rules = { job: terms.escrowId, repo: "moonbeam/web", github: "fixer-bot", requiredChecks: ["test"], notBefore: CONFIRMED_MS };
  const run = pull().runs[0];
  assert.deepEqual(failing(pullChecks(pull({ files: [".github/workflows/ci.yml"] }), rules)), ["Leaves CI alone"]);
  assert.deepEqual(failing(pullChecks(pull({ runs: [] }), rules)), ["CI: test"]);
  assert.deepEqual(failing(pullChecks(pull({ runs: [{ ...run, conclusion: "skipped" }] }), rules)), ["CI: test"]);
  assert.deepEqual(failing(pullChecks(pull({ runs: [run, { ...run, conclusion: "failure" }] }), rules)), ["CI: test"]);
  assert.deepEqual(failing(pullChecks(pull({ runs: [{ ...run, app: "other-app" }] }), rules)), ["CI: test"]);
  assert.deepEqual(failing(pullChecks(pull({ draft: true }), rules)), ["Ready to merge or merged"]);
  assert.deepEqual(failing(pullChecks(pull({ complete: false }), rules)), ["Read in full"]);
});

test("a pull request is read from GitHub, and a long one is marked as not read in full", async () => {
  const asked: string[] = [];
  const api = (changed: number) =>
    (async (u: string) => {
      asked.push(String(u));
      const body = String(u).includes("/files")
        ? [{ filename: "docs/ci.yml", previous_filename: ".github/workflows/ci.yml" }]
        : String(u).includes("/check-runs")
          ? { total_count: 1, check_runs: [{ name: "test", status: "completed", conclusion: "success", app: { slug: "github-actions" } }] }
          : { html_url: "https://github.com/moonbeam/web/pull/7", user: { login: "fixer-bot" }, created_at: "2026-12-15T11:00:00Z", body: `Aftercall job ${terms.escrowId}`, state: "closed", merged_at: "2026-12-15T12:00:00Z", changed_files: changed, base: { ref: "main", repo: { full_name: "moonbeam/web", default_branch: "main" } }, head: { sha: "c".repeat(40) } };
      return new Response(JSON.stringify(body));
    }) as typeof fetch;
  const p = await readPull("https://github.com/moonbeam/web/pull/7", api(1));
  assert.equal(p.state, "merged");
  assert.deepEqual(p.jobs, [terms.escrowId]);
  assert.equal(p.complete, true);
  assert.ok(p.files.includes(".github/workflows/ci.yml"));
  assert.ok(asked.every((u) => u.startsWith("https://api.github.com/repos/moonbeam/web/")));
  assert.equal((await readPull("https://github.com/moonbeam/web/pull/7", api(150))).complete, false);
  await assert.rejects(readPull("https://github.com.evil.test/a/b/pull/7"), /isn't a GitHub pull request/);
  await assert.rejects(readPull("https://github.com/moonbeam/web/pull/7", (async () => new Response("", { status: 403 })) as typeof fetch), /403/);
});

test("a receipt needs passed checks and a release, and shows tampering", () => {
  const checks = releaseChecks(terms, escrow(), pull());
  const r = jobReceipt(terms, [round], checks, pull(), { state: "released", tx: "Tx1" });
  assert.equal(receiptIntact(r), true);
  assert.equal(receiptIntact(JSON.parse(JSON.stringify(r))), true);
  assert.equal(receiptIntact({ ...r, releasedTx: "Tx2" }), false);
  assert.throws(() => jobReceipt(terms, [round], checks, pull(), { state: "confirmed", tx: "Tx1" }), /wasn't released/);
  assert.throws(() => jobReceipt(terms, [round], releaseChecks(terms, escrow(), pull({ runs: [] })), pull(), { state: "released", tx: "Tx1" }), /CI: test/);
});

test("the shared bid cases give the answers the Mac app's Rust gives too", async () => {
  const { readFile } = await import("node:fs/promises");
  const v = JSON.parse(await readFile(new URL("./bid-vectors.json", import.meta.url), "utf8"));
  for (const c of v.cases) {
    const o = { ...offer, target: BigInt(c.offer?.target ?? v.offer.target), ceiling: BigInt(c.offer?.ceiling ?? v.offer.ceiling) };
    const w = { ...v.wallet, ...c.wallet };
    const rounds: JobRound[] = [];
    c.bids.forEach(([amount, payee, github]: string[], i: number) => {
      const b = { agent: "Fixer", payee: payee ?? "fixer.testnet", github: github ?? "fixer-bot", amount: BigInt(amount) };
      const reply = answerBid(o, w, rounds, b);
      const [kind, value, reason] = c.replies[i];
      assert.deepEqual(reply, kind === "walk-away" ? { kind, reason } : { kind, amount: BigInt(value), reason }, `${c.name}, bid ${i + 1}`);
      rounds.push({ bid: b, reply });
    });
  }
});

test("stored offers and rounds read back as the rules take them", () => {
  const s = storeOffer(offer, "2026-12-21T10:00:00Z");
  assert.deepEqual(offerOf(offer.meetingId, offer.itemId, s), offer);
  assert.equal(s.ceiling, "8000000");
  const stored = { agent: "Fixer", payee: "fixer.testnet", github: "fixer-bot", amount: "7000000", reply: { kind: "accept" as const, amount: "7000000", reason: "ok" }, at: "t" };
  assert.deepEqual(roundOf(stored), { bid: bid(7), reply: { kind: "accept", amount: usdc(7), reason: "ok" } });
  assert.equal(acceptedRound([{ ...stored, reply: { kind: "counter", amount: "5000000", reason: "" } }, stored]), stored);
  assert.equal(paidStatus({ rounds: [stored] }), "Agreed with Fixer at 7.00 USDC · hold it in escrow to start");
  assert.equal(paidStatus({}), "Offered as paid work · no bids yet");
  assert.equal(paidStatus({ rounds: [stored], escrow: { state: "open" } }), "7.00 USDC held · waiting for Fixer to confirm the terms");
});
