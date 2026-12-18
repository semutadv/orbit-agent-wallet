// Orbit Agent Wallet — foundation proof (Stellar testnet)
// Creates owner/agent/merchant testnet accounts, funds via friendbot,
// enforces a spending policy (daily budget + merchant allowlist),
// then settles one real testnet payment. Secrets stay in .secrets.json (600).
import * as StellarSdk from "@stellar/stellar-sdk";
import fs from "node:fs";

const HORIZON = "https://horizon-testnet.stellar.org";
const server = new StellarSdk.Horizon.Server(HORIZON);
const SECRET_FILE = new URL("../.secrets.json", import.meta.url).pathname;

function loadOrCreate() {
  if (fs.existsSync(SECRET_FILE)) return JSON.parse(fs.readFileSync(SECRET_FILE, "utf8"));
  const mk = () => { const k = StellarSdk.Keypair.random(); return { pub: k.publicKey(), sec: k.secret() }; };
  const data = { owner: mk(), agent: mk(), merchant: mk(), createdAt: new Date().toISOString() };
  fs.writeFileSync(SECRET_FILE, JSON.stringify(data, null, 2), { mode: 0o600 });
  return data;
}

async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${pub}`, { signal: AbortSignal.timeout(30000) });
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`);
  return r.status;
}

// Policy: what the owner allows the agent to spend. This is the product core;
// tonight it runs client-side before signing, next milestone moves it into a
// Soroban contract so the limits hold even if the agent key leaks.
const policy = {
  dailyBudgetXlm: 10,
  perPaymentCapXlm: 2,
  allowlist: [], // filled with merchant pubkey below
  spentTodayXlm: 0,
};
function checkPolicy(dest, amountXlm) {
  if (!policy.allowlist.includes(dest)) return { ok: false, reason: "merchant not in allowlist" };
  if (amountXlm > policy.perPaymentCapXlm) return { ok: false, reason: "over per-payment cap" };
  if (policy.spentTodayXlm + amountXlm > policy.dailyBudgetXlm) return { ok: false, reason: "over daily budget" };
  return { ok: true };
}

const accts = loadOrCreate();
policy.allowlist = [accts.merchant.pub];
console.log("owner   ", accts.owner.pub);
console.log("agent   ", accts.agent.pub);
console.log("merchant", accts.merchant.pub);

for (const name of ["agent", "merchant"]) {
  console.log("friendbot", name, await friendbot(accts[name].pub));
}

// Negative test first: payment to a non-allowlisted address must be refused.
console.log("policy reject test:", checkPolicy(accts.owner.pub, 1));

const amount = 1;
const verdict = checkPolicy(accts.merchant.pub, amount);
console.log("policy approve test:", verdict);
if (!verdict.ok) process.exit(1);

const agentKp = StellarSdk.Keypair.fromSecret(accts.agent.sec);
const account = await server.loadAccount(accts.agent.pub);
const tx = new StellarSdk.TransactionBuilder(account, {
  fee: StellarSdk.BASE_FEE,
  networkPassphrase: StellarSdk.Networks.TESTNET,
})
  .addOperation(StellarSdk.Operation.payment({
    destination: accts.merchant.pub,
    asset: StellarSdk.Asset.native(),
    amount: String(amount),
  }))
  .addMemo(StellarSdk.Memo.text("orbit-agent-wallet demo"))
  .setTimeout(300)
  .build();
tx.sign(agentKp);
// NOTE: Horizon POST /transactions hangs behind some proxies; Soroban RPC
// sendTransaction is the reliable submit path (verified 2026-12-17).
const rpcRes = await fetch("https://soroban-testnet.stellar.org", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction",
    params: { transaction: tx.toEnvelope().toXDR("base64") } }),
  signal: AbortSignal.timeout(30000),
}).then(r => r.json());
console.log("payment tx hash:", rpcRes.result.hash, "status:", rpcRes.result.status);
await new Promise(r => setTimeout(r, 6000));
const merchant = await server.loadAccount(accts.merchant.pub);
console.log("merchant balance:", merchant.balances.find(b => b.asset_type === "native").balance, "XLM (testnet)");
