import { HttpException, HttpStatus, Injectable } from "@nestjs/common";
import { ed25519 } from "@noble/curves/ed25519";
import { base58, base64 } from "@scure/base";
import { limitKey, utcDay, type DailyCounts } from "../limits";
import type { Network } from "../network";
import { decodeSignedDelegate, publicKeyText, secretSeed, signTransaction, verifySignedDelegate, type SignedDelegate } from "./borsh";

/**
 * Gas-free confirming for payees (NEP-366 meta transactions). The payee's wallet signs a
 * delegate action, which costs them nothing; this server wraps it in a transaction from
 * Aftercall's relayer account, which pays the gas and the 1 yoctoNEAR deposit. So a payee
 * with a fresh account and no NEAR can still confirm a deal or hand the money back.
 *
 * It sponsors exactly two calls on Aftercall's own contract, `confirm_escrow` and
 * `return_escrow`, and only one the contract would accept right now: the escrow exists, the
 * signer is its payee, it's open (or confirmed, to return it), and the terms hash matches.
 * Anything else is refused before the relayer spends anything.
 */

export const SPONSORED = {
  confirm_escrow: { gas: 100_000_000_000_000n, args: ["escrow_id", "owner", "terms_hash"] },
  return_escrow: { gas: 30_000_000_000_000n, args: ["escrow_id", "owner"] },
} as const;
type Method = keyof typeof SPONSORED;

export interface SponsorLimits {
  perAccountPerDay: number;
  perIpPerDay: number;
  perDay: number;
}
export const SPONSOR_DAILY: SponsorLimits = { perAccountPerDay: 6, perIpPerDay: 20, perDay: 200 };

/** What the sponsor reads from and sends to NEAR. `rpcSponsor` is the real one. */
export interface SponsorRpc {
  /** The latest final block. */
  block(): Promise<{ height: bigint; hash: Uint8Array }>;
  /** null when the key isn't on the account. */
  accessKey(account: string, publicKey: string): Promise<{ nonce: bigint; fullAccess: boolean } | null>;
  escrow(contract: string, owner: string, id: string): Promise<{ payee: string; state: string; terms_hash: string } | null>;
  /** Sends the signed transaction and waits for it to run. `failure` is the first failed receipt's error. */
  send(signedTx: Uint8Array): Promise<{ failure?: unknown }>;
}

export interface Relayer {
  accountId: string;
  /** ed25519 seed, 32 bytes. */
  seed: Uint8Array;
}

/** Reads RELAYER_ACCOUNT_ID and RELAYER_PRIVATE_KEY; null (sponsoring off) when either is missing. */
export function relayerFromEnv(env: Record<string, string | undefined> = process.env): Relayer | null {
  const accountId = env.RELAYER_ACCOUNT_ID?.trim();
  const secret = env.RELAYER_PRIVATE_KEY?.trim();
  if (!accountId || !secret) return null;
  return { accountId, seed: secretSeed(secret) };
}

const fail = (message: string, status: HttpStatus) => new HttpException(message, status);
const bad = (message: string) => fail(message, HttpStatus.BAD_REQUEST);

export interface SponsorConfig {
  network: Network;
  contract?: string;
  relayer: Relayer | null;
  limits?: SponsorLimits;
}

@Injectable()
export class SponsorService {
  private readonly limits: SponsorLimits;
  private readonly relayerKey: Uint8Array | null;
  /** The relayer's last nonce, so two relays in this process don't reuse one. */
  private lastNonce = 0n;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly config: SponsorConfig,
    private readonly rpc: SponsorRpc,
    private readonly daily: DailyCounts,
    private readonly now: () => number = Date.now,
  ) {
    this.limits = config.limits ?? SPONSOR_DAILY;
    this.relayerKey = config.relayer ? ed25519.getPublicKey(config.relayer.seed) : null;
  }

  /** Whether the deal page can offer gas-free confirming, and for which contract. */
  info() {
    const on = !!(this.config.relayer && this.config.contract);
    return { enabled: on, network: this.config.network, contract: on ? this.config.contract : null, methods: on ? Object.keys(SPONSORED) : [] };
  }

  /** Checks a signed delegate action (base64 borsh), then sends it from the relayer. */
  async relay(signedDelegate: unknown, ip: string): Promise<{ txHash: string }> {
    const { relayer, contract } = this.config;
    if (!relayer || !contract || !this.relayerKey) throw fail("Gas-free confirming isn't set up on this server.", HttpStatus.SERVICE_UNAVAILABLE);
    if (typeof signedDelegate !== "string" || signedDelegate.length > 4096) throw bad("Send the signed delegate action as base64.");

    let s: SignedDelegate;
    try {
      s = decodeSignedDelegate(base64.decode(signedDelegate));
    } catch {
      throw bad("That isn't a signed delegate action this server can read.");
    }
    const { method, args } = this.checkCall(s, contract);
    if (!verifySignedDelegate(s)) throw bad("The signature doesn't match the delegate action.");

    const sender = s.delegate.senderId;
    const key = await this.rpc.accessKey(sender, publicKeyText(s.delegate.publicKey));
    if (!key) throw bad("That key isn't on the payee's account.");
    // The deposit proves the payee's own wallet signed: only a full-access key can attach one.
    if (!key.fullAccess) throw bad("Sign with the account's own wallet (a full-access key).");
    if (s.delegate.nonce <= key.nonce) throw bad("This signature was already used. Confirm again.");

    const escrow = await this.rpc.escrow(contract, args.owner, args.escrow_id);
    if (!escrow) throw bad("There's no such escrow.");
    if (escrow.payee !== sender) throw bad("Only the account the escrow pays can confirm it.");
    if (method === "confirm_escrow") {
      if (escrow.state !== "open") throw bad(escrow.state === "confirmed" ? "It's already confirmed." : "This escrow isn't open.");
      if (args.terms_hash !== escrow.terms_hash) throw bad("These terms differ from the ones on NEAR.");
    } else if (escrow.state !== "open" && escrow.state !== "confirmed") {
      throw bad("This escrow is closed.");
    }

    const block = await this.rpc.block();
    if (s.delegate.maxBlockHeight <= block.height) throw bad("The signature expired. Confirm again.");

    await this.charge(sender, ip);
    return this.serial(async () => {
      const relayerKey = await this.rpc.accessKey(relayer.accountId, publicKeyText(this.relayerKey!));
      if (!relayerKey) throw fail("The relayer's key is missing on NEAR.", HttpStatus.SERVICE_UNAVAILABLE);
      const nonce = (relayerKey.nonce > this.lastNonce ? relayerKey.nonce : this.lastNonce) + 1n;
      this.lastNonce = nonce;
      const tx = signTransaction({ signerId: relayer.accountId, publicKey: this.relayerKey!, nonce, receiverId: sender, blockHash: block.hash, signed: s }, relayer.seed);
      const { failure } = await this.rpc.send(tx.bytes);
      if (failure !== undefined) throw fail(`NEAR refused it: ${nearError(failure)}`, HttpStatus.BAD_GATEWAY);
      return { txHash: tx.hash };
    });
  }

  /** One call, to a sponsored method on Aftercall's contract, with 1 yoctoNEAR and no more gas than it needs. */
  private checkCall(s: SignedDelegate, contract: string): { method: Method; args: Record<string, string> } {
    const d = s.delegate;
    if (d.receiverId !== contract) throw bad("Only calls to Aftercall's contract are sponsored.");
    if (d.actions.length !== 1) throw bad("Send exactly one call.");
    const [a] = d.actions;
    if (!(a.methodName in SPONSORED)) throw bad("Only confirm_escrow and return_escrow are sponsored.");
    const method = a.methodName as Method;
    if (a.deposit !== 1n) throw bad("Attach exactly 1 yoctoNEAR.");
    if (a.gas > SPONSORED[method].gas) throw bad("That asks for more gas than the call needs.");
    let args: unknown;
    try {
      args = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(a.args));
    } catch {
      throw bad("The call's arguments aren't JSON.");
    }
    const want: readonly string[] = SPONSORED[method].args;
    if (typeof args !== "object" || args === null || Array.isArray(args)) throw bad("The call's arguments aren't an object.");
    const keys = Object.keys(args).sort();
    if (keys.join() !== want.join() || !keys.every((k) => typeof (args as Record<string, unknown>)[k] === "string")) {
      throw bad(`${method} takes ${want.join(", ")}, as text.`);
    }
    return { method, args: args as Record<string, string> };
  }

  /** Counts this relay against the payee's, the caller's and the server's daily limits. */
  private async charge(account: string, ip: string) {
    const day = utcDay(this.now());
    const checks: [string, number, string][] = [
      [limitKey("sponsor-account", account), this.limits.perAccountPerDay, "This account has had its gas-free calls for today."],
      [limitKey("sponsor-ip", ip), this.limits.perIpPerDay, "Too many gas-free calls from here today."],
      [limitKey("sponsor", "all"), this.limits.perDay, "Gas-free confirming is used up for today."],
    ];
    for (const [k, max, message] of checks) {
      if ((await this.daily.get(k, day)) >= max) throw fail(`${message} Confirm with your wallet paying the gas instead.`, HttpStatus.TOO_MANY_REQUESTS);
    }
    for (const [k] of checks) await this.daily.increment(k, day);
  }

  /** Runs relays one at a time in this process, so nonces go up in order. */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => {});
    return next;
  }
}

/** A short form of a NEAR execution error: the contract's panic message when there is one. */
export function nearError(failure: unknown): string {
  const text = JSON.stringify(failure) ?? String(failure);
  const panic = /Smart contract panicked: ([A-Z0-9_]+)/.exec(text);
  return panic ? panic[1] : text.slice(0, 200);
}

async function rpcCall<T>(rpcUrl: string, method: string, params: unknown): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "aftercall-sponsor", method, params }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw fail(`NEAR's RPC answered ${res.status}.`, HttpStatus.BAD_GATEWAY);
  const body = (await res.json()) as { result?: T; error?: { cause?: { name?: string }; data?: unknown; message?: string } };
  if (body.error) {
    const err = new Error(JSON.stringify(body.error.data ?? body.error.message ?? body.error)) as Error & { cause?: string };
    err.cause = body.error.cause?.name;
    throw err;
  }
  return body.result as T;
}

/** The sponsor's NEAR reads and sends over JSON-RPC. */
export function rpcSponsor(rpcUrl: string): SponsorRpc {
  return {
    async block() {
      const b = await rpcCall<{ header: { height: number; hash: string } }>(rpcUrl, "block", { finality: "final" });
      return { height: BigInt(b.header.height), hash: base58.decode(b.header.hash) };
    },
    async accessKey(account, publicKey) {
      try {
        const k = await rpcCall<{ nonce: number | string; permission: unknown }>(rpcUrl, "query", {
          request_type: "view_access_key",
          finality: "final",
          account_id: account,
          public_key: publicKey,
        });
        return { nonce: BigInt(k.nonce), fullAccess: k.permission === "FullAccess" };
      } catch (e) {
        if ((e as { cause?: string }).cause === "UNKNOWN_ACCESS_KEY" || (e as { cause?: string }).cause === "UNKNOWN_ACCOUNT") return null;
        throw e;
      }
    },
    async escrow(contract, owner, id) {
      const r = await rpcCall<{ result: number[] }>(rpcUrl, "query", {
        request_type: "call_function",
        finality: "final",
        account_id: contract,
        method_name: "get_escrow",
        args_base64: Buffer.from(JSON.stringify({ owner, escrow_id: id })).toString("base64"),
      });
      return JSON.parse(Buffer.from(r.result).toString("utf8"));
    },
    async send(signedTx) {
      const out = await rpcCall<{ status?: unknown; receipts_outcome?: { outcome: { status: unknown } }[] }>(rpcUrl, "send_tx", {
        signed_tx_base64: Buffer.from(signedTx).toString("base64"),
        wait_until: "EXECUTED_OPTIMISTIC",
      });
      const failed = [out.status, ...(out.receipts_outcome ?? []).map((r) => r.outcome.status)].find(
        (s) => typeof s === "object" && s !== null && "Failure" in s,
      ) as { Failure: unknown } | undefined;
      return failed ? { failure: failed.Failure } : {};
    },
  };
}
