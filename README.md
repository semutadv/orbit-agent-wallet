# Orbit Agent Wallet

**An agent wallet with real limits, on Stellar.**

AI agents can pay now (x402 / MPP on Stellar), but handing an agent a raw
keypair means it can spend everything, anywhere, forever. One leaked key or
one prompt injection and the wallet is drained.

Orbit puts a human-owned spending policy **in a Soroban contract** between
the agent and the money. The contract holds the funds; the agent key can
only ask it to pay, and every payment is checked on-chain:

- **Daily budget** — hard cap per UTC day, resets automatically
- **Per-payment cap** — no single payment above the limit
- **Merchant allowlist** — the agent can only pay owner-approved addresses
- **Kill switch** — the owner freezes all payments instantly
- **Agent rotation** — swap the agent key without moving funds
- **Audit log** — every payment emits a contract event (`paid`,
  `allowlist`, `limits`, `paused`, `agent`)

If the agent key leaks, the attacker still cannot pay a non-allowlisted
address, exceed the per-payment cap, or drain more than one day's budget —
and the owner can hit the kill switch before any of that matters.

## Live on Stellar testnet (verified 18 Dec 2026)

| | |
|---|---|
| Policy contract | `CCIKWITUCFWFPRJJDMGRJR4M6KDJRQLYWXZVFJZMGCHMGFJ43SSJ76PW` |
| Wasm hash | `fca7ef3e72439ea8345c627d2afe01fc2be2907bd965dda198929a5ace2fd246` |
| Token | native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Owner | `GDZFIWOJQ4NID2LBFXLNJL7ULGN7DMQG5DAO7O6STW64PENWM6PUJ3BW` |
| Agent | `GD2ET47OJIR7POWYS3H2JJO5LFVKRR7MDUF4T3OLCH2C32S5QAY6WAIJ` |
| Merchant | `GDKCFYFWT4NJXF3D4OPPYYPIS2ZQH536ISSLBGLLWURHKB3LYNIPOIPZ` |
| Policy | 10 XLM/day, 2 XLM per payment, merchant allowlisted, funded 20 XLM |

Proof, all on testnet:

- ✅ Agent paid merchant 1 XLM through the contract —
  tx [`4143a3db…058d7d`](https://stellar.expert/explorer/testnet/tx/4143a3db4eea69865cc6b24ec03b9cf6c36c650f467836786fcc4fd0da058d7d)
  (merchant balance 10001 → 10002 XLM)
- ⛔ Paying a non-allowlisted address is rejected by the contract
  (`Error(Contract, #4)` = `MerchantNotAllowlisted`, proven by simulation
  against live state)
- ⛔ Paying 3 XLM (over the 2 XLM cap) is rejected
  (`Error(Contract, #5)` = `OverPerPaymentCap`)
- Earlier client-side foundation proof: 1 XLM payment
  tx `fab29f6ef0f2970ceefd490f84c6f6692887dfd4b6bb83f140fbed87646cfe5b`

Machine-readable proof: [`testnet-proof.json`](./testnet-proof.json).

## Architecture

```
owner ──funds + sets policy──▶ ┌─────────────────────────┐
                               │  OrbitPolicy (Soroban)  │
agent ──pay(merchant, amt)───▶ │  kill switch?           │──▶ merchant
                               │  allowlisted?           │
                               │  ≤ per-payment cap?     │
                               │  ≤ daily budget left?   │
                               └─────────────────────────┘
```

- `contracts/orbit-policy/` — Rust Soroban contract (soroban-sdk 30),
  9 unit tests covering allowlist, cap, daily budget + day rollover,
  kill switch, limit tightening, re-init guard.
- `scripts/deploy-testnet.mjs` — uploads the wasm, creates + initializes
  the contract, funds it, allowlists the merchant, then proves one
  in-policy payment and two rejections against live testnet state.
- `src/foundation.mjs` — the original client-side policy proof
  (owner/agent/merchant accounts, friendbot, settled testnet payment).
- `dashboard/index.html` — interactive owner dashboard demo (budget bar,
  allowlist, policy simulator, kill switch, audit log; simulation only).
- `demo/` — x402 paywall demo: merchant server, agent client with the
  policy gate, and a one-command scenario runner (see below).

## How to run

Contract tests + build (needs Rust + [stellar-cli](https://developers.stellar.org/docs/tools/cli)):

```bash
cd contracts/orbit-policy
cargo test
stellar contract build   # wasm → target/wasm32v1-none/release/orbit_policy.wasm
```

Deploy + prove on testnet (creates fresh testnet accounts on first run;
secrets stay in `.secrets.json`, gitignored, mode 600; no mainnet funds):

```bash
npm install
node src/foundation.mjs        # accounts + friendbot + first payment
node scripts/deploy-testnet.mjs
```

Note: submission goes through Soroban RPC `sendTransaction` — Horizon
`POST /transactions` hangs behind some proxies.

## x402 demo merchant

An x402-style paywall the agent pays **within policy** — or refuses to pay
when the owner's rules say no:

```bash
npm install
npm run demo:x402        # merchant + agent, three scenarios, asserted
```

Flow per resource: `GET` → **HTTP 402** with x402 payment requirements
(amount in stroops, native-XLM SAC asset, `payTo`, `stellar-testnet`,
resource) → the agent checks the OrbitPolicy rules in contract order
(kill switch → allowlist → per-payment cap → daily budget), reading **live
contract state via Soroban RPC simulation** when reachable (local mirror
fallback, clearly logged) → if policy rejects, the agent stops **before
paying** → otherwise it retries with a signed `X-PAYMENT` proof and the
merchant serves **HTTP 200** + resource (nonce replay is rejected).

Scenarios (real testnet addresses from `testnet-proof.json`):

| Resource | Price | payTo | Result |
|---|---|---|---|
| `/premium-report` | 1 XLM | allowlisted merchant | 402 → 200, resource served |
| `/stranger-report` | 1 XLM | non-allowlisted address | agent rejects (`MerchantNotAllowlisted`), no payment |
| `/premium-report-pro` | 5 XLM | allowlisted merchant | agent rejects (`OverPerPaymentCap`), no payment |

Run the pieces separately with `node demo/merchant.mjs` (port 4021) and
`node demo/agent.mjs http://localhost:4021/premium-report`. Captured run:
[`demo/x402-demo-log.txt`](./demo/x402-demo-log.txt).

**Honest limits:** default settlement is *simulated* — the proof is a
signed payment authorization plus the result of simulating
`OrbitPolicy.pay()` against live testnet state; no funds move. A real
testnet settlement mode exists but is double-gated OFF by default
(`--live-pay` flag **and** `ORBIT_LIVE_PAY=1`, agent secret from
`.secrets.json`); the merchant can require it with
`MERCHANT_REQUIRE_LIVE=1`, in which case it verifies the payment tx on
Soroban RPC before serving.

## Honest status & roadmap

Built for **Stellar Hacks: Full Orbit** (Dec 2026). Working today: policy
contract deployed + proven on testnet, unit tests, deploy script, owner
dashboard demo, x402 paywall demo merchant the agent pays within policy
(simulated settlement by default, live-pay opt-in). Next before the
deadline: dashboard wired to live contract state, demo video. Not
audited; testnet only — do not use with real funds yet.

## License

MIT
