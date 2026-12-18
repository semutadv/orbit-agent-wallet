// Deploy OrbitPolicy to Stellar TESTNET and prove the policy on-chain:
//   1. upload wasm + create contract + initialize (owner/agent/native XLM SAC)
//   2. owner funds the contract with 20 testnet XLM, allowlists the merchant
//   3. agent pays merchant 1 XLM            -> must succeed
//   4. agent pays a non-allowlisted address -> must be rejected by contract
//   5. agent pays merchant 3 XLM (cap 2)    -> must be rejected by contract
// Secrets come from ../.secrets.json (gitignored, mode 600). Testnet only.
import * as StellarSdk from "@stellar/stellar-sdk";
import fs from "node:fs";
import crypto from "node:crypto";

const RPC_URL = "https://soroban-testnet.stellar.org";
const rpc = new StellarSdk.rpc.Server(RPC_URL);
const horizon = new StellarSdk.Horizon.Server("https://horizon-testnet.stellar.org");
const PASSPHRASE = StellarSdk.Networks.TESTNET;
const XLM = 10_000_000n;

const secrets = JSON.parse(
  fs.readFileSync(new URL("../.secrets.json", import.meta.url), "utf8"),
);
const owner = StellarSdk.Keypair.fromSecret(secrets.owner.sec);
const agent = StellarSdk.Keypair.fromSecret(secrets.agent.sec);
const merchantPub = secrets.merchant.pub;
const strangerPub = owner.publicKey(); // not allowlisted

const addr = (a) => StellarSdk.nativeToScVal(a, { type: "address" });
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });
const bool = (b) => StellarSdk.nativeToScVal(b, { type: "bool" });

async function buildTx(sourceKp, op) {
  const account = await rpc.getAccount(sourceKp.publicKey());
  return new StellarSdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(op)
    .setTimeout(300)
    .build();
}

async function simulate(sourceKp, op) {
  const tx = await buildTx(sourceKp, op);
  return rpc.simulateTransaction(tx);
}

async function invoke(sourceKp, op, label) {
  const tx = await buildTx(sourceKp, op);
  const prepared = await rpc.prepareTransaction(tx);
  prepared.sign(sourceKp);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") {
    throw new Error(`${label}: send ERROR ${JSON.stringify(sent.errorResult)}`);
  }
  let got;
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    got = await rpc.getTransaction(sent.hash);
    if (got.status !== "NOT_FOUND") break;
  }
  console.log(`${label}: tx ${sent.hash} status ${got.status}`);
  if (got.status !== "SUCCESS") throw new Error(`${label} failed on-chain`);
  return { hash: sent.hash, result: got };
}

const call = (contractId, method, args) =>
  StellarSdk.Operation.invokeContractFunction({ contract: contractId, function: method, args });

// 1. Upload wasm
const wasm = fs.readFileSync(
  new URL(
    "../contracts/orbit-policy/target/wasm32v1-none/release/orbit_policy.wasm",
    import.meta.url,
  ),
);
console.log("wasm bytes:", wasm.length);
const uploadSim = await simulate(owner, StellarSdk.Operation.uploadContractWasm({ wasm }));
if (uploadSim.error) throw new Error(`upload sim: ${uploadSim.error}`);
const wasmHash = Buffer.from(StellarSdk.scValToNative(uploadSim.result.retval));
await invoke(owner, StellarSdk.Operation.uploadContractWasm({ wasm }), "upload wasm");
console.log("wasm hash:", wasmHash.toString("hex"));

// 2. Create contract instance
const salt = crypto.randomBytes(32);
const createOp = StellarSdk.Operation.createCustomContract({
  address: new StellarSdk.Address(owner.publicKey()),
  wasmHash,
  salt,
});
const createSim = await simulate(owner, createOp);
if (createSim.error) throw new Error(`create sim: ${createSim.error}`);
const contractId = StellarSdk.Address.fromScVal(createSim.result.retval).toString();
await invoke(owner, createOp, "create contract");
console.log("contract ID:", contractId);

// 3. Initialize: daily budget 10 XLM, per-payment cap 2 XLM, native XLM SAC
const nativeSac = StellarSdk.Asset.native().contractId(PASSPHRASE);
console.log("native XLM SAC:", nativeSac);
await invoke(
  owner,
  call(contractId, "initialize", [
    addr(owner.publicKey()),
    addr(agent.publicKey()),
    addr(nativeSac),
    i128(10n * XLM),
    i128(2n * XLM),
  ]),
  "initialize",
);

// 4. Owner funds contract with 20 testnet XLM via the SAC transfer
await invoke(
  owner,
  call(nativeSac, "transfer", [addr(owner.publicKey()), addr(contractId), i128(20n * XLM)]),
  "fund contract 20 XLM",
);

// 5. Allowlist merchant
await invoke(owner, call(contractId, "set_allowlist", [addr(merchantPub), bool(true)]), "allowlist merchant");

// 6. Agent pays merchant 1 XLM — must succeed
const merchantBefore = await horizon.loadAccount(merchantPub);
const balBefore = merchantBefore.balances.find((b) => b.asset_type === "native").balance;
const payOk = await invoke(agent, call(contractId, "pay", [addr(merchantPub), i128(XLM)]), "agent pay merchant 1 XLM");
const merchantAfter = await horizon.loadAccount(merchantPub);
const balAfter = merchantAfter.balances.find((b) => b.asset_type === "native").balance;
console.log(`merchant balance ${balBefore} -> ${balAfter} XLM (testnet)`);

// 7+8. Rejections are proven by simulation against live contract state
// (submitting them would just burn fees; the contract error is the proof).
for (const [label, dest, amount] of [
  ["pay non-allowlisted", strangerPub, XLM],
  ["pay over cap (3 XLM)", merchantPub, 3n * XLM],
]) {
  const sim = await simulate(agent, call(contractId, "pay", [addr(dest), i128(amount)]));
  console.log(`${label}: simulation error = ${sim.error ?? "(none!)"}`);
  if (!sim.error) throw new Error(`${label} was NOT rejected`);
}

const proof = {
  network: "stellar-testnet",
  contractId,
  wasmHash: wasmHash.toString("hex"),
  nativeSac,
  owner: owner.publicKey(),
  agent: agent.publicKey(),
  merchant: merchantPub,
  payTx: payOk.hash,
  deployedAt: new Date().toISOString(),
};
fs.writeFileSync(new URL("../testnet-proof.json", import.meta.url), JSON.stringify(proof, null, 2));
console.log("proof written to testnet-proof.json");
console.log(JSON.stringify(proof, null, 2));
