// One-command x402 demo: starts the merchant on a local port, runs the
// agent against three resources, and asserts the outcomes.
//   1. /premium-report      1 XLM, allowlisted      -> 402 then 200 (paid)
//   2. /stranger-report     1 XLM, NOT allowlisted  -> agent rejects, no pay
//   3. /premium-report-pro  5 XLM, over 2 XLM cap   -> agent rejects, no pay
// Settlement is simulated by default (see agent.mjs); the policy check
// reads live OrbitPolicy testnet state via RPC simulation when reachable.
// Output is tee'd to demo/x402-demo-log.txt.
import fs from "node:fs";
import { createMerchant } from "./merchant.mjs";
import { payForResource } from "./agent.mjs";

const lines = [];
const log = (s = "") => { lines.push(s); console.log(s); };

const server = createMerchant();
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
log(`x402 demo merchant listening on ${base}`);
log(`settlement mode: simulated (default; live-pay is opt-in, see demo/agent.mjs)`);
log("");

const scenarios = [
  { name: "1. allowlisted merchant, 1 XLM (within policy)", path: "/premium-report", expect: "paid", expectHttp: 200 },
  { name: "2. non-allowlisted merchant, 1 XLM", path: "/stranger-report", expect: "rejected-by-policy", expectHttp: 402 },
  { name: "3. allowlisted merchant, 5 XLM (over 2 XLM cap)", path: "/premium-report-pro", expect: "rejected-by-policy", expectHttp: 402 },
];

let failures = 0;
for (const s of scenarios) {
  log(`=== Scenario ${s.name} ===`);
  const result = await payForResource(`${base}${s.path}`, { log });
  const pass = result.outcome === s.expect && result.httpStatus === s.expectHttp;
  if (!pass) failures++;
  log(`  outcome=${result.outcome} http=${result.httpStatus}${result.reason ? ` reason="${result.reason}"` : ""} -> ${pass ? "PASS" : `FAIL (expected ${s.expect}/${s.expectHttp})`}`);
  if (result.body?.report) log(`  resource served: ${JSON.stringify(result.body.report)}`);
  log("");
}

server.close();
log(failures === 0 ? "ALL SCENARIOS PASS" : `${failures} SCENARIO(S) FAILED`);
fs.writeFileSync(new URL("./x402-demo-log.txt", import.meta.url), lines.join("\n") + "\n");
process.exit(failures === 0 ? 0 : 1);
