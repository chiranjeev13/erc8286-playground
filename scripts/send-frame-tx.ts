// Builds, simulates, and optionally submits an ERC-8286 frame transaction (type 0x06).
//
//   npm run send
//
// What it sends is set by the constants below -- `hardhat run` forwards no positional
// arguments, so edit them in place.
//
// Unlike the devnet's self-verified transfer (where the sender is an EOA and the protocol's
// default code checks the envelope signature), the sender here is an ERC8286FrameAccount:
//
//   frame[0] VERIFY (mode 1), target = the account, flags 0x03
//            data = abi.encodeCall(verify, r(32) || s(32) || v(1))
//            the validator is nonce_keys[0]
//            -> account.verify() delegatecalls the installed module, masks the returned
//               scope with the frame's allowed_scope, and APPROVEs.
//   frame[1] SENDER (mode 2), target = recipient, value = amount
//            -> executes as tx.sender (the account).
//
// The envelope's `signatures` list is empty: authorization is the account's APPROVE, not an
// outer signature.
import {
  bytesToHex,
  encodeFunctionData,
  formatEther,
  getAddress,
  hexToBytes,
  size,
  type Hex,
} from "viem";
import { ECDSA_SIG_LEN, Frame, FrameMode, FrameTx, KEYED_NONCE_STATE_GAS, authDigest, maxFeeFor, nonceManagerFor, nonceSlot, placeholder, witnessRef, witnessSig } from "./lib/frametx.js";
import { connect, need, simulate, type TypedReceipt } from "./lib/connect.js";

const APPROVE_SCOPE_EXECUTION_AND_PAYMENT = 0x03;

/** The account's `verify(bytes)`, reached as an ordinary ABI-encoded call. */
const VERIFY_ABI = [
  { type: "function", name: "verify", inputs: [{ type: "bytes" }], outputs: [] },
] as const;

/**
 * The devnet's sibling RPCs. Frame transactions propagate by full broadcast and not via
 * GetPooledTransactions, so an unlucky submission can sit in one node's mempool while
 * another builds blocks without it.
 */
function peerRpcs(url: string): string[] {
  const match = /^(https?:\/\/)rpc(\d)\.(.+)$/.exec(url);
  if (match === null) return [];
  const [, scheme, index, host] = match;
  return ["1", "2", "3"]
    .filter((i) => i !== index)
    .map((i) => `${scheme}rpc${i}.${host}`);
}

async function sendRaw(url: string, rawTx: string): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_sendRawTransaction",
      params: [rawTx],
    }),
  });
  const body = (await response.json()) as { error?: { message: string } };
  if (body.error !== undefined) throw new Error(body.error.message);
}

/** Recipient of the SENDER frame's transfer. */
const to = getAddress("0x000000000000000000000000000000000000dEaD");
/** Wei to transfer. */
const amount = 1_000_000_000_000_000n;
/** Submit it, rather than simulating only (`SUBMIT=1 npm run send` also does). */
const submit: boolean = process.env.SUBMIT === "1";
/** Corrupt the signature on purpose, as a negative control. */
const badSig: boolean = false;
/** Submit even if the prefix simulation says invalid. */
const force: boolean = false;

const { env, client, account: owner, chainId } = await connect();
const hint = "run `npm run deploy` first";
const account = getAddress(need(env, "ERC8286FRAMEACCOUNT_ADDRESS", hint));
const validator = getAddress(need(env, "ECDSAFRAMEVALIDATOR_ADDRESS", hint));

// EIP-8250: the account selects its validator from nonce_keys[0], and the key set is part
// of the signed envelope, so a relayer cannot substitute another validator.
const nonceKeys = [BigInt(validator)];

// A keyed nonce has its own sequence in NONCE_MANAGER.
const stored = await client.getStorageAt({
  address: nonceManagerFor(chainId),
  slot: nonceSlot(account, nonceKeys[0]!),
});
const nonce = Number(BigInt(stored ?? "0x0"));
const balance = await client.getBalance({ address: account });
const block = await client.getBlock();
const maxPriorityFee = 1_000_000_000n;
// max_fee is a budget for the whole transaction (EIP-8141), sized below from its max_gas.
let maxFee = 0n;

console.log(`account   ${account}  balance ${formatEther(balance)} ETH  nonce ${nonce}`);
console.log(`validator ${validator}  owner ${owner.address}  nonce_seq ${nonce}`);

const senderFrame = new Frame({
  mode: FrameMode.SENDER,
  target: to,
  gasLimit: 30_000,
  // EIP-8037: a transfer that creates the recipient account pays 120 state bytes.
  stateGasLimit: 200_000,
  value: amount,
});

// The signature rides in an ARBITRARY entry whose bytes sig_hash elides (keeping only their
// length), so the transaction is built once with a placeholder as long as the signature,
// signed, and rebuilt with it; the hash it signs does not move.
// The VERIFY frame's data only names that entry, through the account's verify(bytes).
const build = (signature?: Hex) =>
  new FrameTx({
    chainId,
    nonceKeys,
    nonceSeq: nonce,
    sender: account,
    frames: [
      new Frame({
        mode: FrameMode.VERIFY,
        flags: APPROVE_SCOPE_EXECUTION_AND_PAYMENT,
        target: account,
        gasLimit: 200_000,
        stateGasLimit: KEYED_NONCE_STATE_GAS,
        data: encodeFunctionData({ abi: VERIFY_ABI, functionName: "verify", args: [witnessRef()] }),
      }),
      senderFrame,
    ],
    signatures: [witnessSig(signature ?? placeholder(ECDSA_SIG_LEN))],
    maxPriorityFee,
    maxFee,
  });

maxFee = maxFeeFor(build(), block.baseFeePerGas ?? 0n, maxPriorityFee);
const digest = authDigest(build());
// ECDSAFrameValidator reads r(32) || s(32) || v(1) and hands them to ecrecover, which wants
// v in {27,28} -- which is exactly what a viem account's `sign` serializes.
let frameSig: Hex = await owner.sign({ hash: digest });
if (badSig) {
  const bytes = hexToBytes(frameSig);
  bytes[0] = (bytes[0] ?? 0) ^ 0xff; // corrupt r so ecrecover yields a different signer
  frameSig = bytesToHex(bytes);
  console.log("BAD_SIG: signature corrupted on purpose");
}
const tx = build(frameSig);

const raw = tx.raw();
console.log(`auth_digest ${digest}`);
console.log(`raw type-0x06 tx: ${size(raw)} bytes`);

// eth_call cannot represent a frame transaction, so ethrex exposes a dedicated dry-run that
// takes the exact bytes eth_sendRawTransaction would. `valid` covers only the EIP-8141
// validation prefix -- necessary for admission, not sufficient.
// `null` where the endpoint has no dry-run (see `simulate`); the transaction then goes out
// unsimulated, and the receipt is the only verdict.
const sim = await simulate(client, raw);
if (sim !== null) {
  console.log("\n--- ethrex_simulateFrameTransaction ---");
  console.log(JSON.stringify(sim, null, 2));
  if (!sim.valid) {
    console.log(`\nINVALID: ${sim.violation}`);
    if (!(force && submit)) process.exit(1);
    console.log("FORCE: submitting anyway");
  }
}

if (!submit) {
  console.log("\nsimulation only; set `submit` to send");
  process.exit(0);
}

let hash: Hex;
try {
  hash = await client.sendRawTransaction({ serializedTransaction: raw });
} catch (e) {
  const message = e instanceof Error ? e.message : String(e);
  console.log(`\nSUBMIT REJECTED: ${message}`);
  process.exit(1);
}
console.log(`\nsubmitted: ${hash}`);

// Frame-tx gossip between the devnet nodes is best-effort, so a transaction submitted to
// one node may never reach the one that builds the next block. Re-submitting the identical
// bytes to the peers is idempotent (same hash) and is what the devnet guide prescribes.
const peers = peerRpcs(env.DEVNET_RPC ?? "");
if (peers.length > 0) {
  const results = await Promise.allSettled(peers.map((url) => sendRaw(url, raw)));
  const accepted = results.filter((r) => r.status === "fulfilled").length;
  console.log(`also broadcast to ${accepted}/${peers.length} peer RPC(s)`);
}

for (let i = 0; i < 30; i++) {
  // Fetched raw: viem's receipt formatter knows nothing of `payer` or `frameReceipts`, and
  // a type-0x06 receipt is not one of the types it can name.
  const receipt: TypedReceipt | null = await client.request({
    method: "eth_getTransactionReceipt",
    params: [hash],
  });
  if (receipt !== null) {
    console.log(
      `MINED block=${Number(receipt.blockNumber)} type=${receipt.type} ` +
        `status=${receipt.status} payer=${receipt.payer}`,
    );
    console.log(JSON.stringify(receipt.frameReceipts, null, 2));
    process.exit(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 2000));
}
console.log("not mined within timeout");
process.exit(1);
