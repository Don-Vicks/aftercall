# Threat model

What Aftercall protects, and what can still go wrong. Each line points to the code and tests that back it; [proven.md](proven.md) lists the test names.

## What's worth protecting

- **What was said:** audio, transcript, notes, your own notes.
- **Money:** USDC in the agent wallet (`contracts/agent-wallet`) on NEAR.
- **The record:** a proof that the notes came from attested hardware and weren't changed since.
- **Secrets on the Mac** (macOS Keychain, service `dev.aftercall.app`): the data key, the app's NEAR key, the NEAR AI key, the backup key, the phone-relay key, the Slack webhook.

## The app's NEAR key, if it's stolen

The Mac holds a NEAR function-call key that may call only `pay`, `record_proof`, `open_escrow` and `release_escrow` on Aftercall's contract (`KEY_METHODS`, `apps/desktop/src-tauri/src/near.rs`; `APP_KEY_METHODS`, `packages/core/src/wallet/actions.ts`). Its fee allowance is 0.25 NEAR.

**What a thief could do:**
- Pay listed payees, within the per-payment cap and what's left of the daily cap.
- Park up to 20 payments over a cap; those wait for the owner's wallet.
- Record proofs.
- Open escrows to listed payees within the same caps.
- Release escrows their payees already confirmed.
- Spend its fee allowance on gas: 0.25 NEAR as the app adds the key. The app checks the key's contract and methods, not its allowance, so a key added by hand with a larger allowance (or none) would let a thief spend more on gas.

**What it can't do:**
- Change any rule: the caps, the payee list, pause, withdraw, or approve and cancel parked payments and escrows.
  Every such method calls `assert_one_yocto`, and a NEAR function-call key can't attach a deposit, so only the owner's own wallet (a full-access key) can sign them.
- Pay anyone who isn't on the list, or pay more than the caps in a day. One exception: once the owner sets a cross-chain cap above zero, the key picks the NEAR Intents deposit address for a listed payee's cross-chain payment, so up to that cap could go to an address it chose (the cross-chain cap is 0, off, until the owner sets it).
- Confirm an escrow; that takes the payee's own account.

**Worst case:** the daily cap, to people you already listed, every day until you notice (plus the cross-chain cap, if the owner turned it on). Escrows add to it: the key can open them within the caps, and once a payee confirms, the key can release them and the owner can't cancel for 30 days. A thief can also record proofs, each charged to the owner's storage credit. **The fix:** `set_paused`, or delete the key, from your wallet; pausing also stops releases.

Details per method: [handshake.md](handshake.md), "The contract's rules" and "What a stolen app key can do here". Tests: `contracts/agent-wallet/tests/sandbox.rs` (a local NEAR node) and the unit tests in `lib.rs`.

## The owner's wallet

The only thing that can:
- set the caps (`set_cap`, `set_payment_cap`, `set_cross_chain_cap`);
- list or delist payees;
- pause, withdraw, approve or decline what's parked, cancel escrows;
- add, change or delete the app's key.

Aftercall never holds this key. `/sign` builds the transaction and the owner's own wallet signs it.

## NEAR AI and the secure hardware

**Trusted:** Intel TDX and NVIDIA confidential-computing attestation, and NEAR AI's attested deployment.

**Before anything leaves the Mac**, every run checks:
- the gateway's and each model's quote against Intel's collateral, with debug off;
- the boot log and the attested setup file (`mr_config`);
- the NVIDIA GPU evidence through NRAS;
- that a fresh nonce and the signing key are bound in the report data.

The code is in `packages/core/src/tee/`; the tests are `checks.test.ts` and `nvidia.test.ts`.

**What travels, and how:**
- **The transcript** is encrypted end to end to the attested model's key (`packages/core/src/tee/e2ee.ts`).
- **Each reply** is signed by that key over the exact request and response, and the signature is checked.
- **Audio is the one exception:** NEAR AI has no end-to-end encryption for transcription. It goes over TLS pinned to the key the gateway's attestation binds.

**Not covered:**
- NEAR's attested images are checked against NEAR's GitHub build attestations, which shows NEAR's CI built them, not that their source is safe. Other publishers' images aren't checked, and a NEAR image with no attestation is a caution, not a failure, so an image NEAR deploys without attesting it still runs, with the caution shown.
- Transcription isn't signed per response.
- What NEAR AI keeps is set by its own policy.

`/verify` lists all three on every proof.

## The proof on NEAR

Only a hash goes on chain, never the meeting. Anyone can re-check a proof link in a browser (`/verify`) or in code (`@aftercall/receipts`). A link naming a contract other than Aftercall's own fails, because whoever deploys a contract decides what `get_proof` answers.

**Not covered:** `wallet.aftercall.testnet` isn't locked, so its deployer can still upgrade it in place. Locking waits for the mainnet deploy.

## The servers in between

- **The backend:**
  - It sends recaps through Resend only if you turn that on; by default they go from your own Mail account and never reach it. It keeps nothing of them.
  - It keeps claim links only as a token hash and an amount.
  - It hands out the shared tester key under install, total and per-address limits.
  - Code: `apps/backend`.
- **The gas relayer** (`apps/backend/src/sponsor`):
  - It sends a payee's signed `confirm_escrow` or `return_escrow` and pays the gas. It can't change the call: the payee's wallet signed it, and NEAR checks that signature.
  - The relayer account's key is the only key involved. If it's stolen, the thief gets the relayer account's NEAR and nothing else: the account has no rights on the contract or on anyone's agent wallet. Keep only a little NEAR on it.
  - Before spending anything, the backend checks that the call is one the contract would accept right now:
    - the escrow exists;
    - the signer is its payee, signing with a full-access key;
    - it's open, or confirmed when returning;
    - the terms hash matches;
    - it attaches exactly 1 yoctoNEAR and no more gas than the call needs.
  - Daily limits per account, per IP and in all cap what a flood of real but pointless calls could cost (`SPONSOR_DAILY`).
- **The phone relay:** it holds only sealed blobs (X25519 and XChaCha20-Poly1305) that it can't read. The Mac re-checks every tap against the same caps (`packages/core/src/relay/`).
- **iCloud Drive, if you turn on backup:** it gets one file sealed with a key derived from your recovery phrase. The phrase is never stored; the key stays in the Keychain.

## Coding agents

Over the local MCP server, an agent can:
- read meetings;
- claim and complete action items;
- propose a recap, or a payment to a listed payee within the caps.

**A proposal** waits for your tap: it never runs on autopilot and never reaches the phone. **An agent can't** send, pay, post to Slack, record proofs or change notes. Code: `apps/desktop/src-tauri/src/agents.rs`, `apps/mcp`.

## Prompt injection

A voice on a call, or text a coding agent reads, can tell the model or an agent to pay someone. What stops it, layer by layer, with a run on NEAR testnet, is in [attack-log.md](attack-log.md) (`pnpm --filter @aftercall/core attack:run`).

- **The notes:** every item needs an exact quote from the transcript; a payee not on your list gets no Pay button, only a claim link, and never runs on autopilot; the amount must be in its quote; the notes format has no way to mark anything approved. No payment runs without your tap (`PAYMENTS_NEED_YOU`, `packages/core/src/followups/autopilot.ts`); its card also says when the quote isn't your own words (your microphone's track), doesn't name the payee, doesn't say the amount as money ("$500", not "500 users" or "in 2027") or may say not to pay (`quoteCheck`, `packages/core/src/notes/build.ts`).
- **Agents:** the app accepts an agent's payment proposal only to a listed payee within the caps, and it always waits for your tap.
- **The contract:** anything else meets the payee list and the caps, which the app's key can't change; on testnet a payment to an unlisted account failed (`UNKNOWN_PAYEE`) and 9,000 USDC to a listed payee was parked (`OVER_PAYMENT_CAP`).
- **Not covered:** you can still tap Approve on a payment someone slipped into a call. The card shows the quote and says when it isn't your words or doesn't name the payee, and the caps bound it. (Until 13 Nov, autopilot could pay a line on your microphone's track that named a listed payee; anyone near your microphone counts as "You", so payments no longer run on autopilot.)

## Decisions a person made

- **End-to-end encryption or nothing** (1 Nov 2026). The transcript, your notes and Ask excerpts go to NEAR AI only end to end encrypted, with no TLS fallback and no downgrade on failure. If encryption isn't available, the run stops and sends nothing.
- **Consent before every recording.** Recording can't start until "I've told everyone on the call" is ticked.
- **No quote, no item.** Every action item and follow-up must quote the call word for word, and a payment's amount must be in its quote. No payment runs without your tap: words on a call aren't authorization.
- **Autopilot only where every rule passes,** and never for what an agent proposed or for Slack.
- **Claims match the code.** Anything not yet run live is labelled so in the README and [proven.md](proven.md).

## Known limits

- **A compromised macOS user account** can read what that user can, Keychain prompts aside.
- **Files on disk without the Keychain:** something that can write to Aftercall's data folder but can't read the Keychain can delete or corrupt files, but can't read them, forge one, move one into another meeting, or put back plaintext once the app is in sealed-only mode (`at_rest.rs`). It can still put back an older copy of the same file sealed for the same place, such as yesterday's `notes.json`.
- **The shared tester key** is one key for every tester. Only its own spend limit on NEAR AI caps it.
- **The Mac app is an unsigned test build.**
