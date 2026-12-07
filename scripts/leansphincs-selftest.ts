// Checks the leanSPHINCS path end to end, on Hardhat's in-process EVM:
//
//   - the signer (site/src/lib/pq/lean-sphincs/signer.wasm) reproduces EthLib's known-answer key
//     and signature;
//   - LeanSphincsVerifier, as this repo compiles it, gives every EthLib verification vector its
//     expected verdict, accepts a fresh signature and refuses it with one bit flipped;
//   - preverification: the factory creates an account and SphincsFrameValidator records a
//     digest its owner signed, and refuses one it did not.
//
//   npm run test:leansphincs
//
// The vectors are ethereum/EthLib's (CC0-1.0), as slice-so/wallet keeps them
// (packages/contracts/test/fixtures/leanSphincs.json @ 320b4269d5).
import { readFileSync } from "node:fs";
import { network } from "hardhat";
import { bytesToHex, encodeAbiParameters, encodeFunctionData, encodePacked, hexToBytes, keccak256, toHex, type AbiParameter, type Hex } from "viem";
import { loadLeanSphincs } from "../site/src/lib/pq/lean-sphincs/index.js";
import { artifact } from "./lib/connect.js";
import { FRAME_MODES } from "./lib/policy.js";

interface Case {
  name: string;
  publicKey: Hex;
  message: Hex;
  signature: Hex;
  valid: boolean;
}
const fx = JSON.parse(readFileSync("scripts/fixtures/lean-sphincs.json", "utf8")) as { signer: Omit<Case, "name" | "valid"> & { seed: Hex }; cases: Case[] };

let failures = 0;
const check = (what: string, ok: boolean) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

// The signer.
const ls = await loadLeanSphincs(readFileSync("site/src/lib/pq/lean-sphincs/signer.wasm"));
const kat = fx.signer;
const pk = ls.publicKey(hexToBytes(kat.seed));
check("signer: known-answer public key", bytesToHex(pk) === kat.publicKey);
check("signer: known-answer signature", bytesToHex(ls.sign(hexToBytes(kat.seed), hexToBytes(kat.message), pk)) === kat.signature);

// The verifier.
const { provider } = await network.getOrCreate();
const [from] = (await provider.request({ method: "eth_accounts" })) as Hex[];
const { abi, bytecode } = artifact("LeanSphincsVerifier", "pq/LeanSphincsVerifier");
const deployHash = (await provider.request({ method: "eth_sendTransaction", params: [{ from, data: bytecode, gas: toHex(5_000_000) }] })) as Hex;
const { contractAddress: verifier } = (await provider.request({ method: "eth_getTransactionReceipt", params: [deployHash] })) as { contractAddress: Hex };
const SELECTOR = "0x024ad318"; // IERC7913SignatureVerifier.verify(bytes,bytes32,bytes)

const call = (c: Pick<Case, "publicKey" | "message" | "signature">) => {
  const data = encodeFunctionData({ abi, functionName: "verify", args: [c.publicKey, c.message, c.signature] });
  return {
    answer: provider.request({ method: "eth_call", params: [{ to: verifier, data }, "latest"] }) as Promise<Hex>,
    gas: provider.request({ method: "eth_estimateGas", params: [{ to: verifier, data }] }) as Promise<Hex>,
  };
};
const accepts = async (c: Pick<Case, "publicKey" | "message" | "signature">) => (await call(c).answer).slice(0, 10) === SELECTOR;

for (const c of fx.cases) check(`verifier: ${c.name} -> ${c.valid ? "valid" : "invalid"}`, (await accepts(c)) === c.valid);

const seed = hexToBytes(keccak256(toHex("erc8286 leansphincs selftest")));
const key = ls.publicKey(seed);
const message = keccak256(toHex("a sig_hash"));
const fresh = { publicKey: bytesToHex(key), message, signature: bytesToHex(ls.sign(seed, hexToBytes(message), key)) };
check("verifier: a fresh signature", await accepts(fresh));
const flipped = hexToBytes(fresh.signature);
flipped[4000] = flipped[4000]! ^ 1;
check("verifier: the same signature, one bit flipped", !(await accepts({ ...fresh, signature: bytesToHex(flipped) })));
console.log(`gas for one verification call: ${Number(await call(fresh).gas)}`);

// Preverification: the factory creates a clone owned by `key` and hands SphincsFrameValidator
// the owner's signature of a digest, which it records in the account's storage.
type Receipt = { status: Hex; contractAddress: Hex; gasUsed: Hex };
const send = async (to: Hex | undefined, data: Hex): Promise<Receipt> => {
  try {
    const hash = (await provider.request({ method: "eth_sendTransaction", params: [{ from, to, data, gas: toHex(15_000_000) }] })) as Hex;
    return (await provider.request({ method: "eth_getTransactionReceipt", params: [hash] })) as Receipt;
  } catch {
    // The in-process network throws on a reverted transaction rather than mining it.
    return { status: "0x0", contractAddress: "0x", gasUsed: "0x0" };
  }
};
const deployed = async (name: string, source: string, args: unknown[] = []) => {
  const a = artifact(name, source);
  const data = a.bytecode + (args.length ? encodeAbiParameters((a.abi.find((x) => x.type === "constructor") as unknown as { inputs: readonly AbiParameter[] }).inputs, args).slice(2) : "");
  const r = await send(undefined, data as Hex);
  if (r.status !== "0x1") throw new Error(`${name}: deployment reverted`);
  return { address: r.contractAddress, abi: a.abi };
};
const validator = await deployed("SphincsFrameValidator", "SphincsFrameValidator", [verifier]);
const ecdsa = await deployed("ECDSAFrameValidator", "ECDSAFrameValidator");
const impl = await deployed("ERC8286FrameAccount", "ERC8286FrameAccount", [ecdsa.address, from, 3, Object.values(FRAME_MODES), 0]);
const factory = await deployed("ERC8286AccountFactory", "ERC8286AccountFactory");
const args = encodePacked(["address", "uint8", "uint8", "uint8", "bytes"], [validator.address, 3, 0x0f, 0, bytesToHex(key)]);
const salt = keccak256(toHex("selftest account"));
const account = (await provider.request({ method: "eth_call", params: [{ to: factory.address, data: encodeFunctionData({ abi: factory.abi, functionName: "predict", args: [impl.address, args, salt] }) }, "latest"] })) as Hex;
const acct = `0x${account.slice(26)}` as Hex;
const preverify = (digest: Hex, proof: Hex) => send(factory.address, encodeFunctionData({ abi: factory.abi, functionName: "createAccountAndPreverify", args: [impl.address, args, salt, validator.address, digest, proof] }));
const recorded = async (digest: Hex) => {
  // The record is in the account's storage, under the validator's ERC-7201 slot + 2.
  const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [digest, BigInt("0x13be87145d8918acf8bd0fe085758eda945ae7d6045ca14ce964e4eef4fbcf02")]));
  return BigInt((await provider.request({ method: "eth_getStorageAt", params: [acct, slot, "latest"] })) as Hex) === 1n;
};
const bad = await preverify(message, bytesToHex(flipped));
check("preverify: a flipped signature is refused, and creates nothing", bad.status === "0x0" && ((await provider.request({ method: "eth_getCode", params: [acct, "latest"] })) as Hex) === "0x");
const first = await preverify(message, fresh.signature);
check(`preverify: creates the account and records the digest (gas ${Number(first.gasUsed)})`, first.status === "0x1" && (await recorded(message)));
const message2 = keccak256(toHex("another sig_hash"));
const second = await preverify(message2, bytesToHex(ls.sign(seed, hexToBytes(message2), key)));
check(`preverify: on an existing account (gas ${Number(second.gasUsed)})`, second.status === "0x1" && (await recorded(message2)));
check("preverify: nothing recorded for an unsigned digest", !(await recorded(keccak256(toHex("never signed")))));

console.log(failures === 0 ? "\nall checks passed" : `\n${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
