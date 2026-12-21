import { p256 } from "@noble/curves/nist";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils";
import { certificateExtensions, derUtf8, issuedBy, parseCertificate, type Certificate } from "./nvidiaChain.ts";

/**
 * Whether a container image in a TEE's attested setup file is one NEAR built: the image's
 * GitHub build attestation (a Sigstore bundle, as `actions/attest-build-provenance` makes
 * them), checked here without Sigstore's tools. A bundle passes only when:
 *
 * - its certificate was issued by Sigstore's Fulcio intermediate, whose key is pinned below;
 * - that certificate is for a GitHub Actions workflow in the image's NEAR repository;
 * - it signed an SLSA provenance statement naming exactly this image digest;
 * - the signature is in Rekor's public log: an inclusion proof up to a checkpoint signed by
 *   Rekor's pinned key, at a time when the certificate was valid.
 *
 * What it doesn't show: that the source at that commit is safe, or that the build is
 * reproducible. It shows NEAR's own CI built the image the hardware measured.
 */

/**
 * sha256 of the SubjectPublicKeyInfo (DER) of Sigstore's Fulcio intermediate
 * ("sigstore-intermediate", P-384, valid 13 Apr 2022 to 5 Oct 2031), from Sigstore's
 * trusted_root.json (github.com/sigstore/root-signing, 21 Dec 2026).
 */
export const FULCIO_INTERMEDIATE_SPKI = "c355ee53d69e68aade04e5c6cc202cfac11fbcaa67e9a2ba7a64ced2aec8ccd0";

/** The intermediate itself, DER as base64, so a leaf's chain can be checked offline. */
export const FULCIO_INTERMEDIATE =
  "MIICGjCCAaGgAwIBAgIUALnViVfnU0brJasmRkHrn/UnfaQwCgYIKoZIzj0EAwMwKjEVMBMGA1UEChMMc2lnc3RvcmUuZGV2MREwDwYDVQQDEwhzaWdzdG9yZTAeFw0yMjA0MTMyMDA2MTVaFw0zMTEwMDUxMzU2NThaMDcxFTATBgNVBAoTDHNpZ3N0b3JlLmRldjEeMBwGA1UEAxMVc2lnc3RvcmUtaW50ZXJtZWRpYXRlMHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE8RVS/ysH+NOvuDZyPIZtilgUF9NlarYpAd9HP1vBBH1U5CV77LSS7s0ZiH4nE7Hv7ptS6LvvR/STk798LVgMzLlJ4HeIfF3tHSaexLcYpSASr1kS0N/RgBJz/9jWCiXno3sweTAOBgNVHQ8BAf8EBAMCAQYwEwYDVR0lBAwwCgYIKwYBBQUHAwMwEgYDVR0TAQH/BAgwBgEB/wIBADAdBgNVHQ4EFgQU39Ppz1YkEZb5qNjpKFWixi4YZD8wHwYDVR0jBBgwFoAUWMAeX5FFpWapesyQoZMi0CrFxfowCgYIKoZIzj0EAwMDZwAwZAIwPCsQK4DYiZYDPIaDi5HFKnfxXx6ASSVmERfsynYBiX2X6SJRnZU84/9DZdnFvvxmAjBOt6QpBlc4J/0DxvkTCqpclvziL6BCCPnjdlIB3Pu3BxsPmygUY7Ii2zbdCdliiow=";

/** Rekor's log (rekor.sigstore.dev): its id, and its P-256 key as SubjectPublicKeyInfo (base64). */
export const REKOR = {
  logId: "wNI9atQGlz+VWfO6LRygH4QUfY/8W4RFwiT5i5WRgB0=",
  origin: "rekor.sigstore.dev",
  key: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE2G2Y+2tabdTV5BcGiBIx0a9fAFwrkBbmLSGtks4L3qX6yYY0zufBnhC8Ur/iy55GhWP/9A/bY2LhC30M9+RYtw==",
} as const;

const GITHUB_ACTIONS = "https://token.actions.githubusercontent.com";
/** Sigstore's Fulcio extensions, 1.3.6.1.4.1.57264.1.N, as OID hex. */
const fulcio = (n: number) => `2b0601040183bf3001${n.toString(16).padStart(2, "0")}`;
const OID = { issuer: fulcio(8), signerUri: fulcio(9), sourceRepo: fulcio(12), sourceCommit: fulcio(13), sourceRef: fulcio(14) };

/** The GitHub repository NEAR builds a `nearaidev/…` image in. Unlisted images default to `nearai/<name>`. */
const NEAR_REPOS: Readonly<Record<string, string>> = {
  "nearaidev/cloud-api": "nearai/cloud-api",
  "nearaidev/cvm-ingress": "nearai/cvm-ingress",
  "nearaidev/compose-manager": "nearai/compose-manager",
  "nearaidev/compose-manager-launcher": "nearai/compose-manager",
  "nearaidev/compose-manager-otelcol": "nearai/compose-manager",
};

/** "nearaidev/cloud-api@sha256:…" split up; a docker.io prefix and a tag before the digest are dropped. */
export function parseImage(ref: string): { name: string; digest: string } | null {
  const m = /^(?:docker\.io\/)?([a-z0-9][a-z0-9._\/-]*?)(?::[\w.-]+)?@sha256:([0-9a-f]{64})$/.exec(ref);
  return m ? { name: m[1], digest: m[2] } : null;
}

/** NEAR's repository for an image NEAR publishes, or null for anyone else's image. */
export const nearRepoOf = (name: string): string | null => (name.startsWith("nearaidev/") ? (NEAR_REPOS[name] ?? `nearai/${name.slice("nearaidev/".length)}`) : null);

/**
 * What one image's provenance came to. `unattested` (NEAR published no attestation, as for
 * builds older than its attestations) and `unchecked` (GitHub or the format got in the way)
 * are cautions: nothing was shown right, and nothing was shown wrong. Only `wrong` fails.
 */
export type Provenance =
  | { status: "built"; repo: string; workflow: string; commit: string; ref: string; loggedAt: number }
  | { status: "unattested"; why: string }
  | { status: "wrong"; why: string }
  | { status: "unchecked"; why: string };

// ---------- the pieces ----------

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/** DSSE's pre-authentication encoding: what the signature covers. */
export function pae(payloadType: string, payload: Uint8Array): Uint8Array {
  const type = utf8ToBytes(payloadType);
  return concatBytes(utf8ToBytes(`DSSEv1 ${type.length} `), type, utf8ToBytes(` ${payload.length} `), payload);
}

/** RFC 6962 audit path: whether `leaf` is entry `index` of a tree of `size` with this root. */
export function inclusionHolds(index: number, size: number, leaf: Uint8Array, proof: Uint8Array[], root: Uint8Array): boolean {
  if (!(index >= 0 && index < size)) return false;
  const node = (l: Uint8Array, r: Uint8Array) => sha256(concatBytes(new Uint8Array([1]), l, r));
  let fn = index;
  let sn = size - 1;
  let r = sha256(concatBytes(new Uint8Array([0]), leaf));
  for (const p of proof) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = node(p, r);
      if (fn % 2 === 0) while (fn % 2 === 0 && fn !== 0) {
        fn = Math.floor(fn / 2);
        sn = Math.floor(sn / 2);
      }
    } else r = node(r, p);
    fn = Math.floor(fn / 2);
    sn = Math.floor(sn / 2);
  }
  return sn === 0 && same(r, root);
}

/** A P-256 ECDSA-SHA256 signature (DER) by a SubjectPublicKeyInfo key. */
function p256Verifies(spki: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    // An uncompressed P-256 point is the last 65 bytes of its SubjectPublicKeyInfo.
    return p256.verify(signature, sha256(message), spki.subarray(spki.length - 65), { prehash: false, lowS: false, format: "der" });
  } catch {
    return false;
  }
}

/** A Rekor checkpoint (a signed note): its tree size and root, if Rekor's pinned key signed it. */
export function readCheckpoint(envelope: string): { size: number; root: Uint8Array } | null {
  const split = envelope.indexOf("\n\n");
  if (split < 0) return null;
  const body = envelope.slice(0, split + 1);
  const [origin, size, root] = body.split("\n");
  if (!origin.startsWith(`${REKOR.origin} - `) || !/^\d+$/.test(size) || !root) return null;
  const keyHint = b64(REKOR.logId).subarray(0, 4);
  const signed = envelope
    .slice(split + 2)
    .split("\n")
    .some((line) => {
      const m = new RegExp(`^\u2014 ${REKOR.origin.replace(/\./g, "\\.")} ([A-Za-z0-9+/=]+)$`).exec(line);
      if (!m) return false;
      const sig = b64(m[1]);
      return same(sig.subarray(0, 4), keyHint) && p256Verifies(b64(REKOR.key), utf8ToBytes(body), sig.subarray(4));
    });
  return signed ? { size: Number(size), root: b64(root) } : null;
}

// ---------- one bundle ----------

interface Bundle {
  mediaType?: string;
  verificationMaterial?: {
    certificate?: { rawBytes?: string };
    tlogEntries?: {
      logId?: { keyId?: string };
      kindVersion?: { kind?: string; version?: string };
      integratedTime?: string;
      canonicalizedBody?: string;
      inclusionProof?: { logIndex?: string; treeSize?: string; rootHash?: string; hashes?: string[]; checkpoint?: { envelope?: string } };
    }[];
  };
  dsseEnvelope?: { payload?: string; payloadType?: string; signatures?: { sig?: string }[] };
}

/**
 * One Sigstore bundle, for image `name@sha256:digest` built in NEAR's `repo`. Unknown formats
 * come back `unchecked`; anything that doesn't hold comes back `wrong`.
 */
export async function verifyBundle(bundle: Bundle, name: string, digest: string, repo: string): Promise<Provenance> {
  const wrong = (why: string): Provenance => ({ status: "wrong", why });
  const unchecked = (why: string): Provenance => ({ status: "unchecked", why });
  if (!bundle.mediaType?.startsWith("application/vnd.dev.sigstore.bundle")) return unchecked(`a bundle format Aftercall doesn't read (${bundle.mediaType ?? "none"})`);
  const tlog = bundle.verificationMaterial?.tlogEntries?.[0];
  if (tlog?.logId?.keyId !== REKOR.logId || tlog.kindVersion?.kind !== "dsse" || tlog.kindVersion.version !== "0.0.1") return unchecked("its log entry is in a log or format Aftercall doesn't read yet");
  const env = bundle.dsseEnvelope;
  const certText = bundle.verificationMaterial?.certificate?.rawBytes;
  const sigText = env?.signatures?.[0]?.sig;
  if (!env?.payload || env.payloadType !== "application/vnd.in-toto+json" || !certText || !sigText) return wrong("the bundle has no signed statement or certificate");

  // The statement names this exact image.
  const payload = b64(env.payload);
  let statement: { subject?: { name?: string; digest?: { sha256?: string } }[]; predicateType?: string };
  try {
    statement = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return wrong("its statement isn't JSON");
  }
  if (!statement.predicateType?.startsWith("https://slsa.dev/provenance/")) return wrong("its statement isn't build provenance");
  if (!statement.subject?.some((s) => s.digest?.sha256 === digest && [name, `docker.io/${name}`, `index.docker.io/${name}`].includes(s.name ?? ""))) return wrong(`its statement is for another image, not ${name}@sha256:${digest.slice(0, 12)}…`);

  // The certificate: Fulcio's, for a workflow in NEAR's repository.
  const certDer = b64(certText);
  let leaf: Certificate;
  let intermediate: Certificate;
  try {
    leaf = parseCertificate(certDer);
    intermediate = parseCertificate(b64(FULCIO_INTERMEDIATE));
  } catch (e) {
    return wrong(`its certificate can't be read (${e instanceof Error ? e.message : String(e)})`);
  }
  if (bytesToHex(sha256(intermediate.spki)) !== FULCIO_INTERMEDIATE_SPKI) return wrong("the pinned Fulcio intermediate doesn't match its pin");
  if (!same(leaf.issuer, intermediate.subject) || !(await issuedBy(leaf, intermediate))) return wrong("its certificate wasn't issued by Sigstore's Fulcio");
  const ext = certificateExtensions(certDer);
  const text = (oid: string) => {
    const v = ext.values.get(oid);
    return v ? derUtf8(v) : null;
  };
  const repoUrl = `https://github.com/${repo}`;
  if (text(OID.issuer) !== GITHUB_ACTIONS) return wrong("its certificate isn't for a GitHub Actions workflow");
  if (text(OID.sourceRepo) !== repoUrl) return wrong(`its certificate is for ${text(OID.sourceRepo) ?? "an unnamed repository"}, not ${repoUrl}`);
  const workflow = text(OID.signerUri) ?? "";
  if (!workflow.startsWith(`${repoUrl}/.github/workflows/`) || !ext.uris.includes(workflow)) return wrong("its certificate names a workflow outside NEAR's repository");

  // The signature over the statement, by the certificate's key.
  if (!p256Verifies(leaf.spki, pae(env.payloadType, payload), b64(sigText))) return wrong("the statement's signature doesn't match its certificate");

  // Rekor logged exactly this signature, certificate and statement, while the certificate was valid.
  let entry: { spec?: { payloadHash?: { algorithm?: string; value?: string }; signatures?: { signature?: string; verifier?: string }[] } };
  try {
    entry = JSON.parse(new TextDecoder().decode(b64(tlog.canonicalizedBody ?? "")));
  } catch {
    return wrong("its log entry can't be read");
  }
  const pem = `-----BEGIN CERTIFICATE-----\n${(toB64(certDer).match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;
  const logged = entry.spec?.signatures?.[0];
  if (entry.spec?.payloadHash?.value !== bytesToHex(sha256(payload)) || logged?.signature !== sigText || logged?.verifier !== toB64(utf8ToBytes(pem)))
    return wrong("its log entry is for another signature or statement");
  const proof = tlog.inclusionProof;
  const checkpoint = proof?.checkpoint?.envelope ? readCheckpoint(proof.checkpoint.envelope) : null;
  if (!proof || !checkpoint) return wrong("its log entry has no checkpoint signed by Rekor");
  const index = Number(proof.logIndex);
  const size = Number(proof.treeSize);
  const root = b64(proof.rootHash ?? "");
  if (size !== checkpoint.size || !same(root, checkpoint.root)) return wrong("its inclusion proof isn't for Rekor's signed checkpoint");
  if (!inclusionHolds(index, size, b64(tlog.canonicalizedBody ?? ""), (proof.hashes ?? []).map(b64), root)) return wrong("its inclusion proof doesn't lead to Rekor's root");
  const loggedAt = Number(tlog.integratedTime);
  if (!(loggedAt >= leaf.notBefore && loggedAt <= leaf.notAfter)) return wrong("it was logged when its certificate wasn't valid");

  return { status: "built", repo, workflow: workflow.slice(`${repoUrl}/`.length), commit: text(OID.sourceCommit) ?? "", ref: text(OID.sourceRef) ?? "", loggedAt };
}

/**
 * An image's provenance from GitHub's attestations for it. `answer` is GitHub's reply to
 * GET /repos/{repo}/attestations/sha256:{digest}, or null when GitHub couldn't be asked.
 * The first bundle that verifies wins; with none, the first one's reason is given.
 */
export async function provenanceFrom(answer: string | null, name: string, digest: string, repo: string): Promise<Provenance> {
  if (answer === null) return { status: "unchecked", why: "GitHub didn't answer" };
  let list: { bundle?: Bundle }[] | undefined;
  try {
    list = (JSON.parse(answer) as { attestations?: { bundle?: Bundle }[] }).attestations;
  } catch {
    return { status: "unchecked", why: "GitHub's answer can't be read" };
  }
  if (!list?.length) return { status: "unattested", why: `${repo} has published no build attestation for this digest` };
  const results = await Promise.all(list.map((a) => verifyBundle(a.bundle ?? {}, name, digest, repo)));
  return results.find((r) => r.status === "built") ?? results.find((r) => r.status === "wrong") ?? results[0];
}

/** GitHub's URL for an image's attestations in a repository. */
export const attestationsUrl = (repo: string, digest: string) => `https://api.github.com/repos/${repo}/attestations/sha256:${digest}`;

/**
 * Asks GitHub for an image's attestations, with no sign-in (60 reads an hour per address).
 * A 404 is an answer (no such repository); a rate limit, an error or no network is null.
 */
export function githubAttestations(fetchImpl: typeof fetch = fetch): (repo: string, digest: string) => Promise<string | null> {
  return async (repo, digest) => {
    try {
      const res = await fetchImpl(attestationsUrl(repo, digest), { headers: { accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(20_000) });
      return res.ok || res.status === 404 ? await res.text() : null;
    } catch {
      return null;
    }
  };
}

/** Digests never change what they name, so an image's result holds for the whole run, and longer. Only answers are kept. */
const seen = new Map<string, Provenance>();
/** Forgets every kept result (tests). */
export const forgetProvenance = () => seen.clear();

/** Every image in an attested compose file: NEAR's checked against their build attestations, others listed as they are. */
export async function imagesProvenance(
  images: string[],
  ask: ((repo: string, digest: string) => Promise<string | null>) | undefined,
): Promise<{ image: string; repo: string | null; result: Provenance | null }[]> {
  return Promise.all(
    images.map(async (image) => {
      const parsed = parseImage(image);
      const repo = parsed ? nearRepoOf(parsed.name) : null;
      if (!parsed || !repo) return { image, repo: null, result: null };
      if (!ask) return { image, repo, result: { status: "unchecked", why: "this check can't reach GitHub here" } as Provenance };
      const key = `${repo}@${parsed.digest}`;
      const known = seen.get(key);
      if (known) return { image, repo, result: known };
      const result = await provenanceFrom(await ask(repo, parsed.digest), parsed.name, parsed.digest, repo);
      if (result.status !== "unchecked") seen.set(key, result);
      return { image, repo, result };
    }),
  );
}
