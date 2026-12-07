// leanSPHINCS signing, with leanVM's own signer: `signer.wasm` is leanEthereum/leanVM's
// `lean_sphincs` crate, unmodified, behind a four-function C interface, as slice-so/wallet
// builds it (packages/wallet/lean-sphincs @ 320b4269d5; MIT, see LICENSE-MIT here). Its
// signatures are what LeanSphincsVerifier (src/pq/LeanSphincsVerifier.sol) checks.
//
// A key is a 32-byte seed. Its public key is PK.seed(16) || PK.root(16), and it signs a
// 32-byte message with a 7,740-byte signature. The module imports nothing and keeps one buffer:
// seed (32) | message (32) | public key (32) | signature (7,740).

export const LEAN_SPHINCS_KEY_LEN = 32;
export const LEAN_SPHINCS_SIG_LEN = 7740;

const MESSAGE_AT = 32;
const PUBLIC_KEY_AT = 64;
const SIGNATURE_AT = 96;

interface Exports {
  memory: WebAssembly.Memory;
  buffer: () => number;
  buffer_len: () => number;
  ls_keygen: () => void;
  ls_sign: () => void;
  ls_verify: () => number;
  clear: () => void;
}

export interface LeanSphincs {
  /** The seed's public key: PK.seed(16) || PK.root(16). */
  publicKey(seed: Uint8Array): Uint8Array;
  /** The seed's signature of a 32-byte message, checked under `publicKey` before it is returned. */
  sign(seed: Uint8Array, message: Uint8Array, publicKey: Uint8Array): Uint8Array;
  verify(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean;
}

/** Instantiates the signer from its bytes, or from the module already compiled. */
export async function loadLeanSphincs(wasm: BufferSource | WebAssembly.Module): Promise<LeanSphincs> {
  const module = wasm instanceof WebAssembly.Module ? wasm : await WebAssembly.compile(wasm);
  const x = (await WebAssembly.instantiate(module, {})).exports as unknown as Exports;
  const io = () => new Uint8Array(x.memory.buffer, x.buffer(), x.buffer_len());
  const length = (what: string, bytes: Uint8Array, n: number) => {
    if (bytes.length !== n) throw new Error(`a leanSPHINCS ${what} is ${n} bytes`);
  };
  // Every call writes what it needs, works, and zeroes the buffer, where the seed was.
  const run = <T>(work: () => T): T => {
    try {
      return work();
    } finally {
      x.clear();
    }
  };
  return {
    publicKey: (seed) =>
      run(() => {
        length("seed", seed, 32);
        io().set(seed);
        x.ls_keygen();
        return io().slice(PUBLIC_KEY_AT, PUBLIC_KEY_AT + LEAN_SPHINCS_KEY_LEN);
      }),
    sign: (seed, message, publicKey) =>
      run(() => {
        length("seed", seed, 32);
        length("message", message, 32);
        length("public key", publicKey, LEAN_SPHINCS_KEY_LEN);
        io().set(seed);
        io().set(message, MESSAGE_AT);
        x.ls_sign();
        io().set(publicKey, PUBLIC_KEY_AT);
        if (x.ls_verify() !== 1) throw new Error("the leanSPHINCS signature does not verify under this key");
        return io().slice(SIGNATURE_AT, SIGNATURE_AT + LEAN_SPHINCS_SIG_LEN);
      }),
    verify: (publicKey, message, signature) =>
      run(() => {
        if (publicKey.length !== LEAN_SPHINCS_KEY_LEN || message.length !== 32 || signature.length !== LEAN_SPHINCS_SIG_LEN) return false;
        io().set(message, MESSAGE_AT);
        io().set(publicKey, PUBLIC_KEY_AT);
        io().set(signature, SIGNATURE_AT);
        return x.ls_verify() === 1;
      }),
  };
}
