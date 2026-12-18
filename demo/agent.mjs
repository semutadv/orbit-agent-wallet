// x402 demo agent client for Orbit Agent Wallet.
//
// Flow: GET resource -> HTTP 402 + payment requirements -> check the
// OrbitPolicy rules (live contract state via RPC simulation when reachable)
// -> if policy rejects, STOP before paying -> otherwise build a signed
// payment proof and retry with X-PAYMENT -> HTTP 200 + resource.
//
// Default settlement is SIMULATED: the proof carries the agent's signed
// authorization plus the result of simulating OrbitPolicy.pay() against
// live testnet state. Nothing is broadcast, no funds move.
//
// Live-pay mode (real testnet payment through the policy contract) is
// OFF by default and double-gated: it needs BOTH the --live-pay flag AND
// ORBIT_LIVE_PAY=1, and reads the agent secret from ../.secrets.json
// (gitignored). It is documented here but not exercised by the demo runner.
//
// Run standalone:  node demo/agent.mjs http://localhost:4021/premium-report
import crypto from "node:crypto";
import fs from "node:fs";
import * as StellarSdk from "@stellar/stellar-sdk";
import { readPolicyState, checkPolicy, simulatePay, xlm, CONTRACT_ID, RPC_URL, PASSPHRASE } from "./policy.mjs";
import { canonicalProof } from "./merchant.mjs";

async function livePay(payTo, amountStroops, log) {
  // Real testnet settlement: invoke OrbitPolicy.pay() signed by the agent
  // key. Only reachable behind --live-pay + ORBIT_LIVE_PAY=1.
  const secrets = JSON.parse(fs.readFileSync(new URL("../.secrets.json", import.meta.url), "utf8"));
  const agentKp = StellarSdk.Keypair.fromSecret(secrets.agent.sec);
  const rpc = new StellarSdk.rpc.Server(RPC_URL, { timeout: 20000 });
  const account = await rpc.getAccount(agentKp.publicKey());
  const tx = new StellarSdk.TransactionBuilder(account, { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(StellarSdk.Operation.invokeContractFunction({
      contract: CONTRACT_ID,
      function: "pay",
      args: [
        StellarSdk.nativeToScVal(payTo, { type: "address" }),
        StellarSdk.nativeToScVal(BigInt(amountStroops), { type: "i128" }),
      ],
    }))
    .setTimeout(300)
    .build();
  const prepared = await rpc.prepareTransaction(tx);
  prepared.sign(agentKp);
  const sent = await rpc.sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`live pay send ERROR: ${JSON.stringify(sent.errorResult)}`);
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const got = await rpc.getTransaction(sent.hash);
    if (got.status === "SUCCESS") { log(`live pay settled: tx ${sent.hash}`); return sent.hash; }
    if (got.status === "FAILED") throw new Error(`live pay tx failed: ${sent.hash}`);
  }
  throw new Error(`live pay tx not confirmed in time: ${sent.hash}`);
}

export async function payForResource(url, { live = false, log = console.log } = {}) {
  log(`GET ${url}`);
  const first = await fetch(url, { signal: AbortSignal.timeout(15000) });
  log(`  -> HTTP ${first.status}`);
  if (first.status === 200) return { outcome: "free", httpStatus: 200, body: await first.json() };
  if (first.status !== 402) throw new Error(`unexpected HTTP ${first.status}`);

  const challenge = await first.json();
  const req = challenge.accepts?.[0];
  if (!req) throw new Error("402 without payment requirements");
  log(`  402 requirements: ${xlm(req.maxAmountRequired)} of ${req.asset} (${req.extra?.assetSymbol})`);
  log(`    payTo=${req.payTo} network=${req.network} resource=${req.resource}`);

  // Policy gate: the agent refuses before paying if the owner's rules say no.
  const state = await readPolicyState(req.payTo);
  log(`  policy state: ${state.source}`);
  log(`    paused=${state.paused} allowlisted=${state.allowlisted} cap=${xlm(state.perPaymentCap)} budget=${xlm(state.dailyBudget)} spentToday=${xlm(state.spentToday)}`);
  const verdict = checkPolicy(state, req.maxAmountRequired);
  if (!verdict.ok) {
    log(`  POLICY REJECT (no payment sent): ${verdict.reason} [${verdict.contractError}]`);
    return { outcome: "rejected-by-policy", httpStatus: 402, reason: verdict.reason, contractError: verdict.contractError };
  }
  log("  policy check: OK");

  // Prove the contract itself would accept this payment right now
  // (simulation against live state; nothing broadcast).
  const sim = await simulatePay(req.payTo, req.maxAmountRequired);
  log(`  contract pay() simulation: ${sim.ok ? "would succeed" : `FAILED (${sim.detail})`}`);

  // Build the payment proof. Simulated mode signs with an ephemeral demo
  // key (no secrets on disk); live mode settles on testnet first.
  const signer = StellarSdk.Keypair.random();
  const proof = {
    scheme: "exact",
    network: req.network,
    payTo: req.payTo,
    amount: req.maxAmountRequired,
    asset: req.asset,
    resource: req.resource,
    nonce: crypto.randomBytes(16).toString("hex"),
    mode: live ? "live" : "simulated",
    payer: signer.publicKey(),
    policyContract: CONTRACT_ID,
    policySimulation: sim.detail,
  };
  if (live) proof.txHash = await livePay(req.payTo, req.maxAmountRequired, log);
  // Note: stellar-sdk sign()/verify() need Uint8Array; Buffer silently breaks.
  proof.signature = Buffer.from(
    signer.sign(new Uint8Array(Buffer.from(canonicalProof(proof), "utf8"))),
  ).toString("base64");

  log(`  retry with X-PAYMENT proof (mode=${proof.mode})`);
  const second = await fetch(url, {
    headers: { "X-PAYMENT": Buffer.from(JSON.stringify(proof)).toString("base64") },
    signal: AbortSignal.timeout(15000),
  });
  log(`  -> HTTP ${second.status}`);
  const body = await second.json();
  return { outcome: second.status === 200 ? "paid" : "merchant-rejected", httpStatus: second.status, body };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const url = process.argv[2];
  if (!url) { console.error("usage: node demo/agent.mjs <url> [--live-pay]"); process.exit(2); }
  const live = process.argv.includes("--live-pay");
  if (live && process.env.ORBIT_LIVE_PAY !== "1") {
    console.error("live-pay is OFF: pass --live-pay AND set ORBIT_LIVE_PAY=1 to settle a real testnet payment.");
    process.exit(2);
  }
  const result = await payForResource(url, { live });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.outcome === "paid" || result.outcome === "free" ? 0 : 1);
}
