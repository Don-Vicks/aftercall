import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ed25519 } from "@noble/curves/ed25519";
import { base58, base64 } from "@scure/base";
import { HttpException } from "@nestjs/common";
import { MemoryDailyCounts } from "../limits";
import { decodeSignedDelegate, delegateHash, encodeSignedDelegate, encodeTransaction, publicKeyText, secretSeed, signTransaction, type DelegateAction, type SignedDelegate } from "./borsh";
import { SponsorService, relayerFromEnv, type SponsorRpc } from "./sponsor.service";

const CONTRACT = "aftercall.testnet";
const TERMS = "ab".repeat(32);
const payeeSeed = new Uint8Array(32).fill(7);
const relayerSeed = new Uint8Array(32).fill(9);
const payeeKey = ed25519.getPublicKey(payeeSeed);
const relayerKey = ed25519.getPublicKey(relayerSeed);

function delegate(over: Partial<DelegateAction> = {}, call: Partial<DelegateAction["actions"][0]> = {}, args?: unknown): DelegateAction {
  return {
    senderId: "ada.testnet",
    receiverId: CONTRACT,
    actions: [
      {
        methodName: "confirm_escrow",
        args: new TextEncoder().encode(JSON.stringify(args ?? { owner: "bob.testnet", escrow_id: "e1", terms_hash: TERMS })),
        gas: 100_000_000_000_000n,
        deposit: 1n,
        ...call,
      },
    ],
    nonce: 42n,
    maxBlockHeight: 1_000_123n,
    publicKey: payeeKey,
    ...over,
  };
}
const sign = (d: DelegateAction, seed = payeeSeed): SignedDelegate => ({ delegate: d, signature: ed25519.sign(delegateHash(d), seed) });
const wire = (s: SignedDelegate) => base64.encode(encodeSignedDelegate(s));

/**
 * Checked against nearcore: near-primitives 0.37.4 decodes these bytes as a SignedDelegateAction
 * and a SignedTransaction, verifies both signatures, gets the same transaction hash and
 * re-encodes them to the same bytes.
 */
const VECTOR_DELEGATE =
  "0b0000006164612e746573746e657411000000616674657263616c6c2e746573746e657401000000020e000000636f6e6669726d5f657363726f77780000007b226f776e6572223a22626f622e746573746e6574222c22657363726f775f6964223a226531222c227465726d735f68617368223a2261626162616261626162616261626162616261626162616261626162616261626162616261626162616261626162616261626162616261626162616261626162227d00407a10f35a0000010000000000000000000000000000002a00000000000000bb420f000000000000ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c0016406588d33598de5701337a9072a14bf93108b76e49d2da16a4f523e130a82447abe7a542d109aba61f72dc4984b2631abcfbdad0629abd9a2fa21dc4eab103";
const VECTOR_TX_HASH = "2G4SiQSHFDoP9zTbusgiXis12gwsbDn1Q2ShzRoMYvv8";

test("encodes a signed delegate action and its relay transaction the way nearcore does", () => {
  const signed = sign(delegate());
  assert.equal(Buffer.from(encodeSignedDelegate(signed)).toString("hex"), VECTOR_DELEGATE);
  const tx = signTransaction({ signerId: "relayer.testnet", publicKey: relayerKey, nonce: 5n, receiverId: "ada.testnet", blockHash: new Uint8Array(32).fill(3), signed }, relayerSeed);
  assert.equal(tx.hash, VECTOR_TX_HASH);
  assert.equal(base58.encode(encodeTransaction({ signerId: "relayer.testnet", publicKey: relayerKey, nonce: 5n, receiverId: "ada.testnet", blockHash: new Uint8Array(32).fill(3), signed }).hash), VECTOR_TX_HASH);
  const back = decodeSignedDelegate(new Uint8Array(Buffer.from(VECTOR_DELEGATE, "hex")));
  assert.deepEqual(back, signed);
  assert.throws(() => decodeSignedDelegate(Buffer.from(VECTOR_DELEGATE + "00", "hex")), /trailing/);
  assert.throws(() => decodeSignedDelegate(Buffer.from(VECTOR_DELEGATE.slice(0, 100), "hex")), /cut short/);
});

test("reads the relayer's key from the environment, and is off without it", () => {
  assert.equal(relayerFromEnv({}), null);
  assert.equal(relayerFromEnv({ RELAYER_ACCOUNT_ID: "relayer.testnet" }), null);
  const secret = `ed25519:${base58.encode(new Uint8Array([...relayerSeed, ...relayerKey]))}`;
  assert.deepEqual(relayerFromEnv({ RELAYER_ACCOUNT_ID: "relayer.testnet", RELAYER_PRIVATE_KEY: secret })?.seed, relayerSeed);
  assert.throws(() => secretSeed("secp256k1:abc"), /ed25519/);
});

interface Fake extends SponsorRpc {
  sent: Uint8Array[];
  escrows: Map<string, { payee: string; state: string; terms_hash: string }>;
  keys: Map<string, { nonce: bigint; fullAccess: boolean }>;
  height: bigint;
  failure?: unknown;
}

function fakeRpc(): Fake {
  const f: Fake = {
    sent: [],
    escrows: new Map([["bob.testnet/e1", { payee: "ada.testnet", state: "open", terms_hash: TERMS }]]),
    keys: new Map([
      [`ada.testnet/${publicKeyText(payeeKey)}`, { nonce: 41n, fullAccess: true }],
      [`relayer.testnet/${publicKeyText(relayerKey)}`, { nonce: 100n, fullAccess: true }],
    ]),
    height: 1_000_000n,
    async block() {
      return { height: f.height, hash: new Uint8Array(32).fill(3) };
    },
    async accessKey(account, pk) {
      return f.keys.get(`${account}/${pk}`) ?? null;
    },
    async escrow(_contract, owner, id) {
      return f.escrows.get(`${owner}/${id}`) ?? null;
    },
    async send(tx) {
      f.sent.push(tx);
      return f.failure === undefined ? {} : { failure: f.failure };
    },
  };
  return f;
}

function service(rpc: SponsorRpc, limits = { perAccountPerDay: 6, perIpPerDay: 20, perDay: 200 }, relayer = true) {
  return new SponsorService(
    { network: "testnet", contract: CONTRACT, relayer: relayer ? { accountId: "relayer.testnet", seed: relayerSeed } : null, limits },
    rpc,
    new MemoryDailyCounts(),
    () => 1_762_440_000_000,
  );
}

async function refused(p: Promise<unknown>, status: number, text: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof HttpException);
    assert.equal(e.getStatus(), status);
    assert.match(String(e.getResponse()), text);
    return true;
  });
}

test("relays a payee's confirm_escrow from the relayer, paying its gas", async () => {
  const rpc = fakeRpc();
  const s = service(rpc);
  assert.deepEqual(s.info(), { enabled: true, network: "testnet", contract: CONTRACT, methods: ["confirm_escrow", "return_escrow"] });
  const signed = sign(delegate());
  const { txHash } = await s.relay(wire(signed), "1.2.3.4");
  assert.equal(rpc.sent.length, 1);
  // The transaction is the relayer's, to the payee, carrying the payee's delegate action unchanged.
  const tx = rpc.sent[0];
  const expected = signTransaction({ signerId: "relayer.testnet", publicKey: relayerKey, nonce: 101n, receiverId: "ada.testnet", blockHash: new Uint8Array(32).fill(3), signed }, relayerSeed);
  assert.deepEqual(tx, expected.bytes);
  assert.equal(txHash, expected.hash);
});

test("relays return_escrow too, for an open or confirmed escrow", async () => {
  const rpc = fakeRpc();
  rpc.escrows.set("bob.testnet/e1", { payee: "ada.testnet", state: "confirmed", terms_hash: TERMS });
  const s = service(rpc);
  await s.relay(wire(sign(delegate({}, { methodName: "return_escrow", gas: 30_000_000_000_000n }, { owner: "bob.testnet", escrow_id: "e1" }))), "1.2.3.4");
  assert.equal(rpc.sent.length, 1);
});

test("refuses anything but the two calls on Aftercall's contract, as the contract would take them", async () => {
  const rpc = fakeRpc();
  const s = service(rpc);
  const cases: [SignedDelegate | string, RegExp][] = [
    ["not base64 !!", /server can read/],
    [sign(delegate({ receiverId: "usdc.testnet" })), /Aftercall's contract/],
    [sign(delegate({}, { methodName: "pay" })), /Only confirm_escrow and return_escrow/],
    [sign(delegate({}, { deposit: 0n })), /1 yoctoNEAR/],
    [sign(delegate({}, { deposit: 1_000_000_000_000_000_000_000_000n })), /1 yoctoNEAR/],
    [sign(delegate({}, { gas: 300_000_000_000_000n })), /more gas/],
    [sign(delegate({}, {}, { owner: "bob.testnet", escrow_id: "e1", terms_hash: TERMS, extra: "x" })), /takes escrow_id, owner, terms_hash/],
    [sign(delegate({}, {}, { owner: "bob.testnet", escrow_id: 1, terms_hash: TERMS })), /as text/],
    [{ delegate: delegate(), signature: ed25519.sign(delegateHash(delegate()), relayerSeed) }, /signature doesn't match/],
    [sign({ ...delegate(), actions: [...delegate().actions, ...delegate().actions] }), /exactly one call/],
    [sign(delegate({ nonce: 41n })), /already used/],
    [sign(delegate({ maxBlockHeight: 1_000_000n })), /expired/],
    [sign(delegate({}, {}, { owner: "bob.testnet", escrow_id: "nope", terms_hash: TERMS })), /no such escrow/],
    [sign(delegate({}, {}, { owner: "bob.testnet", escrow_id: "e1", terms_hash: "cd".repeat(32) })), /terms differ/],
  ];
  for (const [input, text] of cases) await refused(s.relay(typeof input === "string" ? input : wire(input), "1.2.3.4"), 400, text);

  // Someone else's account signing for the payee's escrow.
  const eveSeed = new Uint8Array(32).fill(5);
  rpc.keys.set(`eve.testnet/${publicKeyText(ed25519.getPublicKey(eveSeed))}`, { nonce: 0n, fullAccess: true });
  await refused(s.relay(wire(sign(delegate({ senderId: "eve.testnet", publicKey: ed25519.getPublicKey(eveSeed) }), eveSeed)), "1.2.3.4"), 400, /Only the account the escrow pays/);
  // A key that isn't on the account, and a function-call key.
  rpc.keys.delete(`ada.testnet/${publicKeyText(payeeKey)}`);
  await refused(s.relay(wire(sign(delegate())), "1.2.3.4"), 400, /isn't on the payee's account/);
  rpc.keys.set(`ada.testnet/${publicKeyText(payeeKey)}`, { nonce: 0n, fullAccess: false });
  await refused(s.relay(wire(sign(delegate())), "1.2.3.4"), 400, /full-access key/);
  rpc.keys.set(`ada.testnet/${publicKeyText(payeeKey)}`, { nonce: 0n, fullAccess: true });
  // Not open: already confirmed, or closed.
  rpc.escrows.set("bob.testnet/e1", { payee: "ada.testnet", state: "confirmed", terms_hash: TERMS });
  await refused(s.relay(wire(sign(delegate())), "1.2.3.4"), 400, /already confirmed/);
  rpc.escrows.set("bob.testnet/e1", { payee: "ada.testnet", state: "released", terms_hash: TERMS });
  await refused(s.relay(wire(sign(delegate({}, { methodName: "return_escrow", gas: 30_000_000_000_000n }, { owner: "bob.testnet", escrow_id: "e1" }))), "1.2.3.4"), 400, /closed/);

  assert.equal(rpc.sent.length, 0, "nothing refused reached NEAR");
});

test("is off without a relayer, and holds to its daily limits", async () => {
  await refused(service(fakeRpc(), undefined, false).relay(wire(sign(delegate())), "1.2.3.4"), 503, /isn't set up/);
  assert.equal(service(fakeRpc(), undefined, false).info().enabled, false);

  const rpc = fakeRpc();
  const s = service(rpc, { perAccountPerDay: 2, perIpPerDay: 3, perDay: 4 });
  await s.relay(wire(sign(delegate({ nonce: 50n }))), "1.1.1.1");
  await s.relay(wire(sign(delegate({ nonce: 51n }))), "1.1.1.1");
  await refused(s.relay(wire(sign(delegate({ nonce: 52n }))), "2.2.2.2"), 429, /This account has had its gas-free calls/);
  assert.equal(rpc.sent.length, 2);
});

test("gives each relay in flight its own relayer nonce, and reports NEAR's refusal", async () => {
  const rpc = fakeRpc();
  const s = service(rpc);
  await Promise.all([s.relay(wire(sign(delegate({ nonce: 60n }))), "1.1.1.1"), s.relay(wire(sign(delegate({ nonce: 61n }))), "1.1.1.1")]);
  const nonces = rpc.sent.map((tx) => {
    const signer = 4 + "relayer.testnet".length + 1 + 32;
    return Buffer.from(tx.subarray(signer, signer + 8)).readBigUInt64LE();
  });
  assert.deepEqual(nonces, [101n, 102n]);

  rpc.failure = { ActionError: { kind: { FunctionCallError: { ExecutionError: "Smart contract panicked: TERMS_DIFFER" } } } };
  await refused(s.relay(wire(sign(delegate({ nonce: 62n }))), "1.1.1.1"), 502, /NEAR refused it: TERMS_DIFFER/);
});
