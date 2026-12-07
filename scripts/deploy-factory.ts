// Deploys the clone-based account stack: both validators (they read a cloned account's
// configuration from its code, so earlier deployments cannot serve clones), the account
// implementation, the factory, and the common paymaster.
//
//   npm run deploy:factory:testnet
//   npm run deploy:factory:bogota
//
// It also funds the playground's funding wallet (FAUCET_PRIVATE_KEY in the env file, made here
// if missing), which drips test ETH to new playground accounts. Give the playground server that
// key; the deployer key stays here.
//
// The implementations are configured with the deployer as owner; that configuration lives in
// the implementation's own storage and is never used by a clone.
import { formatEther, getAddress, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { artifact, connect, need, saveEnv } from "./lib/connect.js";
import { FRAME_MODES } from "./lib/policy.js";

const { env, envFile, network, client, account: deployer } = await connect();
const balance = await client.getBalance({ address: deployer.address });
console.log(`deployer ${deployer.address}  balance ${formatEther(balance)} ETH`);
if (balance === 0n) throw new Error(`deployer has no funds on ${network}`);

// Explicit gas: ethrex's estimator simulates with the block gas limit and refuses once the
// deployer's balance is below 200M * gasPrice, long before the funds are actually short.
async function deploy(key: string, contract: string, args: unknown[] = [], gas = 6_000_000n, source = contract): Promise<`0x${string}`> {
  const { abi, bytecode } = artifact(contract, source);
  const hash = await client.deployContract({ abi, bytecode, args, gas });
  const { contractAddress, gasUsed, status } = await client.waitForTransactionReceipt({ hash });
  if (status !== "success") throw new Error(`${contract}: deployment reverted (out of gas at ${gas}?)`);
  if (!contractAddress) throw new Error(`${contract}: deployment mined without an address`);
  console.log(`${contract} = ${contractAddress}  (gas ${gasUsed})`);
  saveEnv(envFile, `${key}_ADDRESS`, contractAddress);
  return getAddress(contractAddress);
}

const verifier = getAddress(need(env, "SPHINCSVERIFIER_ADDRESS", "run deploy:pq first"));
const ecdsa = await deploy("ECDSAFRAMEVALIDATOR", "ECDSAFrameValidator");
await deploy("SPHINCSFRAMEVALIDATOR", "SphincsFrameValidator", [verifier]);
await deploy("ERC8286FRAMEACCOUNT", "ERC8286FrameAccount", [ecdsa, deployer.address, 3, Object.values(FRAME_MODES), 0], 16_000_000n);
await deploy("ERC8286ACCOUNTFACTORY", "ERC8286AccountFactory", [], 8_000_000n);

// The playground's one paymaster. The server holds no key for it, so this is the only place it
// is deployed; fund it here and at the faucet later (its address is in the env file). A paymaster
// already in the env file is kept (it does not depend on the contracts above); set
// REDEPLOY_PAYMASTER=1 to replace it.
const existing = env.PAYMASTER_ADDRESS ? getAddress(env.PAYMASTER_ADDRESS) : null;
if (existing && process.env.REDEPLOY_PAYMASTER !== "1" && (await client.getCode({ address: existing }))) {
  console.log(`Paymaster = ${existing}  (kept, balance ${formatEther(await client.getBalance({ address: existing }))} ETH)`);
} else {
  const paymaster = await deploy("PAYMASTER", "Paymaster", [deployer.address], 1_500_000n);
  const paymasterEth = parseEther(env.PAYMASTER_ETH ?? "1");
  const fund = await client.sendTransaction({ to: paymaster, value: paymasterEth, gas: 100_000n });
  await client.waitForTransactionReceipt({ hash: fund });
  console.log(`paymaster funded with ${formatEther(paymasterEth)} ETH; top it up at the faucet when the playground says it is low`);
}

// The funding wallet gets half of what the deployer has left, unless it still holds 0.1 ETH.
let funderKey = env.FAUCET_PRIVATE_KEY as Hex | undefined;
if (!funderKey) {
  funderKey = generatePrivateKey();
  saveEnv(envFile, "FAUCET_PRIVATE_KEY", funderKey);
}
const funder = privateKeyToAccount(funderKey).address;
const held = await client.getBalance({ address: funder });
if (held >= parseEther("0.1")) {
  console.log(`funding wallet ${funder} kept, balance ${formatEther(held)} ETH (FAUCET_PRIVATE_KEY in ${envFile})`);
} else {
  const share = (await client.getBalance({ address: deployer.address })) / 2n;
  const drip = await client.sendTransaction({ to: funder, value: share });
  await client.waitForTransactionReceipt({ hash: drip });
  console.log(`funding wallet ${funder} funded with ${formatEther(share)} ETH (FAUCET_PRIVATE_KEY in ${envFile})`);
}
