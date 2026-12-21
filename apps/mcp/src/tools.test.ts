import { strict as assert } from "node:assert";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { PROJECT_OFF, WRITES_OFF, startFakeApp, type FakeApp } from "./fixture.ts";
import { bidOnActionItem, claimActionItem, completeActionItem, draftFollowUp, getMeeting, listActionItems, listMeetings, search } from "./tools.ts";
import { NO_TOKEN, NOT_RUNNING, checkId, connectApp, socketPathFor, type AppChannel } from "./store.ts";

// Every test goes through the real socket client (store.ts) to a stand-in for the app's agents socket.
// Most tests here are about the claim rules, so the stand-in starts with writes allowed;
// the read-only default has its own tests below.
const T0 = "2026-10-26T12:00:00.000Z";
let fake: FakeApp;
let app: AppChannel;
let clock = T0;
beforeEach(async () => {
  clock = T0;
  fake = await startFakeApp({ now: () => clock, allowWrites: true });
  app = connectApp({ socketPath: fake.socketPath, token: fake.token });
});
afterEach(() => fake.close());

test("list_meetings: processed meetings only, newest first, with counts", async () => {
  const r = await listMeetings(app);
  assert.deepEqual(r.meetings.map((m) => m.title), ["Team standup", "Sync with Ada"]);
  assert.deepEqual(r.projects, ["General", "Fundraise"]);
  const ada = r.meetings[1];
  assert.equal(ada.openActionItems, 2);
  assert.equal(ada.followUpsToApprove, 1);
  assert.equal(ada.duration, "12:34");
});

test("list_meetings and get_meeting: the start as an ISO time, from the recording id when an older meeting saved a label", async () => {
  const r = await listMeetings(app);
  assert.deepEqual(
    r.meetings.map((m) => [m.id, m.startedAt]),
    [
      ["1761100000", new Date(1761100000_000).toISOString()],
      ["1761000000", "2026-10-21T10:00:00.000Z"],
    ],
  );
  assert.equal((await getMeeting(app, { id: "1761100000" })).startedAt, new Date(1761100000_000).toISOString());
});

test("get_meeting: action items as you edited them, marked as edited", async () => {
  const m = await getMeeting(app, { id: "1761000000" });
  const a2 = m.actionItems.find((a) => a.itemId === "a2");
  assert.equal(a2?.text, "Share the signed term sheet");
  assert.deepEqual(a2?.edited, { at: "2026-10-21T11:00:00.000Z", fields: ["text"] });
  assert.equal(m.actionItems.find((a) => a.itemId === "a1")?.edited, undefined);
});

test("list_meetings: filters by project name or id", async () => {
  assert.deepEqual((await listMeetings(app, { project: "fundraise" })).meetings.map((m) => m.id), ["1761000000"]);
  assert.deepEqual((await listMeetings(app, { project: "fundraise-k3x" })).meetings.map((m) => m.id), ["1761000000"]);
  assert.equal((await listMeetings(app, { project: "Nope" })).total, 0);
});

test("get_meeting: notes and follow-up status, transcript only on request", async () => {
  const m = await getMeeting(app, { id: "1761000000" });
  assert.equal(m.summary, "Ada will send the term sheet; we agreed on a pilot.");
  assert.deepEqual(m.decisions, ["Run a two-week pilot with Ada's team"]);
  assert.equal(m.actionItems.length, 3);
  assert.equal("transcript" in m, false);
  const pay = m.followUps.find((f) => f.kind === "payment");
  assert.ok(pay && "amountUsdc" in pay);
  assert.equal(pay.amountUsdc, "12.50");
  assert.equal(pay.status, "paid");
  const withText = await getMeeting(app, { id: "1761000000", includeTranscript: true });
  assert.deepEqual(withText.transcript?.[1], "[10:00] Others: Please send me a recap of the pilot plan");
});

test("get_meeting: unknown and path-like ids are refused", async () => {
  await assert.rejects(getMeeting(app, { id: "1761200000" }), /No processed meeting/);
  await assert.rejects(getMeeting(app, { id: "../../etc" }), /No processed meeting/);
  assert.throws(() => checkId("../x"), /No meeting/);
});

test("search: reuses core search across meetings and projects", async () => {
  const r = await search(app, { query: "pilot" });
  assert.equal(r.decisions.length, 1);
  assert.equal(r.actionItems.length, 1);
  assert.equal(r.transcript.length, 2);
  assert.equal(r.transcript[0].kind === "transcript" && r.transcript[0].at, "00:12");
  assert.equal((await search(app, { query: "pilot", project: "General" })).meetingsMatched, 0);
});

test("list_action_items: open, unclaimed items; filter by owner and project", async () => {
  assert.deepEqual((await listActionItems(app)).items.map((i) => i.text), [
    "Write the release notes",
    "Ship the API fix",
    "Send Ada the pilot plan",
    "Share the signed term sheet",
  ]);
  assert.deepEqual((await listActionItems(app, { owner: "you" })).items.map((i) => `${i.meetingId}/${i.itemId}`), ["1761100000/a2", "1761000000/a1"]);
  assert.equal((await listActionItems(app, { project: "General" })).total, 2);
  assert.equal((await listActionItems(app, { includeDone: true })).total, 5);
});

test("claim then complete: the app records it, visible to the next read", async () => {
  await claimActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Claude Code" });
  let item = fake.notes("1761000000").meeting.actionItems[0];
  assert.deepEqual(item.claimed, { agent: "Claude Code", at: T0 });
  assert.equal(item.done, false);
  // Claimed items drop out of the default list.
  assert.deepEqual((await listActionItems(app, { owner: "you", project: "Fundraise" })).items, []);
  assert.equal((await listActionItems(app, { owner: "you", project: "Fundraise", includeClaimed: true })).total, 1);

  // Claiming again as the same agent is harmless; another agent is refused, with the app's reason.
  await claimActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Claude Code" });
  await assert.rejects(claimActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Codex" }), /Already claimed by Claude Code/);
  await assert.rejects(completeActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Codex" }), /Claimed by Claude Code/);

  clock = "2026-10-26T12:05:00.000Z";
  const r = await completeActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Claude Code", note: "Sent the plan as a doc" });
  assert.equal(r.item.done, true);
  item = fake.notes("1761000000").meeting.actionItems[0];
  assert.deepEqual(item.completed, { agent: "Claude Code", at: clock, note: "Sent the plan as a doc" });
  await assert.rejects(claimActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Claude Code" }), /already done/);
  assert.equal((await getMeeting(app, { id: "1761000000" })).actionItems[0].completed?.agent, "Claude Code");
});

test("complete with a link to the work: kept as given, and only a plain web link", async () => {
  await claimActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code" });
  await assert.rejects(
    completeActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code", link: "javascript:alert(1)" }),
    /plain http or https URL/,
  );
  assert.equal(fake.notes("1761100000").meeting.actionItems[1].done, false, "a refused link completes nothing");
  const r = await completeActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code", note: "Fixed the timeout", link: "https://github.com/acme/api/pull/42" });
  assert.deepEqual(r.item.completed, { agent: "Claude Code", at: T0, note: "Fixed the timeout", link: "https://github.com/acme/api/pull/42" });
  const seen = (await getMeeting(app, { id: "1761100000" })).actionItems[1].completed;
  assert.equal(seen?.link, "https://github.com/acme/api/pull/42");
});

test("draft_follow_up: a recap lands as proposed by the agent, with its reason and no quote", async () => {
  const r = await draftFollowUp(app, { meetingId: "1761100000", agent: "Codex", kind: "email", to: "olamide@client.test", toName: "Olamide", reason: "Olamide asked for the staging DNS once it was up" });
  assert.equal(r.waitsForApproval, true);
  assert.deepEqual(r.followUp, {
    id: "agent-1",
    kind: "email",
    status: "proposed",
    quote: null,
    proposedBy: { agent: "Codex", at: T0, reason: "Olamide asked for the staging DNS once it was up" },
    doneAt: undefined,
    error: undefined,
    toName: "Olamide",
    subject: "Team standup",
  });
  const saved = fake.notes("1761100000").meeting.followUps[0];
  assert.equal(saved.evidence, undefined, "nothing from the call backs it");
  assert.equal((await listMeetings(app)).meetings[0].followUpsToApprove, 1);
  await assert.rejects(draftFollowUp(app, { meetingId: "1761100000", agent: "Codex", kind: "email", to: "Ada <ada@example.com>", reason: "x" }), /plain email address/);
  await assert.rejects(draftFollowUp(app, { meetingId: "1761100000", agent: "Codex", kind: "email", to: "ada@example.com", reason: "  " }), /reason/);
});

test("draft_follow_up: a payment only to a listed payee, within the caps", async () => {
  const pay = (payee: string, amount: string) => draftFollowUp(app, { meetingId: "1761000000", agent: "Claude Code", kind: "payment", payee, amount, reason: "The deposit agreed in the call" });
  await assert.rejects(pay("eve.testnet", "1"), /payees already on the user's list/);
  await assert.rejects(pay("Designer", "60"), /per-payment cap/);
  await assert.rejects(pay("Designer", "30.01"), /still pay today/);
  const r = await pay("designer.testnet", "12.5");
  assert.ok("amountUsdc" in r.followUp);
  assert.equal(r.followUp.amountUsdc, "12.50");
  assert.equal(r.followUp.payeeName, "Designer");
  assert.equal(r.followUp.proposedBy?.agent, "Claude Code");
  assert.equal(r.followUp.status, "proposed", "it waits for the user; nothing is paid");
});

test("draft_follow_up: at most 5 wait in a meeting, and 20 in all, dismissed ones included", async () => {
  const draft = () => draftFollowUp(app, { meetingId: "1761100000", agent: "Codex", kind: "email", to: "olamide@client.test", reason: "Olamide asked for the notes" });
  for (let i = 0; i < 5; i++) await draft();
  await assert.rejects(draft(), /5 proposals from agents already wait/);
  // Dismissing makes room to wait, but a dismissed one still counts toward the 20.
  for (let n = 1; n <= 15; n++) {
    fake.dismiss("1761100000", `agent-${n}`);
    await draft();
  }
  assert.equal(fake.notes("1761100000").meeting.followUps.length, 20);
  fake.dismiss("1761100000", "agent-16");
  await assert.rejects(draft(), /proposed 20 follow-ups in this meeting/);
  assert.equal(fake.notes("1761100000").meeting.followUps.length, 20, "nothing more is kept");
});

test("read-only by default: reads work, claim and complete are refused by name, nothing changes", async () => {
  await fake.close();
  fake = await startFakeApp({ now: () => clock });
  app = connectApp({ socketPath: fake.socketPath, token: fake.token });

  assert.equal((await listMeetings(app)).total, 2);
  const list = await listActionItems(app);
  assert.equal(list.canClaim, false);
  assert.match(list.note ?? "", /read only/);
  await assert.rejects(claimActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code" }), (e: Error) => e.message === WRITES_OFF);
  await assert.rejects(completeActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code" }), /Coding agents in Aftercall's sidebar/);
  await assert.rejects(draftFollowUp(app, { meetingId: "1761100000", agent: "Codex", kind: "email", to: "ada@example.com", reason: "x" }), (e: Error) => e.message === WRITES_OFF);
  assert.equal(fake.notes("1761100000").meeting.followUps.length, 0);
  const item = fake.notes("1761100000").meeting.actionItems[1];
  assert.equal(item.claimed, undefined);
  assert.equal(item.done, false);

  // The user turns the switch on: the same call now goes through.
  fake.setAllowWrites(true);
  assert.equal((await listActionItems(app)).canClaim, true);
  assert.equal("note" in (await listActionItems(app)), false);
  await claimActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code" });
  assert.equal(fake.notes("1761100000").meeting.actionItems[1].claimed?.agent, "Claude Code");
  // And off again: refused again, the claim already made stays.
  fake.setAllowWrites(false);
  await assert.rejects(completeActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Claude Code" }), (e: Error) => e.message === WRITES_OFF);
  assert.equal(fake.notes("1761100000").meeting.actionItems[1].done, false);
});

test("only the projects the user chose: others are neither listed nor reachable, and the refusal names no project", async () => {
  fake.setProjects(["general"]);
  assert.deepEqual((await listMeetings(app)).meetings.map((m) => m.title), ["Team standup"]);
  assert.deepEqual((await listMeetings(app)).projects, ["General"]);
  assert.equal((await search(app, { query: "pilot" })).meetingsMatched, 0);
  const list = await listActionItems(app, { includeDone: true });
  assert.deepEqual([...new Set(list.items.map((i) => i.project))], ["General"]);
  assert.match(list.someProjectsOnly ?? "", /only some projects/);
  for (const call of [
    getMeeting(app, { id: "1761000000" }),
    claimActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Codex" }),
    completeActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "Codex" }),
    draftFollowUp(app, { meetingId: "1761000000", agent: "Codex", kind: "email", to: "ada@example.com", reason: "x" }),
  ]) {
    await assert.rejects(call, (e: Error) => e.message === PROJECT_OFF && !/Fundraise/.test(e.message));
  }
  assert.equal(fake.notes("1761000000").meeting.actionItems[0].claimed, undefined);
  // Every project again (as settings from before the choice read).
  fake.setProjects(null);
  assert.equal((await listMeetings(app)).total, 2);
  assert.equal("someProjectsOnly" in (await listActionItems(app)), false);
});

test("an app from before the write switch still lists action items", async () => {
  // Such an app answers "Unknown request" to the access lookup.
  const older: AppChannel = (op, args) => (op === "access" ? Promise.reject(new Error("Unknown request")) : app(op, args));
  const list = await listActionItems(older);
  assert.ok(list.total > 0);
  assert.equal(list.canClaim, null);
  assert.match(list.note ?? "", /didn't say/);
});

test("bad input: unknown item, missing agent name, unprocessed meeting", async () => {
  await assert.rejects(claimActionItem(app, { meetingId: "1761000000", itemId: "zz", agent: "Codex" }), /No action item "zz"/);
  await assert.rejects(claimActionItem(app, { meetingId: "1761000000", itemId: "a1", agent: "  " }), /agent name/);
  await assert.rejects(claimActionItem(app, { meetingId: "1761200000", itemId: "a1", agent: "Codex" }), /No processed meeting/);
});

test("concurrent claims of one item: exactly one agent wins", async () => {
  const agents = ["A", "B", "C", "D", "E", "F"];
  const results = await Promise.allSettled(agents.map((agent) => claimActionItem(app, { meetingId: "1761100000", itemId: "a1", agent })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.ok(agents.includes(fake.notes("1761100000").meeting.actionItems[0].claimed!.agent));
});

test("a wrong token is refused and nothing changes", async () => {
  const stranger = connectApp({ socketPath: fake.socketPath, token: "0".repeat(64) });
  await assert.rejects(listMeetings(stranger), /refused the token/);
  await assert.rejects(claimActionItem(stranger, { meetingId: "1761000000", itemId: "a1", agent: "Codex" }), /refused the token/);
  assert.equal(fake.notes("1761000000").meeting.actionItems[0].claimed, undefined);
});

test("app closed or agents off: every tool says to open Aftercall", async () => {
  // No socket at all: the default path under a data dir that has none.
  const off = connectApp({ socketPath: socketPathFor(join(fake.dataDir, "nowhere")), token: fake.token });
  await assert.rejects(listMeetings(off), (e: Error) => e.message === NOT_RUNNING);
  await assert.rejects(claimActionItem(off, { meetingId: "1761000000", itemId: "a1", agent: "Codex" }), /Open Aftercall and turn on Coding agents/);
  // A plain file where the socket would be.
  const file = join(fake.dataDir, "not-a-socket");
  await writeFile(file, "");
  await assert.rejects(listMeetings(connectApp({ socketPath: file, token: fake.token })), /Open Aftercall/);
});

test("an app that hangs up without answering gives the same clear error", async () => {
  const path = join(fake.dataDir, "hangup.sock");
  const hangUp = createServer((sock) => sock.destroy());
  await new Promise<void>((r) => hangUp.listen(path, r));
  await assert.rejects(listMeetings(connectApp({ socketPath: path, token: fake.token })), /Open Aftercall/);
  await new Promise<void>((r) => hangUp.close(() => r()));
});

test("no token configured: a clear setup error, without connecting", async () => {
  await assert.rejects(listMeetings(connectApp({ socketPath: fake.socketPath, token: undefined })), (e: Error) => e.message === NO_TOKEN);
  await assert.rejects(listMeetings(connectApp({ socketPath: fake.socketPath, token: "" })), /AFTERCALL_TOKEN/);
});

test("your notes never reach an agent, whatever the tool", async () => {
  // The app's socket strips them too (agents.rs); this holds even if it didn't.
  const outputs = [
    await listMeetings(app),
    await getMeeting(app, { id: "1761000000", includeTranscript: true }),
    await search(app, { query: "pricing" }),
    await search(app, { query: "pilot" }),
    await listActionItems(app, { includeDone: true, includeClaimed: true }),
  ];
  for (const out of outputs) {
    const text = JSON.stringify(out);
    assert.doesNotMatch(text, /unsure about pricing|Push for the pilot/);
    assert.doesNotMatch(text, /yourNotes|5a5a5a/);
  }
  assert.equal((await search(app, { query: "unsure about pricing" })).meetingsMatched, 0, "search doesn't look inside them either");
});

test("bid_on_action_item: countered once, then accepted, claiming the item; agents never see the budget", async () => {
  const bid = (amount: string) => bidOnActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Fixer", payee: "designer.testnet", github: "fixer-bot", amount });
  const first = await bid("12");
  assert.deepEqual([first.reply, first.amountUsdc], ["counter", "5.00"]);
  const second = await bid("7");
  assert.equal(second.reply, "accept");
  await assert.rejects(bid("6"), /another agent|final answer/);
  const item = (await getMeeting(app, { id: "1761100000" })).actionItems.find((a) => a.itemId === "a2")!;
  assert.equal(item.claimed?.agent, "Fixer");
  assert.deepEqual(item.paid, { task: "Ship the API fix", repo: "moonbeam/web", requiredChecks: ["test"], paid: false });
  const listed = JSON.stringify(await listActionItems(app, { includeClaimed: true }));
  assert.ok(!listed.includes("8000000") && !listed.includes("ceiling") && !listed.includes("rounds"), listed);
  // The app keeps the bids.
  assert.equal(fake.notes("1761100000").meeting.actionItems.find((a) => a.id === "a2")!.paid!.rounds!.length, 2);
});

test("bid_on_action_item: refused on an item that isn't paid work, from an unlisted account, or while agents only read", async () => {
  await assert.rejects(bidOnActionItem(app, { meetingId: "1761100000", itemId: "a1", agent: "Fixer", payee: "designer.testnet", github: "fixer-bot", amount: "1" }), /isn't offered as paid work/);
  const away = await bidOnActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Fixer", payee: "drain.testnet", github: "fixer-bot", amount: "1" });
  assert.equal(away.reply, "walk-away");
  fake.setAllowWrites(false);
  await assert.rejects(bidOnActionItem(app, { meetingId: "1761100000", itemId: "a2", agent: "Other", payee: "designer.testnet", github: "o", amount: "1" }), new RegExp(WRITES_OFF.slice(0, 30)));
});
