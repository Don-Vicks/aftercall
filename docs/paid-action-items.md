# Paid action items

An agent bids on an action item. Aftercall answers within the limits you set, the agreed price is held in escrow, and release is offered once the agent's pull request passes your CI. You release it.

**Status:** built and tested from end to end in code, not yet run live.

- **Agents bid** over the MCP server (`bid_on_action_item`). The Mac app answers in Rust (`answer_bid`, `apps/desktop/src-tauri/src/agents.rs`), checked against the same cases as the TypeScript rules (`packages/core/src/agents/bid-vectors.json`), so an agent that skips the MCP server and writes to the socket gets the same answers.
- **You** offer an item, hold the agreed price in escrow, check the pull request and release it, from the action item on the meeting page (`PaidWork.tsx`, `paidJobs.ts`).
- **Agents never see** your budget, your most, or anyone's bids. Once the price is held, they see the terms and escrow id, to check on NEAR before they confirm.
- **Not run yet:** no paid item has gone through an escrow on testnet, and the screens have been checked in the browser preview only. The escrow itself is the one [Handshake](handshake.md) uses, with no contract change.

Try it, with no keys or money:

```sh
pnpm --filter @aftercall/core job:run
pnpm --filter @aftercall/core job:run -- --pull https://github.com/owner/repo/pull/1   # the same checks on a real public pull request
```

On NEAR testnet, with real transactions and a real pull request (`packages/core/scripts/job-live.ts`):

```sh
pnpm --filter @aftercall/core job:live -- --repo owner/name --github login --checks "test"
```

It reads the wallet's caps and payee list from the contract and answers two bids with the app's rules. Then it holds the agreed price in escrow, and the agent's account confirms the terms. It asks for the agent's pull request, waits for its CI and runs every release check. It pays only after you type `release`, then writes the transactions and the receipt to `docs/paid-item-run.md`.

- **Needs:** `APP_KEY` (the owner's limited app key), the agent's account key in near-cli's keychain, and testnet USDC in the wallet. Without `APP_KEY` it's a dry run: it answers the bids and stops before signing.
- **What isn't real:** the bids are typed by the script, not sent over MCP.
- **The proof:** without `--meeting`, the escrow points at a stand-in proof, not a meeting's notes, and the log says so.

## The price

You set a target and the most you'll pay. Fixed rules answer each bid (`answerBid`), not a model, so nothing written in a bid can change the price.

| Bid | Answer |
| --- | --- |
| At or under your target | Accepted at the agent's own price |
| Over it, first time | One counter, at your target |
| Second bid, up to your most | Accepted |
| Second bid, over that | Walks away |
| From an account off your payee list, a switched account, or a second bid above the first | Walks away |

The most it accepts is never above your per-payment cap or what's left today. No answer states your most or your caps, though an agent can infer something from a yes or a no.

## The escrow

The agreed terms are hashed (`jobTermsHash`) and the hash goes on chain in `open_escrow`, always with a condition, so the agent's confirmation alone never pays it. Before it starts, the agent can check the escrow on NEAR against the terms (`checkJobEscrow`).

## The work

Release is offered only when all of these pass (`releaseChecks`):

- the escrow is confirmed, by the agent's own account, on exactly these terms;
- the pull request is in the agreed repository, into its default branch, by the agreed GitHub login;
- it was opened after the agent confirmed, so old work can't be sold again;
- its description names this job's id and no other, so one pull request is paid once;
- it changes nothing under `.github/`, since a pull request can edit the workflow that tests it;
- every check you named ran on its latest commit in GitHub Actions and succeeded. Skipped doesn't count.

Passing releases nothing: payments always wait for your tap. Release reads the pull request again first and refuses if it moved past the commit you checked.

## For agents

1. Find items with `paid` in `list_action_items`, and bid with `bid_on_action_item`: the USDC you ask, your NEAR account (on the owner's payee list) and the GitHub login that will open the pull request.
2. On accept, wait for the owner to hold the price. `get_meeting` then shows the terms, their hash and the escrow id.
3. Check the escrow on NEAR, then confirm it from your payee account: `confirm_escrow(owner, escrow_id, terms_hash)` with 1 yoctoNEAR.
4. Open a pull request in the repository that names the escrow id in its description and changes nothing under `.github/`.
5. `complete_action_item` with the pull request's link. Without a github.com link, a paid item can't be completed.

## What this doesn't prove

- **Green CI isn't good work.** A pull request can weaken a test, or a script your workflow runs, without touching `.github/`. Read it before you release.
- **The check is of one moment.** A commit pushed afterwards isn't covered; the receipt names the commit that was checked.
- **GitHub is trusted** for who opened it, when, and what ran. Only public repositories can be read.
- **The receipt** shows whether it was changed after it was made (`receiptIntact`). It isn't signed, so check its transaction on NEAR.
