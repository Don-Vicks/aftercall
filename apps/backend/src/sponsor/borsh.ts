import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { base58 } from "@scure/base";

/**
 * The few NEAR types the gas sponsor reads and writes, in borsh, by hand: a signed delegate
 * action (NEP-366) from the payee's wallet, and the transaction that carries it. Only
 * ed25519 keys and the actions the sponsor handles are supported; anything else is refused
 * as unreadable. Checked against nearcore's own types (near-primitives 0.37) by the byte
 * vectors in sponsor.test.ts.
 */

/** NEP-461's prefix for a delegate action's signed bytes: 2^30 + 366, as u32 LE. */
export const DELEGATE_PREFIX = 2 ** 30 + 366;

export interface FunctionCall {
  methodName: string;
  args: Uint8Array;
  gas: bigint;
  deposit: bigint;
}

export interface DelegateAction {
  senderId: string;
  receiverId: string;
  actions: FunctionCall[];
  nonce: bigint;
  maxBlockHeight: bigint;
  /** ed25519, 32 bytes. */
  publicKey: Uint8Array;
}

export interface SignedDelegate {
  delegate: DelegateAction;
  /** ed25519, 64 bytes. */
  signature: Uint8Array;
}

// nearcore's Action enum tags.
const FUNCTION_CALL = 2;
const DELEGATE = 8;
const ED25519 = 0;

class Writer {
  private readonly parts: number[] = [];
  u8(v: number) {
    this.parts.push(v & 0xff);
  }
  u32(v: number) {
    for (let i = 0; i < 4; i++) this.u8(Math.floor(v / 2 ** (8 * i)));
  }
  uint(v: bigint, bytes: number) {
    if (v < 0n || v >= 1n << BigInt(8 * bytes)) throw new Error("number out of range");
    for (let i = 0; i < bytes; i++) this.u8(Number((v >> BigInt(8 * i)) & 0xffn));
  }
  bytes(b: Uint8Array) {
    for (const x of b) this.u8(x);
  }
  vec(b: Uint8Array) {
    this.u32(b.length);
    this.bytes(b);
  }
  string(s: string) {
    this.vec(new TextEncoder().encode(s));
  }
  out() {
    return Uint8Array.from(this.parts);
  }
}

class Reader {
  private at = 0;
  constructor(private readonly b: Uint8Array) {}
  private take(n: number) {
    if (this.at + n > this.b.length) throw new Error("cut short");
    const s = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return s;
  }
  u8() {
    return this.take(1)[0];
  }
  u32() {
    const s = this.take(4);
    return s[0] + s[1] * 2 ** 8 + s[2] * 2 ** 16 + s[3] * 2 ** 24;
  }
  uint(bytes: number) {
    const s = this.take(bytes);
    let v = 0n;
    for (let i = bytes - 1; i >= 0; i--) v = (v << 8n) | BigInt(s[i]);
    return v;
  }
  vec(max: number) {
    const n = this.u32();
    if (n > max) throw new Error("too long");
    return this.take(n).slice();
  }
  string(max: number) {
    return new TextDecoder("utf-8", { fatal: true }).decode(this.vec(max));
  }
  fixed(n: number) {
    return this.take(n).slice();
  }
  done() {
    if (this.at !== this.b.length) throw new Error("trailing bytes");
  }
}

function writeFunctionCall(w: Writer, a: FunctionCall) {
  w.u8(FUNCTION_CALL);
  w.string(a.methodName);
  w.vec(a.args);
  w.uint(a.gas, 8);
  w.uint(a.deposit, 16);
}

function writeDelegate(w: Writer, d: DelegateAction) {
  w.string(d.senderId);
  w.string(d.receiverId);
  w.u32(d.actions.length);
  for (const a of d.actions) writeFunctionCall(w, a);
  w.uint(d.nonce, 8);
  w.uint(d.maxBlockHeight, 8);
  w.u8(ED25519);
  w.bytes(d.publicKey);
}

function writeSignedDelegate(w: Writer, s: SignedDelegate) {
  writeDelegate(w, s.delegate);
  w.u8(ED25519);
  w.bytes(s.signature);
}

/** The bytes a wallet signs for a delegate action: sha256 of the NEP-461 prefix and the action. */
export function delegateHash(d: DelegateAction): Uint8Array {
  const w = new Writer();
  w.u32(DELEGATE_PREFIX);
  writeDelegate(w, d);
  return sha256(w.out());
}

export function encodeSignedDelegate(s: SignedDelegate): Uint8Array {
  const w = new Writer();
  writeSignedDelegate(w, s);
  return w.out();
}

/** Reads a signed delegate action. Throws on anything but ed25519 keys and function calls. */
export function decodeSignedDelegate(bytes: Uint8Array): SignedDelegate {
  const r = new Reader(bytes);
  const senderId = r.string(64);
  const receiverId = r.string(64);
  const count = r.u32();
  if (count > 4) throw new Error("too many actions");
  const actions: FunctionCall[] = [];
  for (let i = 0; i < count; i++) {
    if (r.u8() !== FUNCTION_CALL) throw new Error("only function calls are sponsored");
    actions.push({ methodName: r.string(64), args: r.vec(2048), gas: r.uint(8), deposit: r.uint(16) });
  }
  const nonce = r.uint(8);
  const maxBlockHeight = r.uint(8);
  if (r.u8() !== ED25519) throw new Error("only ed25519 keys are supported");
  const publicKey = r.fixed(32);
  if (r.u8() !== ED25519) throw new Error("only ed25519 signatures are supported");
  const signature = r.fixed(64);
  r.done();
  return { delegate: { senderId, receiverId, actions, nonce, maxBlockHeight, publicKey }, signature };
}

export function verifySignedDelegate(s: SignedDelegate): boolean {
  try {
    return ed25519.verify(s.signature, delegateHash(s.delegate), s.delegate.publicKey);
  } catch {
    return false;
  }
}

export interface RelayTransaction {
  signerId: string;
  /** ed25519, 32 bytes. */
  publicKey: Uint8Array;
  nonce: bigint;
  receiverId: string;
  blockHash: Uint8Array;
  signed: SignedDelegate;
}

/** A transaction whose only action is the delegate action, and its hash. */
export function encodeTransaction(t: RelayTransaction): { bytes: Uint8Array; hash: Uint8Array } {
  const w = new Writer();
  w.string(t.signerId);
  w.u8(ED25519);
  w.bytes(t.publicKey);
  w.uint(t.nonce, 8);
  w.string(t.receiverId);
  w.bytes(t.blockHash);
  w.u32(1);
  w.u8(DELEGATE);
  writeSignedDelegate(w, t.signed);
  const bytes = w.out();
  return { bytes, hash: sha256(bytes) };
}

/** The signed transaction: the transaction, then its ed25519 signature over the hash. */
export function signTransaction(t: RelayTransaction, secretSeed: Uint8Array): { bytes: Uint8Array; hash: string } {
  const { bytes, hash } = encodeTransaction(t);
  const signature = ed25519.sign(hash, secretSeed);
  const out = new Uint8Array(bytes.length + 1 + 64);
  out.set(bytes);
  out[bytes.length] = ED25519;
  out.set(signature, bytes.length + 1);
  return { bytes: out, hash: base58.encode(hash) };
}

/** "ed25519:<base58>" for a 32-byte key. */
export const publicKeyText = (pk: Uint8Array) => `ed25519:${base58.encode(pk)}`;

/** A NEAR secret key, "ed25519:<base58 of seed and public key>", as its 32-byte seed. */
export function secretSeed(secret: string): Uint8Array {
  const [kind, body] = secret.trim().split(":");
  if (kind !== "ed25519" || !body) throw new Error("RELAYER_PRIVATE_KEY must be an ed25519:… key");
  const raw = base58.decode(body);
  if (raw.length !== 64 && raw.length !== 32) throw new Error("RELAYER_PRIVATE_KEY has the wrong length");
  return raw.slice(0, 32);
}
