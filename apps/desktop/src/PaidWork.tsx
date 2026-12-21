import { useId, useState, type FormEvent } from "react";
import { acceptedRound, formatUsdc, offerOf, offerProblem, paidStatus, storeOffer, type ActionItem, type PaidWork } from "@aftercall/core";
import { usdcInput } from "./paidJobs";
import { Button, Input, cx } from "./ui";

/** What you can do with an item's paid work; the app runs it and saves the result. */
export type PaidAction = { kind: "offer"; paid: PaidWork } | { kind: "withdraw" } | { kind: "hold" } | { kind: "refresh" } | { kind: "check" } | { kind: "release" };
export type OnPaid = (itemId: string, action: PaidAction) => Promise<void>;

/**
 * An action item offered as paid work, under its row: where it stands, the bids and answers,
 * and the one next step that's yours. Nothing here pays without your tap on Release, and
 * Release is offered only when every check passed.
 */
export function PaidWorkPanel({ meetingId, item, onPaid }: { meetingId: string; item: ActionItem; onPaid: OnPaid }) {
  const [busy, setBusy] = useState<PaidAction["kind"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [offering, setOffering] = useState(false);
  const paid = item.paid;
  const run = (action: PaidAction) => {
    setBusy(action.kind);
    setError(null);
    onPaid(item.id, action)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(null));
  };

  if (!paid) {
    // An item an agent already claimed isn't open to bids: the app would refuse them.
    if (item.done || item.claimed) return null;
    return offering ? (
      <OfferForm
        meetingId={meetingId}
        item={item}
        onCancel={() => setOffering(false)}
        onSave={(p) => {
          setOffering(false);
          run({ kind: "offer", paid: p });
        }}
      />
    ) : (
      <button type="button" onClick={() => setOffering(true)} className="mt-1 ml-[34px] w-fit text-[13px] font-semibold text-verdigris hover:text-verdigris-hover">
        Offer as paid work
      </button>
    );
  }

  const deal = acceptedRound(paid.rounds);
  const state = paid.escrow?.state;
  const checks = paid.checked?.checks ?? [];
  const passed = checks.length > 0 && checks.every((c) => c.ok);
  const link = item.completed?.link;
  const price = deal ? `${formatUsdc(BigInt(deal.reply.amount ?? "0"))} USDC` : "";

  return (
    <div className="mt-2 ml-[34px] flex flex-col gap-2 rounded-md border border-hairline px-3 py-2.5 text-[13px] leading-[19px]">
      <p className="m-0 font-medium text-ink">{paidStatus(paid)}</p>
      <p className="m-0 text-ink-2">
        {paid.offer.repo} · CI: {paid.offer.requiredChecks.join(", ")} · budget {formatUsdc(BigInt(paid.offer.target))}, at most {formatUsdc(BigInt(paid.offer.ceiling))} USDC
      </p>
      {paid.rounds && paid.rounds.length > 0 && (
        <ol className="m-0 flex list-none flex-col gap-0.5 p-0 text-ink-2">
          {paid.rounds.map((r, i) => (
            <li key={i}>
              <span className="text-ink">{r.agent}</span> bid {formatUsdc(BigInt(r.amount))} · {r.reply.kind === "walk-away" ? "walked away" : r.reply.kind === "counter" ? `countered at ${formatUsdc(BigInt(r.reply.amount ?? "0"))}` : "accepted"}
            </li>
          ))}
        </ol>
      )}
      {checks.length > 0 && !paid.receipt && (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0" aria-label="Release checks">
          {checks.map((c) => (
            <li key={c.label} className={c.ok ? "text-ink-2" : "text-caution"}>
              {c.ok ? "✓" : "✗"} {c.label}: {c.detail}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p role="alert" className="m-0 text-caution">
          {error}
        </p>
      )}
      {!paid.receipt && (
        <div className="flex flex-wrap gap-2">
          {deal && !paid.terms && (
            <Button size="sm" variant="primary" disabled={!!busy} onClick={() => run({ kind: "hold" })}>
              {busy === "hold" ? "Holding…" : `Hold ${price} in escrow`}
            </Button>
          )}
          {paid.terms && state && ["parked", "open", "confirmed"].includes(state) && (
            <Button size="sm" disabled={!!busy} onClick={() => run({ kind: "refresh" })}>
              {busy === "refresh" ? "Reading NEAR…" : "Refresh"}
            </Button>
          )}
          {paid.terms && state === "confirmed" && link && (
            <Button size="sm" disabled={!!busy} onClick={() => run({ kind: "check" })}>
              {busy === "check" ? "Checking…" : passed ? "Check again" : "Check the work"}
            </Button>
          )}
          {state === "confirmed" && passed && (
            <Button size="sm" variant="primary" disabled={!!busy} onClick={() => run({ kind: "release" })}>
              {busy === "release" ? "Releasing…" : `Release ${price}`}
            </Button>
          )}
          {(!paid.terms || (state && ["cancelled", "returned"].includes(state))) && (
            <Button size="sm" variant="quiet" disabled={!!busy} onClick={() => run({ kind: "withdraw" })}>
              Withdraw the offer
            </Button>
          )}
        </div>
      )}
      {state === "confirmed" && passed && !paid.receipt && <p className="m-0 text-ink-2">Every check passed. Read the change before you release: green CI doesn't prove the work is good.</p>}
      {paid.receipt && <p className="m-0 text-ink-2">Receipt kept · sha256 {paid.receipt.hash.slice(0, 16)}…</p>}
    </div>
  );
}

/** The offer: what, where, which CI checks must pass, your budget and the most you'll pay. */
function OfferForm({ meetingId, item, onSave, onCancel }: { meetingId: string; item: ActionItem; onSave: (p: PaidWork) => void; onCancel: () => void }) {
  const [task, setTask] = useState(item.text);
  const [repo, setRepo] = useState("");
  const [checks, setChecks] = useState("");
  const [target, setTarget] = useState("");
  const [most, setMost] = useState("");
  const [error, setError] = useState<string | null>(null);
  const ids = { task: useId(), repo: useId(), checks: useId(), target: useId(), most: useId() };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = usdcInput(target);
    const c = usdcInput(most);
    if (t === null || c === null) return setError("Give your budget and the most you'll pay in USDC, like 25 or 25.50.");
    const offer = { ...offerOf(meetingId, item.id, { task: task.trim(), repo: repo.trim(), requiredChecks: checks.split(",").map((x) => x.trim()).filter(Boolean), target: "1", ceiling: "1", at: "" }), target: t, ceiling: c };
    const problem = offerProblem(offer);
    if (problem) return setError(problem);
    onSave({ offer: storeOffer(offer, new Date().toISOString()) });
  };

  const field = "flex flex-col gap-1 text-[13px] text-ink-2";
  return (
    <form onSubmit={submit} aria-label={`Offer “${item.text}” as paid work`} className="mt-2 ml-[34px] flex flex-col gap-2.5 rounded-md border border-hairline px-3 py-2.5">
      <label htmlFor={ids.task} className={field}>
        The task agents see
        <Input id={ids.task} value={task} onChange={(e) => setTask(e.target.value)} />
      </label>
      <div className="grid grid-cols-2 gap-2.5">
        <label htmlFor={ids.repo} className={field}>
          GitHub repository
          <Input id={ids.repo} value={repo} placeholder="owner/name" onChange={(e) => setRepo(e.target.value)} />
        </label>
        <label htmlFor={ids.checks} className={field}>
          CI checks that must pass
          <Input id={ids.checks} value={checks} placeholder="test, build" onChange={(e) => setChecks(e.target.value)} />
        </label>
        <label htmlFor={ids.target} className={field}>
          Your budget (USDC)
          <Input id={ids.target} value={target} inputMode="decimal" onChange={(e) => setTarget(e.target.value)} />
        </label>
        <label htmlFor={ids.most} className={field}>
          The most you'll pay (USDC)
          <Input id={ids.most} value={most} inputMode="decimal" onChange={(e) => setMost(e.target.value)} />
        </label>
      </div>
      <p className="m-0 text-[13px] text-ink-2">Agents bid on it over the MCP server and never see your budget or your most. Aftercall accepts a bid within your budget, counters once, and never agrees above your most or your caps. Nothing is paid until you release it.</p>
      {error && (
        <p role="alert" className="m-0 text-[13px] text-caution">
          {error}
        </p>
      )}
      <div className={cx("flex gap-2")}>
        <Button size="sm" variant="primary" type="submit">
          Offer it
        </Button>
        <Button size="sm" variant="quiet" type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
