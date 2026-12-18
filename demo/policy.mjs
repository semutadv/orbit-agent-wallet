// Policy check for the x402 demo agent.
//
// The agent mirrors the OrbitPolicy contract's rules before paying, in the
// same order the contract enforces them (paused -> allowlist -> per-payment
// cap -> daily budget). When possible it reads the *live* contract state
// from Stellar testnet via Soroban RPC simulation (get_policy /
// is_allowlisted / spent_today) — simulation only, nothing is broadcast and
// no funds move. If the RPC is unreachable it falls back to a local mirror
// of the deployed policy and says so.
import * as StellarSdk from "@stellar/stellar-sdk";
import fs from "node:fs";

export const RPC_URL = "https://soroban-testnet.stellar.org";
export const PASSPHRASE = StellarSdk.Networks.TESTNET;
export const STROOPS_PER_XLM = 10_000_000n;

export const proof = JSON.parse(
  fs.readFileSync(new URL("../testnet-proof.json", import.meta.url), "utf8"),
);
export const CONTRACT_ID = proof.contractId;
export const NATIVE_SAC = proof.nativeSac;
export const MERCHANT = proof.merchant; // allowlisted on-chain
export const STRANGER = proof.owner; // NOT allowlisted (owner never allowlisted itself)
export const AGENT = proof.agent;

const rpc = new StellarSdk.rpc.Server(RPC_URL, { timeout: 20000 });
const addr = (a) => StellarSdk.nativeToScVal(a, { type: "address" });
const i128 = (n) => StellarSdk.nativeToScVal(n, { type: "i128" });

export const xlm = (stroops) => `${Number(BigInt(stroops)) / 1e7} XLM`;

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

// Simulate a read-only contract call. Source account is the agent's public
// key; simulation needs no signature and broadcasts nothing.
async function simulateCall(method, args) {
  const account = await withTimeout(rpc.getAccount(AGENT), 20000, "getAccount");
  const tx = new StellarSdk.TransactionBuilder(account, {
    fee: "1000000",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(
      StellarSdk.Operation.invokeContractFunction({
        contract: CONTRACT_ID,
        function: method,
        args,
      }),
    )
    .setTimeout(60)
    .build();
  const sim = await withTimeout(rpc.simulateTransaction(tx), 20000, `simulate ${method}`);
  if (sim.error) throw new Error(`simulate ${method}: ${sim.error}`);
  return StellarSdk.scValToNative(sim.result.retval);
}

// Read live policy state for a candidate payee. Falls back to the local
// mirror of the deployed policy (10 XLM/day, 2 XLM cap, merchant
// allowlisted) if testnet RPC cannot be reached.
export async function readPolicyState(payTo) {
  try {
    const [policy, allowlisted, spentToday] = await Promise.all([
      simulateCall("get_policy", []),
      simulateCall("is_allowlisted", [addr(payTo)]),
      simulateCall("spent_today", []),
    ]);
    return {
      source: "live testnet contract state (Soroban RPC simulation)",
      paused: policy.paused,
      dailyBudget: BigInt(policy.daily_budget),
      perPaymentCap: BigInt(policy.per_payment_cap),
      spentToday: BigInt(spentToday),
      allowlisted: Boolean(allowlisted),
    };
  } catch (e) {
    return {
      source: `local mirror (RPC unreachable: ${e.message})`,
      paused: false,
      dailyBudget: 10n * STROOPS_PER_XLM,
      perPaymentCap: 2n * STROOPS_PER_XLM,
      spentToday: 0n,
      allowlisted: payTo === MERCHANT,
    };
  }
}

// Mirror of OrbitPolicy::pay checks, same order and error names.
export function checkPolicy(state, amountStroops) {
  const amount = BigInt(amountStroops);
  if (amount <= 0n)
    return { ok: false, reason: "invalid amount", contractError: "Error(Contract, #7) InvalidAmount" };
  if (state.paused)
    return { ok: false, reason: "kill switch on (paused)", contractError: "Error(Contract, #3) Paused" };
  if (!state.allowlisted)
    return { ok: false, reason: "merchant not in allowlist", contractError: "Error(Contract, #4) MerchantNotAllowlisted" };
  if (amount > state.perPaymentCap)
    return { ok: false, reason: `over per-payment cap (${xlm(state.perPaymentCap)})`, contractError: "Error(Contract, #5) OverPerPaymentCap" };
  if (state.spentToday + amount > state.dailyBudget)
    return { ok: false, reason: `over daily budget (${xlm(state.spentToday)} spent of ${xlm(state.dailyBudget)})`, contractError: "Error(Contract, #6) OverDailyBudget" };
  return { ok: true };
}

// Simulate the actual contract pay() against live state. Simulation only:
// no signature, no broadcast, no funds move. This proves the contract
// itself would accept (or reject) this exact payment right now.
export async function simulatePay(payTo, amountStroops) {
  try {
    await simulateCall("pay", [addr(payTo), i128(BigInt(amountStroops))]);
    return { ok: true, detail: "contract pay() simulation succeeded against live state" };
  } catch (e) {
    return { ok: false, detail: e.message };
  }
}
