// x402-style demo merchant for Orbit Agent Wallet.
//
// Serves paid resources over plain HTTP. Unpaid requests get HTTP 402 with
// x402 payment requirements (amount, asset, payTo, network, resource).
// The agent retries with an X-PAYMENT header (base64 JSON payment proof);
// the merchant validates it and serves the resource with HTTP 200.
//
// Settlement modes:
//   - "simulated" (default): the proof is a signed payment authorization
//     plus the result of simulating OrbitPolicy.pay() against live testnet
//     state. No funds move. This is the honest default for the demo.
//   - "live": the proof carries a real testnet tx hash of an
//     OrbitPolicy.pay() invocation; the merchant verifies it on Soroban
//     RPC before serving. Set MERCHANT_REQUIRE_LIVE=1 to refuse simulated
//     proofs.
//
// Run standalone:  node demo/merchant.mjs   (port 4021, override with PORT)
import http from "node:http";
import * as StellarSdk from "@stellar/stellar-sdk";
import { CONTRACT_ID, NATIVE_SAC, MERCHANT, STRANGER, RPC_URL, STROOPS_PER_XLM } from "./policy.mjs";

// Priced resources. payTo values are the real testnet addresses from
// testnet-proof.json: MERCHANT is allowlisted in the policy contract,
// STRANGER (the owner account) is not.
export const RESOURCES = {
  "/premium-report": {
    priceStroops: 1n * STROOPS_PER_XLM,
    payTo: MERCHANT,
    description: "Premium market report (allowlisted merchant, 1 XLM)",
    body: { report: "orbit-premium-report", signal: "agent payments need real limits", asOf: "2026-12-18" },
  },
  "/premium-report-pro": {
    priceStroops: 5n * STROOPS_PER_XLM,
    payTo: MERCHANT,
    description: "Pro report priced above the 2 XLM per-payment cap (5 XLM)",
    body: { report: "orbit-premium-report-pro" },
  },
  "/stranger-report": {
    priceStroops: 1n * STROOPS_PER_XLM,
    payTo: STRANGER,
    description: "Report sold by a non-allowlisted address (1 XLM)",
    body: { report: "stranger-report" },
  },
};

export function paymentRequirements(path, resource) {
  return {
    scheme: "exact",
    network: "stellar-testnet",
    maxAmountRequired: resource.priceStroops.toString(),
    resource: path,
    description: resource.description,
    mimeType: "application/json",
    payTo: resource.payTo,
    asset: NATIVE_SAC, // native XLM SAC on testnet
    maxTimeoutSeconds: 120,
    extra: { assetSymbol: "XLM", policyContract: CONTRACT_ID },
  };
}

// Canonical string the agent signs; the merchant re-derives and verifies it.
export function canonicalProof(p) {
  return JSON.stringify({
    scheme: p.scheme,
    network: p.network,
    payTo: p.payTo,
    amount: p.amount,
    asset: p.asset,
    resource: p.resource,
    nonce: p.nonce,
    mode: p.mode,
    payer: p.payer,
  });
}

async function verifyLiveTx(txHash) {
  const rpc = new StellarSdk.rpc.Server(RPC_URL, { timeout: 20000 });
  const got = await rpc.getTransaction(txHash);
  return got.status === "SUCCESS";
}

export function createMerchant({ requireLive = process.env.MERCHANT_REQUIRE_LIVE === "1" } = {}) {
  const seenNonces = new Set();
  return http.createServer(async (req, res) => {
    const send = (status, obj, headers = {}) => {
      res.writeHead(status, { "Content-Type": "application/json", ...headers });
      res.end(JSON.stringify(obj, null, 2));
    };
    const path = new URL(req.url, "http://localhost").pathname;
    if (path === "/health") return send(200, { ok: true, merchant: MERCHANT, policyContract: CONTRACT_ID });
    const resource = RESOURCES[path];
    if (!resource) return send(404, { error: "not found", resources: Object.keys(RESOURCES) });

    const requirements = paymentRequirements(path, resource);
    const header = req.headers["x-payment"];
    if (!header) {
      return send(402, { x402Version: 1, error: "payment required", accepts: [requirements] });
    }

    let proof;
    try {
      proof = JSON.parse(Buffer.from(header, "base64").toString("utf8"));
    } catch {
      return send(402, { x402Version: 1, error: "malformed X-PAYMENT header", accepts: [requirements] });
    }
    const reject = (error) => send(402, { x402Version: 1, error, accepts: [requirements] });

    if (proof.scheme !== "exact" || proof.network !== "stellar-testnet") return reject("unsupported scheme/network");
    if (proof.payTo !== requirements.payTo) return reject("payTo mismatch");
    if (proof.asset !== requirements.asset) return reject("asset mismatch");
    if (proof.resource !== path) return reject("resource mismatch");
    if (BigInt(proof.amount ?? "0") < resource.priceStroops) return reject("amount below price");
    if (!proof.nonce || seenNonces.has(proof.nonce)) return reject("nonce missing or replayed");
    if (requireLive && proof.mode !== "live") return reject("simulated settlement refused (MERCHANT_REQUIRE_LIVE=1)");

    // Verify the agent's signature over the payment authorization.
    try {
      const kp = StellarSdk.Keypair.fromPublicKey(proof.payer);
      // Note: stellar-sdk verify() needs Uint8Array, Buffer silently fails.
      const ok = kp.verify(
        new Uint8Array(Buffer.from(canonicalProof(proof), "utf8")),
        new Uint8Array(Buffer.from(proof.signature, "base64")),
      );
      if (!ok) return reject("invalid payment signature");
    } catch {
      return reject("invalid payer/signature");
    }

    if (proof.mode === "live") {
      if (!proof.txHash || !(await verifyLiveTx(proof.txHash).catch(() => false))) {
        return reject("live payment tx not verified on testnet RPC");
      }
    } else if (proof.mode !== "simulated") {
      return reject("unknown settlement mode");
    }

    seenNonces.add(proof.nonce);
    const receipt = {
      success: true,
      network: "stellar-testnet",
      mode: proof.mode,
      payTo: proof.payTo,
      amount: proof.amount,
      asset: proof.asset,
      payer: proof.payer,
      txHash: proof.txHash ?? null,
      policySimulation: proof.policySimulation ?? null,
    };
    return send(200, { ...resource.body, payment: receipt }, {
      "X-PAYMENT-RESPONSE": Buffer.from(JSON.stringify(receipt)).toString("base64"),
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 4021);
  createMerchant().listen(port, () => {
    console.log(`x402 demo merchant on http://localhost:${port}`);
    for (const [path, r] of Object.entries(RESOURCES)) {
      console.log(`  GET ${path}  ${Number(r.priceStroops) / 1e7} XLM -> ${r.payTo}`);
    }
  });
}
