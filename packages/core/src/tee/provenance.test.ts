import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sha256 } from "@noble/hashes/sha256";
import test from "node:test";
import { forgetProvenance, inclusionHolds, nearRepoOf, parseImage, provenanceFrom, verifyBundle } from "./provenance.ts";
import { imageDigests } from "./checks.ts";

// GitHub's answer for the cloud-api image NEAR AI's gateway ran on 21 Dec 2026, as fetched.
const ANSWER = readFileSync(new URL("./fixtures/github-attestation-cloud-api.json", import.meta.url), "utf8");
const DIGEST = "1742389d668462b3f11a01958b766934625734459cf20ff29d8c78a21147c1c9";
const NAME = "nearaidev/cloud-api";
const REPO = "nearai/cloud-api";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const bundle = (): any => JSON.parse(ANSWER).attestations[0].bundle;
const flip = (b64: string, at = 20) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  bytes[at] ^= 1;
  return btoa(String.fromCharCode(...bytes));
};

test("NEAR's real build attestation for the gateway's image verifies, from certificate to Rekor's log", async () => {
  const p = await provenanceFrom(ANSWER, NAME, DIGEST, REPO);
  assert.deepEqual(p, {
    status: "built",
    repo: REPO,
    workflow: ".github/workflows/build.yml@refs/heads/main",
    commit: "9b16f5ffc82e481a6e1480be8920cf486f9fad0d",
    ref: "refs/heads/main",
    loggedAt: 1797622378,
  });
});

test("the same attestation doesn't vouch for another digest, image or repository", async () => {
  const other = await provenanceFrom(ANSWER, NAME, "0".repeat(64), REPO);
  assert.equal(other.status, "wrong");
  assert.match((other as { why: string }).why, /another image/);
  assert.equal((await provenanceFrom(ANSWER, "nearaidev/cvm-ingress", DIGEST, "nearai/cvm-ingress")).status, "wrong");
  const p = await provenanceFrom(ANSWER, NAME, DIGEST, "nearai/other");
  assert.equal(p.status, "wrong");
  assert.match((p as { why: string }).why, /not https:\/\/github.com\/nearai\/other/);
});

test("any change to the statement, its signature, the log proof or the checkpoint fails it", async () => {
  const cases: [string, (b: ReturnType<typeof bundle>) => void, RegExp][] = [
    ["statement", (b) => (b.dsseEnvelope.payload = flip(b.dsseEnvelope.payload, 200)), /signature|statement|JSON|another image/],
    ["signature", (b) => (b.dsseEnvelope.signatures[0].sig = flip(b.dsseEnvelope.signatures[0].sig, 40)), /signature/],
    ["certificate", (b) => (b.verificationMaterial.certificate.rawBytes = flip(b.verificationMaterial.certificate.rawBytes, 300)), /certificate/],
    ["inclusion proof", (b) => (b.verificationMaterial.tlogEntries[0].inclusionProof.hashes[3] = flip(b.verificationMaterial.tlogEntries[0].inclusionProof.hashes[3], 5)), /inclusion proof/],
    ["root", (b) => (b.verificationMaterial.tlogEntries[0].inclusionProof.rootHash = flip(b.verificationMaterial.tlogEntries[0].inclusionProof.rootHash, 5)), /checkpoint/],
    [
      "checkpoint signature",
      (b) => {
        const p = b.verificationMaterial.tlogEntries[0].inclusionProof.checkpoint;
        p.envelope = p.envelope.replace(/(\u2014 rekor\.sigstore\.dev )([A-Za-z0-9+/=]+)/, (_: string, a: string, s: string) => a + flip(s, 30));
      },
      /checkpoint signed by Rekor/,
    ],
    ["log time", (b) => (b.verificationMaterial.tlogEntries[0].integratedTime = "1797000000"), /logged when its certificate wasn't valid/],
    ["log entry", (b) => (b.verificationMaterial.tlogEntries[0].canonicalizedBody = flip(b.verificationMaterial.tlogEntries[0].canonicalizedBody, 60)), /log entry/],
  ];
  for (const [what, change, why] of cases) {
    const b = bundle();
    change(b);
    const p = await verifyBundle(b, NAME, DIGEST, REPO);
    assert.equal(p.status, "wrong", what);
    assert.match((p as { why: string }).why, why, what);
  }
});

test("no attestation is unattested; no answer or an unknown format is unchecked: cautions, not passes", async () => {
  assert.equal((await provenanceFrom('{"attestations":[]}', NAME, DIGEST, REPO)).status, "unattested");
  assert.deepEqual(await provenanceFrom(null, NAME, DIGEST, REPO), { status: "unchecked", why: "GitHub didn't answer" });
  assert.equal((await provenanceFrom("not json", NAME, DIGEST, REPO)).status, "unchecked");
  const b = bundle();
  b.verificationMaterial.tlogEntries[0].kindVersion.version = "0.0.2";
  assert.equal((await verifyBundle(b, NAME, DIGEST, REPO)).status, "unchecked");
});

test("images are named without the compose file's variable defaults, and NEAR's map to its repositories", async () => {
  const compose = "image: ${COMPOSE_MANAGER_IMAGE:-nearaidev/compose-manager@sha256:" + "a".repeat(64) + "}\nimage: alpine:3.20@sha256:" + "b".repeat(64);
  assert.deepEqual(imageDigests(compose), [`nearaidev/compose-manager@sha256:${"a".repeat(64)}`, `alpine:3.20@sha256:${"b".repeat(64)}`]);
  assert.deepEqual(parseImage(`alpine:3.20@sha256:${"b".repeat(64)}`), { name: "alpine", digest: "b".repeat(64) });
  assert.equal(nearRepoOf("nearaidev/compose-manager-launcher"), "nearai/compose-manager");
  assert.equal(nearRepoOf("nearaidev/new-thing"), "nearai/new-thing");
  assert.equal(nearRepoOf("alpine"), null);
});

test("an RFC 6962 inclusion proof", async () => {
  const leafHash = (d: Uint8Array) => sha256(new Uint8Array([0, ...d]));
  const node = (l: Uint8Array, r: Uint8Array) => sha256(new Uint8Array([1, ...l, ...r]));
  const [a, b, c] = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
  const root = node(node(leafHash(a), leafHash(b)), leafHash(c));
  assert.ok(inclusionHolds(2, 3, c, [node(leafHash(a), leafHash(b))], root));
  assert.ok(inclusionHolds(0, 3, a, [leafHash(b), leafHash(c)], root));
  assert.ok(!inclusionHolds(1, 3, a, [leafHash(b), leafHash(c)], root));
  assert.ok(!inclusionHolds(3, 3, c, [], root));
});

test("the images check: a forged bundle fails it, an unattested NEAR image is a caution, others are listed", async () => {
  const { imagesCheck } = await import("./checks.ts");
  const compose = [`image: ${NAME}@sha256:${DIGEST}`, `image: nearaidev/compose-manager-launcher@sha256:${"c".repeat(64)}`, `image: alpine@sha256:${"d".repeat(64)}`].join("\n");
  const att = { info: { tcb_info: { app_compose: compose } } };
  const where = { scope: "gateway" as const };
  const ask = async (repo: string) => (repo === REPO ? ANSWER : '{"attestations":[]}');
  const c = await imagesCheck(att, where, ask);
  assert.equal(c.ok, true);
  assert.equal(c.caution, true);
  assert.match(c.detail, /cloud-api@sha256:1742389d6684… built by nearai\/cloud-api \(build\.yml, main, commit 9b16f5f\)/);
  assert.match(c.detail, /compose-manager-launcher@sha256:cccccccccccc…: nearai\/compose-manager has published no build attestation/);
  assert.match(c.detail, /Other publishers' images, not checked: alpine$/);

  forgetProvenance();
  const forged = JSON.parse(ANSWER);
  forged.attestations[0].bundle.dsseEnvelope.signatures[0].sig = flip(forged.attestations[0].bundle.dsseEnvelope.signatures[0].sig, 40);
  const bad = await imagesCheck({ info: { tcb_info: { app_compose: `image: ${NAME}@sha256:${DIGEST}` } } }, { scope: "model", model: "M" }, async () => JSON.stringify(forged));
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /signature doesn't match/);

  const none = await imagesCheck(att, where, undefined);
  assert.equal(none.ok, true);
  assert.equal(none.caution, true);
  assert.match(none.detail, /not checked, this check can't reach GitHub here/);
});
