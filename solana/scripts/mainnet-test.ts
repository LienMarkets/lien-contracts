/**
 * The small live test of the Lien program with real money in tiny sizes.
 *
 *   npx tsx scripts/mainnet-test.ts --url mainnet            (plan: what it needs and what it will do)
 *   npx tsx scripts/mainnet-test.ts --url mainnet --yes      (runs it)
 *   npx tsx scripts/mainnet-test.ts --url mainnet --sweep [--yes]   (returns everything the test wallets hold to the deployer)
 *
 * It uses the program's own two loan assets against each other, as the EVM mini test does:
 * wrapped SOL locked for a USDC loan, and USDC locked for SOL loans. Loans are about 1.5 USDC
 * and 0.01 SOL. It walks request, fund, repay, collect; a signed SOL offer filled in part and
 * then withdrawn; a private offer used to refinance; a note listed and bought; the fee sweep;
 * and a check that every pool, vault and fee vault holds exactly what the program's records say.
 *
 * The deployer funds three test wallets and --sweep brings back what is left. The timed paths
 * (pause, a timelocked change, a loan left past its deadline) need short terms, so they run on
 * the test copy: scripts/devnet.ts --mainnet-test-copy. Add --test to point this script at the
 * test copy as well. Keys are read from ~/.config/lien/solana and never printed.
 */
import { HEAD, RPC, TEST_COPY, YES, check, cluster, config, conn, epochOf, flag, held, key, lien, lines, loadTable, loan, makeAta, readDeployment, defaultTag, arg, refused, send, sent, sol, sweep, tally, tokens, REAL_USDC, ROOT, type Cfg } from "./common";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MintLayout, NATIVE_MINT, createApproveInstruction, createSyncNativeInstruction, createTransferInstruction } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import nacl from "tweetnacl";
import { PROGRAM_ID, STATUS, ata, offerHash, offerMessage, pda, quote, type OfferTerms, type SignedOffer } from "../client/lien";

const deployer = key("deployer");
const borrower = key("test-borrower");
const lender = key("test-lender");
const lender2 = key("test-lender2");
const U = 1_000_000n; // one USDC
const S = 1_000_000_000n; // one SOL
const usd = (raw: bigint) => (Number(raw) / 1e6).toFixed(4);

/** What each test wallet is given before the run. The sweep brings back what is left. */
const FLOAT = { borrower: 80_000_000, lender: 45_000_000, lender2: 50_000_000 };
const USDC_FLOAT = { borrower: (22n * U) / 10n, lender: (15n * U) / 10n };

function sign(who: Keypair, taker: PublicKey | null, collateralMint: PublicKey, assetMint: PublicKey, t: Omit<OfferTerms, "private">): SignedOffer {
  const terms: OfferTerms = { ...t, private: taker !== null };
  const hash = offerHash(who.publicKey, taker, collateralMint, assetMint, terms);
  return { lender: who.publicKey, taker, collateralMint, assetMint, terms, signature: nacl.sign.detached(offerMessage(hash), who.secretKey) };
}
const now = () => Math.floor(Date.now() / 1000);
let salt = BigInt(Date.now());
const nextSalt = () => (salt += 1n);

/** Wraps `lamports` of the wallet's SOL into its wrapped SOL account, opening it when needed. */
const wrap = (who: PublicKey, lamports: bigint): TransactionInstruction[] => [makeAta(who, NATIVE_MINT, who), SystemProgram.transfer({ fromPubkey: who, toPubkey: ata(NATIVE_MINT, who), lamports }), createSyncNativeInstruction(ata(NATIVE_MINT, who))];

async function burnableBy(mint: PublicKey): Promise<boolean> {
  const info = await conn.getAccountInfo(mint);
  if (!info || info.data.length < 82) return false;
  const m = MintLayout.decode(info.data);
  return m.mintAuthorityOption === 1 && m.mintAuthority.equals(deployer.publicKey);
}

/** Every request and loan the program has, read one by one from their known addresses. */
async function everything(c: Cfg) {
  type Bn = { toString(radix?: number): string };
  const big = (v: Bn) => BigInt("0x" + v.toString(16));
  const reqKeys = Array.from({ length: Number(c.requestCount) }, (_, i) => pda.request(BigInt(i + 1)));
  const loanKeys = Array.from({ length: Number(c.loanCount) }, (_, i) => pda.loan(BigInt(i + 1)));
  const read = async (keys: PublicKey[]) => {
    const out = [];
    for (let i = 0; i < keys.length; i += 100) out.push(...(await conn.getMultipleAccountsInfo(keys.slice(i, i + 100))));
    return out;
  };
  const requests = (await read(reqKeys)).flatMap((a, i) => {
    if (!a) return [];
    const r = lien.decode<unknown>("request", a.data) as { borrower: PublicKey; collateralMint: PublicKey; collateralAmount: Bn; open: boolean; vault: PublicKey };
    return [{ id: BigInt(i + 1), borrower: r.borrower, collateralMint: r.collateralMint, collateralAmount: big(r.collateralAmount), open: r.open, vault: r.vault }];
  });
  const loans = (await read(loanKeys)).flatMap((a, i) => {
    if (!a) return [];
    const l = lien.decode<unknown>("loan", a.data) as { assetMint: PublicKey; collateralAmount: Bn; buyback: Bn; status: number; vault: PublicKey };
    return [{ id: BigInt(i + 1), assetMint: l.assetMint, collateralAmount: big(l.collateralAmount), buyback: big(l.buyback), status: l.status, vault: l.vault }];
  });
  return { requests, loans };
}

/** The books: every pool, vault and fee vault against the program's own records. */
async function books(c: Cfg, feesSwept: boolean) {
  const { requests, loans } = await everything(c);
  for (const [name, mint, owed] of [["USDC", c.usdcMint, c.owedUsdc], ["SOL", c.solMint, c.owedSol]] as const) {
    const pool = await tokens(pda.pool(mint));
    const counted = loans.filter((l) => l.status === STATUS.repaid && l.assetMint.equals(mint)).reduce((s, l) => s + l.buyback, 0n);
    check(`books: the ${name} pool holds exactly the buybacks owed`, pool === owed && counted === owed, `pool ${pool}, owed ${owed}, counted ${counted}`);
    if (feesSwept) check(`books: the ${name} fee vault is empty after the sweep`, (await tokens(pda.fees(mint))) === 0n);
  }
  const live = new Map<string, bigint>();
  for (const r of requests) if (r.open) live.set(r.vault.toBase58(), r.collateralAmount);
  for (const l of loans) if (l.status === STATUS.active) live.set(l.vault.toBase58(), l.collateralAmount);
  let exact = true;
  for (const [vault, want] of live) if ((await tokens(new PublicKey(vault))) !== want) exact = false;
  const spent = new Set([...requests.filter((r) => !r.open).map((r) => r.vault.toBase58()), ...loans.filter((l) => l.status !== STATUS.active).map((l) => l.vault.toBase58())]);
  let empty = true;
  for (const vault of spent) if (!live.has(vault) && (await tokens(new PublicKey(vault))) !== 0n) empty = false;
  check("books: every live vault holds exactly its collateral", exact, `${live.size} live`);
  check("books: every finished request and loan left nothing behind in its vault", empty, `${spent.size} finished`);
}

async function report(where: string, start: number) {
  const dir = join(ROOT, "docs", "minitest");
  mkdirSync(dir, { recursive: true });
  const t = tally();
  const stamp = new Date().toISOString().slice(0, 19).split(":").join("").split("-").join("");
  const file = join(dir, `${where}${TEST_COPY ? "-test-copy" : ""}-${stamp}.md`);
  const link = (sig: string) => (where === "mainnet" ? `[${sig.slice(0, 12)}...](https://solscan.io/tx/${sig})` : sig);
  const body = [
    `# Lien on Solana, small live test`,
    ``,
    `Chain: ${where} (${RPC})`,
    `Program: ${PROGRAM_ID.toBase58()}${TEST_COPY ? " (test copy)" : ""}`,
    `Date: ${new Date().toISOString()}`,
    `Result: ${t.passed} passed, ${t.failed} failed`,
    `Deployer SOL spent by this run, before the sweep: ${sol(start - (await conn.getBalance(deployer.publicKey)))}`,
    ``,
    `## Checks`,
    ``,
    ...lines.map((l) => `- ${l}`),
    ``,
    `## Transactions`,
    ``,
    ...sent.map((s) => `- ${s.label}: ${link(s.signature)}`),
    ``,
  ].join("\n");
  writeFileSync(file, body);
  console.log(`Report written to ${file}`);
}

async function main() {
  const where = await cluster();
  const c = await config();
  if (!c) throw new Error("The program is not set up on this chain. Run scripts/setup.ts first.");
  if (where === "mainnet" && !TEST_COPY && !c.usdcMint.equals(REAL_USDC)) throw new Error("The production program on mainnet must use real USDC.");
  const usdc = c.usdcMint;
  const wsol = c.solMint;
  if (!wsol.equals(NATIVE_MINT)) throw new Error("This test expects wrapped SOL as the second loan asset.");
  const saved = readDeployment(arg("tag") ?? (await defaultTag()));
  const table = await loadTable(saved?.programId === PROGRAM_ID.toBase58() ? saved.lookupTable : null);
  if (!table) throw new Error("No lookup table found for this program. Run scripts/setup.ts first.");
  const start = await conn.getBalance(deployer.publicKey);
  const wallets = { borrower, lender, lender2 };

  console.log(`${flag("sweep") ? "Sweep" : "Small live test"} on ${where}, program ${PROGRAM_ID.toBase58()}${TEST_COPY ? " (TEST COPY)" : ""}`);
  console.log(`  deployer  ${deployer.publicKey.toBase58()}  ${sol(start)} SOL, ${usd(await held(usdc, deployer.publicKey))} USDC`);
  for (const [name, k] of Object.entries(wallets)) console.log(`  ${name.padEnd(9)} ${k.publicKey.toBase58()}  ${sol(await conn.getBalance(k.publicKey))} SOL, ${usd(await held(usdc, k.publicKey))} USDC, ${sol(await held(wsol, k.publicKey))} wrapped SOL`);

  // ---------------------------------------------------------------- sweep
  if (flag("sweep")) {
    if (!YES) {
      console.log("\nA sweep cancels the borrower's open requests, moves every token the test wallets hold to the deployer, closes their token accounts and sends their SOL back. Nothing was sent. Run again with --yes.");
      return;
    }
    const { requests } = await everything(c);
    for (const r of requests) if (r.open && r.borrower.equals(borrower.publicKey)) await send(`cancel request ${r.id}`, [makeAta(borrower.publicKey, r.collateralMint, borrower.publicKey), await lien.cancelRequest(borrower.publicKey, r.id, r.vault, r.collateralMint)], [borrower]);
    const standIns = new Map<string, boolean>();
    for (const k of Object.values(wallets)) {
      const list = await conn.getTokenAccountsByOwner(k.publicKey, { programId: new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA") });
      for (const { account } of list.value) {
        const mint = new PublicKey(account.data.subarray(0, 32));
        if (!standIns.has(mint.toBase58())) standIns.set(mint.toBase58(), TEST_COPY ? await burnableBy(mint) : false);
      }
      // Only the test copy's stand-in tokens are burned. Everything else is sent back to the deployer.
      await sweep(k, deployer.publicKey, (m) => standIns.get(m.toBase58()) === true && !m.equals(REAL_USDC), console.log);
    }
    const end = await conn.getBalance(deployer.publicKey);
    console.log(`Swept. The deployer holds ${sol(end)} SOL (${sol(end - start)} back) and ${usd(await held(usdc, deployer.publicKey))} USDC.`);
    return;
  }

  // ---------------------------------------------------------------- plan and funding
  const needSol = Object.entries(FLOAT).reduce((s, [, v]) => s + v, 0) + 15_000_000;
  const needUsdc = USDC_FLOAT.borrower + USDC_FLOAT.lender;
  console.log(`  needs     about ${sol(needSol)} SOL and ${usd(needUsdc)} USDC in the deployer. The sweep returns all of it but the account deposits the program keeps (about 0.03 SOL) and the 0.5% fees.`);
  const day = Number(c.minDuration);
  if (!YES) {
    console.log("\nSteps: request, fund, repay, collect (1.5 USDC against 0.02 wrapped SOL); a signed 0.02 SOL offer filled for 0.01 and withdrawn; a private offer that refinances that loan; the note listed and bought; fees swept; books checked.");
    console.log("Nothing was sent. Run again with --yes.");
    return;
  }
  if (start < needSol) throw new Error(`The deployer needs about ${sol(needSol)} SOL and holds ${sol(start)}.`);
  if ((await held(usdc, deployer.publicKey)) < needUsdc) throw new Error(`The deployer needs ${usd(needUsdc)} USDC in its own token account.`);

  for (const [name, k] of Object.entries(wallets)) {
    const have = await conn.getBalance(k.publicKey);
    const want = FLOAT[name as keyof typeof FLOAT];
    if (have < want) await send(`fund ${name} with SOL`, [SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: k.publicKey, lamports: want - have })], [deployer]);
  }
  for (const [name, amount] of Object.entries(USDC_FLOAT)) {
    const k = wallets[name as keyof typeof USDC_FLOAT];
    const have = await held(usdc, k.publicKey);
    if (have < amount) await send(`fund ${name} with USDC`, [makeAta(deployer.publicKey, usdc, k.publicKey), createTransferInstruction(ata(usdc, deployer.publicKey), ata(usdc, k.publicKey), deployer.publicKey, amount - have)], [deployer]);
  }

  // ---------------------------------------------------------------- request, fund, repay, collect: a USDC loan against wrapped SOL
  let cfg = (await config())!;
  const r1 = cfg.requestCount + 1n;
  const locked = S / 50n; // 0.02 SOL
  await send("request: lock 0.02 wrapped SOL, ask 1.5 USDC", [...wrap(borrower.publicKey, locked), makeAta(borrower.publicKey, usdc, borrower.publicKey), await lien.openRequest(borrower.publicKey, r1, wsol, usdc, { collateralAmount: locked, principal: (15n * U) / 10n, buyback: (152n * U) / 100n, duration: day, expiry: 0 })], [borrower]);
  check("request: the collateral is locked in its own vault", (await tokens(pda.requestVault(r1))) === locked);

  cfg = (await config())!;
  const l1 = cfg.loanCount + 1n;
  const bUsdc = await held(usdc, borrower.publicKey);
  await send("fund the request", [await lien.fund(lender.publicKey, r1, l1, { borrower: borrower.publicKey, assetMint: usdc })], [lender]);
  let L = await loan(l1);
  check("fund: the borrower receives 1.5 USDC less the 0.5% fee, the lender holds the note", (await held(usdc, borrower.publicKey)) === bUsdc + (15n * U) / 10n - 7_500n && (await held(L.noteMint, lender.publicKey)) === 1n && L.status === STATUS.active);

  const bSol = await held(wsol, borrower.publicKey);
  await send("repay", [await lien.repay(borrower.publicKey, l1, { borrower: borrower.publicKey, vault: L.vault, assetMint: usdc, collateralMint: wsol })], [borrower]);
  check("repay: the collateral is back and the buyback waits in the pool", (await held(wsol, borrower.publicKey)) === bSol + locked && (await config())!.owedUsdc === (152n * U) / 100n);
  const lUsdc = await held(usdc, lender.publicKey);
  await send("collect", [await lien.claimRepaid(lender.publicKey, l1, { noteMint: L.noteMint, assetMint: usdc })], [lender]);
  check("collect: the note holder receives 1.52 USDC", (await held(usdc, lender.publicKey)) === lUsdc + (152n * U) / 100n && (await loan(l1)).status === STATUS.settled);

  // ---------------------------------------------------------------- a signed SOL offer, filled in part, then withdrawn
  const offerSize = S / 50n; // 0.02 SOL
  await send("lender wraps 0.02 SOL and allows the program to lend it", [...wrap(lender2.publicKey, offerSize), createApproveInstruction(ata(wsol, lender2.publicKey), pda.escrow(), lender2.publicKey, offerSize)], [lender2]);
  const standing = sign(lender2, null, usdc, wsol, { collateralAmount: 4n * U, principal: offerSize, buyback: (offerSize * 102n) / 100n, minPrincipal: S / 200n, duration: day, expiry: now() + 3600, epoch: await epochOf(lender2.publicKey), salt: nextSalt() });
  cfg = (await config())!;
  const l2 = cfg.loanCount + 1n;
  const fill = S / 100n; // 0.01 SOL
  const bSol2 = await held(wsol, borrower.publicKey);
  await send("accept the offer for 0.01 SOL", await lien.accept(borrower.publicKey, standing, fill, l2, HEAD), [borrower]);
  const q = quote(standing.terms, fill);
  L = await loan(l2);
  check("offer: a partial fill starts a SOL loan against USDC at the offer's ratio", L.principal === fill && L.collateralAmount === q.collateralIn && L.buyback === q.buybackDue && (await held(wsol, borrower.publicKey)) === bSol2 + fill - fill / 200n && (await held(L.noteMint, lender2.publicKey)) === 1n);
  await send("withdraw the offer", [await lien.cancelOffer(lender2.publicKey, offerHash(lender2.publicKey, null, usdc, wsol, standing.terms))], [lender2]);
  await refused("withdraw: the rest of the offer can no longer be taken", "OfferCancelled", await lien.accept(borrower.publicKey, standing, fill, l2 + 1n, HEAD), [borrower]);

  // ---------------------------------------------------------------- a private offer, used to refinance
  const refiSize = (S * 12n) / 1000n; // 0.012 SOL
  await send("second lender wraps 0.012 SOL and allows the program to lend it", [...wrap(lender.publicKey, refiSize), createApproveInstruction(ata(wsol, lender.publicKey), pda.escrow(), lender.publicKey, refiSize)], [lender]);
  const priv = sign(lender, borrower.publicKey, usdc, wsol, { collateralAmount: 2n * U, principal: refiSize, buyback: (refiSize * 1025n) / 1000n, minPrincipal: 0n, duration: day, expiry: now() + 3600, epoch: await epochOf(lender.publicKey), salt: nextSalt() });
  cfg = (await config())!;
  const l3 = cfg.loanCount + 1n;
  {
    // Another wallet presents the same signed offer as its own.
    const pre = [makeAta(lender2.publicKey, usdc, lender2.publicKey)];
    const [, acceptIx] = await lien.accept(lender2.publicKey, { ...priv, taker: lender2.publicKey }, refiSize, l3, HEAD + pre.length);
    const [checkIx] = await lien.accept(borrower.publicKey, priv, refiSize, l3, HEAD + pre.length);
    await refused("private offer: another wallet cannot take it", "BadSignature", [...pre, checkIx, acceptIx], [lender2]);
  }
  const old = await loan(l2);
  const bSol3 = await held(wsol, borrower.publicKey);
  await send("refinance into the private offer", await lien.refinance(borrower.publicKey, l2, { vault: old.vault, assetMint: wsol, collateralMint: usdc }, priv, refiSize, l3, HEAD), [borrower]);
  const fresh = await loan(l3);
  const net = refiSize - refiSize / 200n;
  check("refinance: the old loan is repaid, the new one starts, the borrower receives the surplus", (await loan(l2)).status === STATUS.repaid && fresh.status === STATUS.active && fresh.vault.equals(old.vault) && (await held(wsol, borrower.publicKey)) === bSol3 + net - old.buyback);
  const l2Sol = await held(wsol, lender2.publicKey);
  await send("old lender collects the old buyback", [await lien.claimRepaid(lender2.publicKey, l2, { noteMint: old.noteMint, assetMint: wsol })], [lender2]);
  check("refinance: the old lender collects its buyback", (await held(wsol, lender2.publicKey)) === l2Sol + old.buyback);

  // ---------------------------------------------------------------- the note, listed and bought
  const price = refiSize;
  await send("list the note for 0.012 SOL", [await lien.listNote(lender.publicKey, fresh.noteMint, wsol, price)], [lender]);
  await refused("note sale: a buyer naming another price is refused", "ListingChanged", [await lien.buyNote(lender2.publicKey, fresh.noteMint, { seller: lender.publicKey, assetMint: wsol, price: price - 1n })], [lender2]);
  const sellerSol = await held(wsol, lender.publicKey);
  await send("buy the note", [await lien.buyNote(lender2.publicKey, fresh.noteMint, { seller: lender.publicKey, assetMint: wsol, price })], [lender2]);
  check("note sale: the buyer holds the note and the seller is paid", (await held(fresh.noteMint, lender2.publicKey)) === 1n && (await held(fresh.noteMint, lender.publicKey)) === 0n && (await held(wsol, lender.publicKey)) === sellerSol + price);
  const bUsdc2 = await held(usdc, borrower.publicKey);
  await send("repay the refinanced loan", [await lien.repay(borrower.publicKey, l3, { borrower: borrower.publicKey, vault: fresh.vault, assetMint: wsol, collateralMint: usdc })], [borrower]);
  check("repay: the USDC collateral is back with the borrower", (await held(usdc, borrower.publicKey)) === bUsdc2 + fresh.collateralAmount);
  await refused("note sale: the seller can no longer collect", "NotHolder", [await lien.claimRepaid(lender.publicKey, l3, { noteMint: fresh.noteMint, assetMint: wsol })], [lender]);
  const buyerSol = await held(wsol, lender2.publicKey);
  await send("the note's buyer collects", [await lien.claimRepaid(lender2.publicKey, l3, { noteMint: fresh.noteMint, assetMint: wsol })], [lender2]);
  check("note sale: the buyer collects the buyback", (await held(wsol, lender2.publicKey)) === buyerSol + fresh.buyback);

  // ---------------------------------------------------------------- fees and books
  cfg = (await config())!;
  for (const [name, mint] of [["USDC", usdc], ["SOL", wsol]] as const) {
    const waiting = await tokens(pda.fees(mint));
    const before = await held(mint, cfg.feeRecipient);
    await send(`send the ${name} fees to the fee wallet`, [makeAta(deployer.publicKey, mint, cfg.feeRecipient), await lien.sweepFees(mint, cfg.feeRecipient)], [deployer]);
    check(`fee sweep: the ${name} fees reach the fee wallet`, waiting > 0n && (await held(mint, cfg.feeRecipient)) === before + waiting, `${waiting} sent`);
  }
  await books((await config())!, true);

  const t = tally();
  console.log(`\n${t.passed} passed, ${t.failed} failed`);
  await report(where, start);
  console.log(`The deployer holds ${sol(await conn.getBalance(deployer.publicKey))} SOL. Run again with --sweep --yes to bring back what the test wallets hold.`);
  if (t.failed) process.exit(1);
}

main().catch(async (e) => {
  console.error(`FAIL  the test stopped: ${(e as Error).message}`);
  console.error("Whatever the test wallets hold can be brought back with --sweep --yes.");
  process.exit(1);
});
