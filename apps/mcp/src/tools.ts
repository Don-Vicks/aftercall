import { formatClock, formatUsdc, jobTermsHash, meetingIso, search as searchMeetings, type ActionItem, type FollowUp, type Meeting } from "@aftercall/core";
import { bidItem, claimItem, completeItem, draftItem, readAccess, readMeetings, readNotes, readProjects, type AppChannel, type BidArgs, type DraftArgs, type StoredMeeting } from "./store.ts";

/**
 * The tools behind the MCP server, as plain functions over the channel to the app
 * (store.ts), so they can be tested without an MCP transport. Everything here reads,
 * except claiming and completing an action item, which the app does on that one item,
 * and proposing a follow-up, which waits for the user; both only when the user has allowed it.
 */

const norm = (s: string) => s.trim().toLowerCase();

/** Accepts a project's name or id. */
async function projectMatcher(app: AppChannel, project?: string): Promise<(m: Meeting) => boolean> {
  if (!project) return () => true;
  const wanted = norm(project);
  const byId = (await readProjects(app)).find((p) => norm(p.id) === wanted);
  const name = norm(byId?.name ?? project);
  return (m) => norm(m.project) === name;
}

const isOpen = (a: ActionItem) => !a.done;

export async function listMeetings(app: AppChannel, args: { project?: string; limit?: number } = {}) {
  const inProject = await projectMatcher(app, args.project);
  const all = (await readMeetings(app)).filter((s) => inProject(s.notes.meeting));
  return {
    projects: (await readProjects(app)).map((p) => p.name),
    meetings: all.slice(0, args.limit ?? 50).map(({ id, notes }) => {
      const m = notes.meeting;
      return {
        id,
        title: m.title,
        project: m.project,
        startedAt: meetingIso({ ...m, id }) ?? m.startedAt,
        duration: formatClock(m.durationSec),
        openActionItems: m.actionItems.filter(isOpen).length,
        followUpsToApprove: m.followUps.filter((f) => f.status === "proposed").length,
        proofOnNear: !!notes.onChain,
      };
    }),
    total: all.length,
  };
}

/** `{ "$bigint": "…" }` (how the app stores USDC amounts) or a bigint, as "12.50". */
function usdc(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return formatUsdc(value);
  if (typeof value === "object" && "$bigint" in value) return formatUsdc(BigInt(String((value as { $bigint: string }).$bigint)));
  return null;
}

function followUpView(f: FollowUp) {
  const base = {
    id: f.id,
    kind: f.kind,
    status: f.status,
    /** The words from the call behind it; null for one an agent proposed. */
    quote: f.evidence?.quote ?? null,
    ...(f.proposedBy ? { proposedBy: f.proposedBy } : {}),
    doneAt: f.doneAt,
    error: f.error,
  };
  return f.kind === "email"
    ? { ...base, toName: f.toName, subject: f.subject }
    : { ...base, payeeName: f.payeeName, amountUsdc: usdc(f.amount), heard: f.heard, payeeListed: f.payeeListed };
}

function itemView(meetingId: string, m: Meeting, a: ActionItem) {
  return {
    meetingId,
    meeting: m.title,
    project: m.project,
    itemId: a.id,
    text: a.text,
    owner: a.owner,
    due: a.due,
    done: a.done,
    claimed: a.claimed,
    completed: a.completed,
    /** Set when the person changed the item after the notes were signed. */
    edited: a.edited,
    ...(a.paid ? { paid: paidView(a.paid) } : {}),
  };
}

/**
 * An item offered as paid work, as an agent may see it. The app never sends the owner's
 * target, most or anyone's bids. Once the price is held, the terms are here to check
 * against NEAR before confirming (docs/paid-action-items.md).
 */
function paidView(p: NonNullable<ActionItem["paid"]>) {
  return {
    task: p.offer.task,
    repo: p.offer.repo,
    requiredChecks: p.offer.requiredChecks,
    ...(p.terms
      ? {
          terms: p.terms,
          termsHash: jobTermsHash(p.terms),
          escrow: p.escrow ? { id: p.terms.escrowId, state: p.escrow.state, contract: p.terms.contract, owner: p.terms.owner } : null,
        }
      : {}),
    paid: !!p.receipt,
  };
}

export async function getMeeting(app: AppChannel, args: { id: string; includeTranscript?: boolean }) {
  const notes = await readNotes(app, args.id);
  const m = notes.meeting;
  return {
    id: args.id,
    title: m.title,
    project: m.project,
    startedAt: meetingIso({ ...m, id: args.id }) ?? m.startedAt,
    duration: formatClock(m.durationSec),
    summary: m.summary,
    decisions: m.decisions,
    actionItems: m.actionItems.map((a) => itemView(args.id, m, a)),
    followUps: m.followUps.map(followUpView),
    proof: notes.onChain ? { network: notes.onChain.network, contract: notes.onChain.contract, tx: notes.onChain.txHash } : null,
    ...(args.includeTranscript ? { transcript: m.transcript.map((l) => `[${formatClock(l.at)}] ${l.speaker === "you" ? "You" : "Others"}: ${l.text}`) } : {}),
  };
}

export async function search(app: AppChannel, args: { query: string; project?: string }) {
  const inProject = await projectMatcher(app, args.project);
  const meetings = (await readMeetings(app)).map((s) => ({ ...s.notes.meeting, id: s.id })).filter(inProject);
  const r = searchMeetings(meetings, args.query);
  return {
    meetingsMatched: r.meetings,
    decisions: r.decisions,
    actionItems: r.actions,
    transcript: r.transcript.map((h) => (h.kind === "transcript" ? { ...h, at: formatClock(h.at) } : h)),
  };
}

export async function listActionItems(
  app: AppChannel,
  args: { owner?: string; project?: string; includeClaimed?: boolean; includeDone?: boolean } = {},
) {
  const inProject = await projectMatcher(app, args.project);
  const owner = args.owner ? norm(args.owner) : null;
  const items = (await readMeetings(app)).flatMap(({ id, notes }: StoredMeeting) =>
    inProject(notes.meeting)
      ? notes.meeting.actionItems
          .filter((a) => args.includeDone || !a.done)
          .filter((a) => args.includeClaimed || args.includeDone || !a.claimed)
          .filter((a) => !owner || norm(a.owner).includes(owner))
          .map((a) => itemView(id, notes.meeting, a))
      : [],
  );
  const { allowWrites, allProjects } = await readAccess(app);
  return {
    items,
    total: items.length,
    canClaim: allowWrites,
    ...(allProjects === false ? { someProjectsOnly: "The user lets agents reach only some projects; meetings in the others aren't listed here." } : {}),
    ...(allowWrites === true
      ? {}
      : allowWrites === false
        ? { note: "Aftercall lets agents read only right now. The user can allow claiming and completing under Coding agents in Aftercall's sidebar." }
        : { note: "Aftercall didn't say whether agents may claim and complete. A claim says so if it is refused." }),
  };
}

export async function claimActionItem(app: AppChannel, args: { meetingId: string; itemId: string; agent: string }) {
  return { claimed: true, item: await claimItem(app, args) };
}

export async function draftFollowUp(app: AppChannel, args: DraftArgs) {
  return { drafted: true, waitsForApproval: true, followUp: followUpView(await draftItem(app, args)) };
}

export async function bidOnActionItem(app: AppChannel, args: BidArgs) {
  return await bidItem(app, args);
}

export async function completeActionItem(app: AppChannel, args: { meetingId: string; itemId: string; agent: string; note?: string; link?: string }) {
  return { completed: true, item: await completeItem(app, args) };
}
