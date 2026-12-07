// Post-quantum keys for the playground. A leanSPHINCS (hash-based) key is generated in the
// browser and kept in localStorage; there is no wallet that can hold one yet. The account's
// validator checks a leanSPHINCS signature over the transaction's sig_hash with
// LeanSphincsVerifier, so an account owned this way has no elliptic-curve key anywhere on its
// approval path. Signing runs leanVM's own signer, compiled to WebAssembly (./pq/lean-sphincs).
//
// Demo storage: the seed sits unprotected in this browser. Test funds only.

import { bytesToHex, hexToBytes } from "viem";
import { LEAN_SPHINCS_SIG_LEN, loadLeanSphincs, type LeanSphincs } from "./pq/lean-sphincs";
import signerUrl from "./pq/lean-sphincs/signer.wasm?url";

export interface PqKey {
  /** The 32-byte seed, hex. Everything else derives from it. */
  secret: string;
  /** PK.seed: 16 bytes, left-aligned in a word. */
  pkSeed: string;
  /** PK.root: 16 bytes, left-aligned in a word. The key's name in the UI. */
  pkRoot: string;
  /** ISO timestamp. */
  created: string;
}

// sphincs-g keys, which the playground used before, stay under their old name: their secrets
// would give other keys under leanSPHINCS, and no account they own can be signed for any more.
const STORE = "erc8286-lean-sphincs-keys";
const listeners = new Set<() => void>();
let cache: PqKey[] | null = null;

function read(): PqKey[] {
  if (cache) return cache;
  try {
    const raw = localStorage.getItem(STORE);
    cache = raw ? (JSON.parse(raw) as PqKey[]) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function write(keys: PqKey[]): void {
  cache = keys;
  try {
    localStorage.setItem(STORE, JSON.stringify(keys));
  } catch {
    // Private window or blocked storage: the key lives for this page load only.
  }
  listeners.forEach((l) => l());
}

export const pqKeys = (): PqKey[] => read();
export const onPqKeysChanged = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

let signer: Promise<LeanSphincs> | null = null;
/** The WebAssembly signer, fetched and instantiated on first use. */
function leanSphincs(): Promise<LeanSphincs> {
  signer ??= fetch(signerUrl)
    .then((r) => r.arrayBuffer())
    .then((bytes) => loadLeanSphincs(bytes))
    .catch((e) => {
      signer = null;
      throw e;
    });
  return signer;
}

/** The public key's two halves, each left-aligned in a word, as the server and the account take them. */
const halves = (pk: Uint8Array) => ({
  pkSeed: `${bytesToHex(pk.slice(0, 16))}${"0".repeat(32)}`,
  pkRoot: `${bytesToHex(pk.slice(16, 32))}${"0".repeat(32)}`,
});
const publicKeyOf = (key: PqKey) => hexToBytes(`0x${key.pkSeed.slice(2, 34)}${key.pkRoot.slice(2, 34)}`);

/** Generates a key: a random seed, and the public key leanSPHINCS derives from it (tens of ms). */
export async function createPqKey(): Promise<PqKey> {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const pk = (await leanSphincs()).publicKey(seed);
  const key: PqKey = { secret: bytesToHex(seed), ...halves(pk), created: new Date().toISOString() };
  write([key, ...read()]);
  return key;
}

export function forgetPqKey(pkRoot: string): void {
  write(read().filter((k) => k.pkRoot !== pkRoot));
}

export const findPqKey = (pkRoot: string | null | undefined): PqKey | null =>
  pkRoot ? (read().find((k) => k.pkRoot.toLowerCase() === pkRoot.toLowerCase()) ?? null) : null;

/** Signs a 32-byte digest: about 100 ms of hashing. The signer checks the signature under the
 * key's public key before returning it. */
export async function pqSign(key: PqKey, digest: string): Promise<`0x${string}`> {
  const ls = await leanSphincs();
  await new Promise((r) => setTimeout(r, 30)); // let the UI paint first
  return bytesToHex(ls.sign(hexToBytes(key.secret as `0x${string}`), hexToBytes(digest as `0x${string}`), publicKeyOf(key)));
}

/** The signature size, for the tooltip. */
export const PQ_SIG_BYTES = LEAN_SPHINCS_SIG_LEN;
