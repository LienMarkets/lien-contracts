/**
 * Sends everything the deployer still holds on Solana to the admin wallet: its USDC, then its SOL.
 *
 *   npx tsx scripts/return-funds.ts --to <admin> --url mainnet          plan, sends nothing
 *   npx tsx scripts/return-funds.ts --to <admin> --url mainnet --yes
 *
 * The key is read from ~/.config/lien/solana at run time and never printed.
 */
import "./env";
import { NATIVE_MINT, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, createTransferInstruction } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { ata } from "../client/lien";
import { REAL_USDC, YES, arg, conn, key, sol, tokens } from "./common";

const me = key("deployer");
const to = new PublicKey(arg("to") ?? "");
if (!PublicKey.isOnCurve(to.toBytes())) throw new Error("the destination is not a wallet address");

const usdcFrom = ata(REAL_USDC, me.publicKey);
const wsol = ata(NATIVE_MINT, me.publicKey);
const [lamports, usdc, hasUsdc, hasWsol] = await Promise.all([conn.getBalance(me.publicKey), tokens(usdcFrom).catch(() => 0n), conn.getAccountInfo(usdcFrom).then(Boolean), conn.getAccountInfo(wsol).then(Boolean)]);
console.log(`from  ${me.publicKey.toBase58()}\nto    ${to.toBase58()}\nholds ${sol(lamports)} SOL, ${Number(usdc) / 1e6} USDC${hasWsol ? ", and a wrapped SOL account" : ""}`);
if (!YES) {
  console.log("Plan only. Add --yes to send.");
  process.exit(0);
}

const price = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 });
if (hasUsdc || hasWsol) {
  const tx = new Transaction().add(price);
  if (hasUsdc) {
    if (usdc > 0n) tx.add(createAssociatedTokenAccountIdempotentInstruction(me.publicKey, ata(REAL_USDC, to), to, REAL_USDC), createTransferInstruction(usdcFrom, ata(REAL_USDC, to), me.publicKey, usdc));
    tx.add(createCloseAccountInstruction(usdcFrom, me.publicKey, me.publicKey));
  }
  if (hasWsol) tx.add(createCloseAccountInstruction(wsol, me.publicKey, me.publicKey));
  console.log(`USDC ${await sendAndConfirmTransaction(conn, tx, [me], { commitment: "confirmed" })}`);
}

// Everything that is left, less this last transaction's own fee, so the account ends at zero.
const left = await conn.getBalance(me.publicKey, "confirmed");
const fee = 5_000 + 10; // one signature, plus the priority fee on a plain transfer, rounded up
const send = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 500 }), price, SystemProgram.transfer({ fromPubkey: me.publicKey, toPubkey: to, lamports: left - fee }));
console.log(`SOL  ${await sendAndConfirmTransaction(conn, send, [me], { commitment: "confirmed" })}  (${sol(left - fee)} SOL)`);
console.log(`left behind: ${sol(await conn.getBalance(me.publicKey, "confirmed"))} SOL`);
