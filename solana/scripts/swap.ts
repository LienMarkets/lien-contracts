/**
 * Swaps some of the deployer's SOL into USDC through Jupiter, for the mainnet test.
 *
 *   npx tsx scripts/swap.ts --sol 0.25            plan: show the quote, send nothing
 *   npx tsx scripts/swap.ts --sol 0.25 --yes      swap, refusing anything worse than 1% in total
 *
 * The key is read from ~/.config/lien/solana at run time and never printed.
 */
import { Connection, VersionedTransaction } from "@solana/web3.js";
import { YES, arg, key, sleep } from "./common";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const API = "https://lite-api.jup.ag/swap/v1";
const conn = new Connection(arg("rpc") ?? "https://api.mainnet-beta.solana.com", "confirmed");
const who = key("deployer");
const lamports = Math.round(Number(arg("sol") ?? "0") * 1e9);
if (!(lamports > 0)) throw new Error("say how much with --sol");

const quote = (await (await fetch(`${API}/quote?inputMint=${SOL}&outputMint=${USDC}&amount=${lamports}&slippageBps=50&restrictIntermediateTokens=true`)).json()) as { outAmount: string; otherAmountThreshold: string; priceImpactPct: string; routePlan: { swapInfo: { label: string } }[]; error?: string };
if (quote.error || !quote.outAmount) throw new Error(`no quote: ${JSON.stringify(quote).slice(0, 200)}`);
const impact = Number(quote.priceImpactPct) * 100;
console.log(`sell ${lamports / 1e9} SOL, receive ${Number(quote.outAmount) / 1e6} USDC (at least ${Number(quote.otherAmountThreshold) / 1e6}), price impact ${impact.toFixed(4)}%, slippage limit 0.5%, route ${quote.routePlan.map((r) => r.swapInfo.label).join(" > ")}`);
if (impact + 0.5 >= 1) throw new Error("price impact plus slippage limit would reach 1%, stopping");
if (!YES) {
  console.log("Plan only. Add --yes to swap.");
  process.exit(0);
}

const built = (await (await fetch(`${API}/swap`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteResponse: quote, userPublicKey: who.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: true, prioritizationFeeLamports: 20_000 }) })).json()) as { swapTransaction?: string; error?: string };
if (!built.swapTransaction) throw new Error(`no transaction: ${JSON.stringify(built).slice(0, 200)}`);
const tx = VersionedTransaction.deserialize(Buffer.from(built.swapTransaction, "base64"));
tx.sign([who]);
const sim = await conn.simulateTransaction(tx, { sigVerify: false });
if (sim.value.err) throw new Error(`the dry run failed: ${JSON.stringify(sim.value.err)}`);
const raw = tx.serialize();
const signature = await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 });
for (let i = 0; i < 60; i++) {
  await sleep(1500);
  const s = (await conn.getSignatureStatuses([signature])).value[0];
  if (s?.err) throw new Error(`swap failed ${signature} ${JSON.stringify(s.err)}`);
  if (s?.confirmationStatus === "confirmed" || s?.confirmationStatus === "finalized") {
    console.log(`swap ${signature} ${s.confirmationStatus}`);
    process.exit(0);
  }
  if (i % 2 === 1) conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
}
throw new Error(`not confirmed in time: ${signature}. Check it before trying again.`);
