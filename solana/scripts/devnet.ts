/**
 * A full rehearsal of the Lien program with real transactions.
 *
 * Locally, against a really deployed program (the program accepts its setup only from the
 * wallet that deployed it, so loading it with --bpf-program no longer works):
 *
 *   solana-test-validator --ledger <new dir> --limit-ledger-size 50000000 \
 *     --deactivate-feature B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g --quiet
 *   solana airdrop 10 <deployer> --url http://127.0.0.1:8899
 *   scripts/deploy.sh --yes                      (or --test --yes for the test copy)
 *   npx tsx scripts/devnet.ts [--test-copy] [--rpc http://127.0.0.1:8899] [--out file.json]
 *
 * It creates stand-in USDC and coin mints, initializes the program with short terms when that
 * has not been done, creates the lookup table and walks every path a user can take, printing
 * PASS or FAIL for each check. With --out it writes the public addresses of the setup, which
 * the site can be pointed at for browser checks.
 *
 * On mainnet it refuses to run, with one exception: --mainnet-test-copy drives the short-lived
 * TEST COPY of the program (never the production program) through the timed paths only
 * (pause, a timelocked change, a loan left to pass its deadline), with stand-in tokens, test
 * wallets funded from the deployer in small amounts, and the setup scripts/setup.ts --test
 * wrote. --timed-only runs the same short list anywhere.
 *
 * Keys are read from ~/.config/lien/solana and never printed.
 */
import { TEST_COPY, TEST_COPY_ID } from "./env";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AccountLayout,
  MINT_SIZE,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createSyncNativeInstruction,
} from "@solana/spl-token";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  Ed25519Program,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionMessage,
  VersionedTransaction,
  type TransactionInstruction,
} from "@solana/web3.js";
import nacl from "tweetnacl";
import { CHANGE, Lien, PROGRAM_ID, STATUS, ata, offerHash, offerMessage, pda, quote, type OfferTerms, type SignedOffer } from "../client/lien";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const has = (name: string) => process.argv.includes(`--${name}`);
const NAMED: Record<string, string> = { mainnet: "https://api.mainnet-beta.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com", local: "http://127.0.0.1:8899" };
const GIVEN = arg("rpc") ?? arg("url") ?? process.env.SOLANA_RPC_URL ?? "local";
const RPC = NAMED[GIVEN] ?? GIVEN;
/** The mainnet mode: the test copy only, timed paths only, wallets funded from the deployer. */
const SMALL = has("mainnet-test-copy");
const TIMED = SMALL || has("timed-only");
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const OUT = arg("out");
const LOCAL = RPC.includes("127.0.0.1") || RPC.includes("localhost");

const conn = new Connection(RPC, "confirmed");
const lien = new Lien();
const key = (name: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(homedir(), ".config/lien/solana", `${name}.json`), "utf8")) as number[]));
const deployer = key("deployer");
const feeWallet = key("fees");
const borrower = key("test-borrower");
const lender = key("test-lender");
const lender2 = key("test-lender2");
const guardian = Keypair.generate();

const big = (v: { toString(radix?: number): string }) => BigInt("0x" + v.toString(16));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const HEAD = 2; // the compute limit and its price always come first
const PRICE = Number(arg("price") ?? (SMALL ? 20_000 : 1));
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

let table: AddressLookupTableAccount | undefined;

async function build(payer: PublicKey, ixs: TransactionInstruction[]) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const all = [ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRICE }), ...ixs];
  return new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: all }).compileToV0Message(table ? [table] : []));
}

/** Sends one versioned transaction and waits until the chain confirms it. Throws with the logs when it fails. */
async function send(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const tx = await build(signers[0].publicKey, ixs);
  tx.sign(signers);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 });
  for (let i = 0; i < 160; i++) {
    // A validator can drop a transaction without a word, so it is sent again until it lands.
    if (i > 0 && i % 8 === 0) await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    const s = (await conn.getSignatureStatuses([sig])).value[0];
    if (s?.err) {
      const got = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      throw new Error(`transaction failed: ${JSON.stringify(s.err)}\n${(got?.meta?.logMessages ?? []).join("\n")}`);
    }
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return sig;
    await sleep(250);
  }
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
  throw new Error(`The transaction was not confirmed in time. A dry run says: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).slice(-6).join("\n")}`);
}

/** The program's error name for a transaction that must fail, from a dry run. Null when it would succeed. */
async function refusal(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string | null> {
  const tx = await build(signers[0].publicKey, ixs);
  tx.sign(signers);
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" });
  if (!sim.value.err) return null;
  const logs = (sim.value.logs ?? []).join("\n");
  return /Error Code: (\w+)/.exec(logs)?.[1] ?? JSON.stringify(sim.value.err);
}

async function refused(name: string, want: string, ixs: TransactionInstruction[], signers: Keypair[]) {
  const got = await refusal(ixs, signers);
  check(name, got === want, got === want ? want : `wanted ${want}, got ${got ?? "success"}`);
}

async function tokens(account: PublicKey): Promise<bigint> {
  const info = await conn.getAccountInfo(account);
  return info ? AccountLayout.decode(info.data).amount : 0n;
}
const held = (mint: PublicKey, owner: PublicKey) => tokens(ata(mint, owner));

type Cfg = { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; usdcMint: PublicKey; delay: bigint; minDuration: bigint; paused: boolean; requestCount: bigint; loanCount: bigint; owedUsdc: bigint; owedSol: bigint };
async function config(): Promise<Cfg | null> {
  const info = await conn.getAccountInfo(pda.config());
  if (!info) return null;
  const c = lien.decode<Record<string, never>>("config", info.data) as unknown as Record<string, { toString(r?: number): string }> & { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; usdcMint: PublicKey; paused: boolean };
  return { admin: c.admin, guardian: c.guardian, feeRecipient: c.feeRecipient, usdcMint: c.usdcMint, delay: big(c.delay), minDuration: big(c.minDuration), paused: c.paused, requestCount: big(c.requestCount), loanCount: big(c.loanCount), owedUsdc: big(c.owedUsdc), owedSol: big(c.owedSol) };
}
const cfg = async () => (await config())!;

type LoanAcc = { borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; collateralAmount: bigint; principal: bigint; buyback: bigint; deadline: bigint; status: number; vault: PublicKey; noteMint: PublicKey };
async function loan(id: bigint): Promise<LoanAcc> {
  const info = await conn.getAccountInfo(pda.loan(id));
  const l = lien.decode<Record<string, never>>("loan", info!.data) as unknown as Record<string, { toString(r?: number): string }> & { borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; status: number; vault: PublicKey; noteMint: PublicKey };
  return { borrower: l.borrower, collateralMint: l.collateralMint, assetMint: l.assetMint, collateralAmount: big(l.collateralAmount), principal: big(l.principal), buyback: big(l.buyback), deadline: big(l.deadline), status: l.status, vault: l.vault, noteMint: l.noteMint };
}

async function createMint(decimals: number): Promise<PublicKey> {
  const mint = Keypair.generate();
  const lamports = await conn.getMinimumBalanceForRentExemption(MINT_SIZE);
  await send(
    [SystemProgram.createAccount({ fromPubkey: deployer.publicKey, newAccountPubkey: mint.publicKey, lamports, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }), createInitializeMint2Instruction(mint.publicKey, decimals, deployer.publicKey, null)],
    [deployer, mint],
  );
  return mint.publicKey;
}

async function mintTo(mint: PublicKey, owner: PublicKey, amount: bigint) {
  await send([createAssociatedTokenAccountIdempotentInstruction(deployer.publicKey, ata(mint, owner), owner, mint), createMintToInstruction(mint, ata(mint, owner), deployer.publicKey, amount)], [deployer]);
}

const makeAta = (payer: PublicKey, mint: PublicKey, owner: PublicKey) => createAssociatedTokenAccountIdempotentInstruction(payer, ata(mint, owner), owner, mint);

function sign(who: Keypair, taker: PublicKey | null, collateralMint: PublicKey, assetMint: PublicKey, t: Omit<OfferTerms, "private">): SignedOffer {
  const terms: OfferTerms = { ...t, private: taker !== null };
  const hash = offerHash(who.publicKey, taker, collateralMint, assetMint, terms);
  return { lender: who.publicKey, taker, collateralMint, assetMint, terms, signature: nacl.sign.detached(offerMessage(hash), who.secretKey) };
}

/** A lender's offer counter. It goes up each time the lender withdraws everything, so a second run on the same chain still signs valid offers. */
async function epochOf(who: PublicKey): Promise<bigint> {
  const info = await conn.getAccountInfo(pda.epoch(who));
  return info ? big((lien.decode<Record<string, never>>("epoch", info.data) as unknown as { epoch: { toString(r?: number): string } }).epoch) : 0n;
}

let salt = BigInt(Date.now());
const nextSalt = () => (salt += 1n);
const now = () => Math.floor(Date.now() / 1000);
const DAY = 86_400;
const U = 1_000_000n; // one USDC
const C = 100_000n; // one stand-in coin (5 decimals)

async function fund(who: PublicKey, sol: number) {
  if ((await conn.getBalance(who)) >= sol * 1e9) return;
  if (SMALL || !LOCAL) {
    // No faucet here: the deployer hands the test wallet what it needs.
    if (who.equals(deployer.publicKey)) throw new Error(`The deployer needs at least ${sol} SOL.`);
    await send([SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: who, lamports: Math.round(sol * 1e9) - (await conn.getBalance(who)) })], [deployer]);
    return;
  }
  const sig = await conn.requestAirdrop(who, sol * 1e9);
  for (let i = 0; i < 80; i++) {
    if ((await conn.getSignatureStatuses([sig])).value[0]?.confirmationStatus) return;
    await sleep(250);
  }
  throw new Error("The airdrop did not arrive.");
}

async function main() {
  const onMainnet = (await conn.getGenesisHash()) === MAINNET_GENESIS;
  if (onMainnet && !SMALL) throw new Error("This rehearsal does not run on mainnet. The one exception is the test copy: --mainnet-test-copy.");
  if (SMALL && (!TEST_COPY || PROGRAM_ID.toBase58() !== TEST_COPY_ID)) throw new Error("--mainnet-test-copy drives the test copy only.");
  console.log(`Rehearsal against ${onMainnet ? "MAINNET, test copy" : LOCAL ? "a local validator" : "a test chain"}${TIMED ? ", timed paths only" : ""}, program ${PROGRAM_ID.toBase58()}`);
  const program = await conn.getAccountInfo(PROGRAM_ID);
  if (!program?.executable) throw new Error("The Lien program is not on this chain. Deploy it first with scripts/deploy.sh.");

  const floats: [Keypair, number][] = SMALL ? [[borrower, 0.03], [lender, 0.03]] : [[deployer, 20], [borrower, 10], [lender, 30], [lender2, 30], [feeWallet, 1], [guardian, 1]];
  for (const [k, sol] of floats) await fund(k.publicKey, SMALL || LOCAL ? sol : Math.min(sol, 2));

  // ---------------------------------------------------------------- setup
  const existing = await config();
  if (SMALL && !existing) throw new Error("Set the test copy up first: npx tsx scripts/setup.ts --test --yes");
  const DELAY = existing ? Number(existing.delay) : 4;
  const MIN_TERM = existing ? Number(existing.minDuration) : 5;
  if (DELAY > 120 || MIN_TERM > 120) throw new Error("This program has production terms. The timed paths need the short terms of a test setup.");
  const usdc = existing ? existing.usdcMint : await createMint(6);
  const coin = await createMint(5);
  const coin2 = TIMED ? coin : await createMint(6);
  const sol = NATIVE_MINT;
  if (!existing) {
    await send([await lien.initialize(deployer.publicKey, usdc, sol, { admin: deployer.publicKey, guardian: guardian.publicKey, feeRecipient: feeWallet.publicKey, minDuration: MIN_TERM, maxDuration: 90 * DAY, delay: DELAY })], [deployer]);
  }
  const first = await cfg();
  check("program initialized with short terms", first.usdcMint.equals(usdc) && !first.paused);
  if (existing && !existing.admin.equals(deployer.publicKey)) throw new Error("This chain already has a Lien setup with another admin. Use a fresh local validator.");
  const guard = existing ? null : guardian;

  // The lookup table: every address the larger transactions repeat. One a setup already made is used as it is.
  const tag = arg("deployment") ?? `${onMainnet ? "mainnet" : LOCAL ? "local" : "devnet"}${TEST_COPY ? "-test" : ""}`;
  const file = join(ROOT, "deployments", `${tag}.json`);
  const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { programId: string; lookupTable: string | null }) : null;
  let tableKey: PublicKey;
  if (saved?.lookupTable && saved.programId === PROGRAM_ID.toBase58() && (await conn.getAccountInfo(new PublicKey(saved.lookupTable)))) {
    tableKey = new PublicKey(saved.lookupTable);
    table = (await conn.getAddressLookupTable(tableKey)).value ?? undefined;
  } else {
    if (SMALL) throw new Error(`No lookup table found in deployments/${tag}.json. Run scripts/setup.ts --test --yes first.`);
    let slot = await conn.getSlot("finalized");
    for (let i = 0; i < 120 && slot === 0; i++) {
      await sleep(500);
      slot = await conn.getSlot("finalized");
    }
    const [makeTable, madeKey] = AddressLookupTableProgram.createLookupTable({ authority: deployer.publicKey, payer: deployer.publicKey, recentSlot: slot });
    const addresses = [pda.config(), pda.escrow(), usdc, sol, pda.pool(usdc), pda.pool(sol), pda.fees(usdc), pda.fees(sol), TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SystemProgram.programId, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program.programId, PROGRAM_ID, ComputeBudgetProgram.programId];
    await send([makeTable, AddressLookupTableProgram.extendLookupTable({ lookupTable: madeKey, authority: deployer.publicKey, payer: deployer.publicKey, addresses })], [deployer]);
    for (let i = 0; i < 40 && !table; i++) {
      await sleep(500);
      const got = (await conn.getAddressLookupTable(madeKey)).value;
      // A table can be used from the slot after the one it was last extended in.
      if (got && got.state.addresses.length === addresses.length && (await conn.getSlot("confirmed")) > Number(got.state.lastExtendedSlot)) table = got;
    }
    tableKey = madeKey;
  }
  check("lookup table ready", Boolean(table), tableKey.toBase58());

  await mintTo(coin, borrower.publicKey, 5_000_000n * C);
  if (!TIMED) await mintTo(coin2, borrower.publicKey, 1_000_000n * 1_000_000n);
  await mintTo(usdc, borrower.publicKey, 20_000n * U);
  await mintTo(usdc, lender.publicKey, 100_000n * U);
  if (!TIMED) await mintTo(usdc, lender2.publicKey, 100_000n * U);

  if (OUT) {
    const setup = {
      deploySlot: await conn.getSlot("confirmed"),
      lookupTable: tableKey.toBase58(),
      admin: first.admin.toBase58(),
      guardian: first.guardian.toBase58(),
      feeRecipient: first.feeRecipient.toBase58(),
      delay: DELAY,
      minDuration: MIN_TERM,
      maxDuration: 90 * DAY,
      assets: { USDC: usdc.toBase58() },
      coins: [
        { key: "BONK", address: coin.toBase58(), decimals: 5 },
        { key: "WIF", address: coin2.toBase58(), decimals: 6 },
      ],
    };
    writeFileSync(OUT, JSON.stringify(setup));
    console.log(`Setup written to ${OUT}`);
  }

  let c = await cfg();
  let L: LoanAcc;
  let pauseLoan = 0n;

  /** A plain loan, for the paths that only need one to exist. */
  const quickLoan = async (duration: number): Promise<bigint> => {
    c = await cfg();
    const r = c.requestCount + 1n;
    await send([makeAta(borrower.publicKey, usdc, borrower.publicKey), await lien.openRequest(borrower.publicKey, r, coin, usdc, { collateralAmount: 200_000n * C, principal: 20n * U, buyback: 21n * U, duration, expiry: 0 })], [borrower]);
    const id = c.loanCount + 1n;
    await send([await lien.fund(lender.publicKey, r, id, { borrower: borrower.publicKey, assetMint: usdc })], [lender]);
    return id;
  };

  if (!TIMED) {
    // ---------------------------------------------------------------- request, cancel, fund, repay, collect
    c = await cfg();
    const r1 = c.requestCount + 1n;
    const coinsBefore = await held(coin, borrower.publicKey);
    await send([makeAta(borrower.publicKey, usdc, borrower.publicKey), await lien.openRequest(borrower.publicKey, r1, coin, usdc, { collateralAmount: 1_000_000n * C, principal: 100n * U, buyback: 105n * U, duration: 7 * DAY, expiry: 0 })], [borrower]);
    check("request: collateral is locked in its own vault", (await tokens(pda.requestVault(r1))) === 1_000_000n * C && (await held(coin, borrower.publicKey)) === coinsBefore - 1_000_000n * C);

    const r2 = r1 + 1n;
    await send([await lien.openRequest(borrower.publicKey, r2, coin, usdc, { collateralAmount: 5n * C, principal: 1n * U, buyback: 1n * U, duration: DAY, expiry: 0 })], [borrower]);
    await send([await lien.cancelRequest(borrower.publicKey, r2, pda.requestVault(r2), coin)], [borrower]);
    check("cancel: the borrower takes the coins back", (await held(coin, borrower.publicKey)) === coinsBefore - 1_000_000n * C);
    await refused("cancel by someone else is refused", "NotBorrower", [makeAta(lender.publicKey, coin, lender.publicKey), await lien.cancelRequest(lender.publicKey, r1, pda.requestVault(r1), coin)], [lender]);

    c = await cfg();
    const l1 = c.loanCount + 1n;
    const bUsdc = await held(usdc, borrower.publicKey);
    await send([await lien.fund(lender.publicKey, r1, l1, { borrower: borrower.publicKey, assetMint: usdc })], [lender]);
    const fee = (100n * U * 50n) / 10_000n;
    L = await loan(l1);
    check("fund: the borrower receives the principal less the 0.5% fee", (await held(usdc, borrower.publicKey)) === bUsdc + 100n * U - fee, `fee ${fee}`);
    check("fund: the lender holds the loan note", (await held(L.noteMint, lender.publicKey)) === 1n && L.status === STATUS.active);
    check("fund: the fee waits in the fee account", (await tokens(pda.fees(usdc))) >= fee);

    await send([await lien.repay(borrower.publicKey, l1, { borrower: borrower.publicKey, vault: L.vault, assetMint: usdc, collateralMint: coin })], [borrower]);
    c = await cfg();
    check("repay: the collateral is back with the borrower", (await held(coin, borrower.publicKey)) === coinsBefore);
    check("repay: the buyback waits in the pool for the note holder", c.owedUsdc === 105n * U && (await tokens(pda.pool(usdc))) >= 105n * U);
    await refused("repay twice is refused", "AccountNotInitialized", [await lien.repay(borrower.publicKey, l1, { borrower: borrower.publicKey, vault: L.vault, assetMint: usdc, collateralMint: coin })], [borrower]);

    const lUsdc = await held(usdc, lender.publicKey);
    await send([await lien.claimRepaid(lender.publicKey, l1, { noteMint: L.noteMint, assetMint: usdc })], [lender]);
    L = await loan(l1);
    check("collect: the note holder receives the buyback", (await held(usdc, lender.publicKey)) === lUsdc + 105n * U && L.status === STATUS.settled && (await cfg()).owedUsdc === 0n);

    // ---------------------------------------------------------------- signed offer, partial fill, withdraw
    await send([createApproveInstruction(ata(usdc, lender2.publicKey), pda.escrow(), lender2.publicKey, 10_000n * U)], [lender2]);
    const standing = sign(lender2, null, coin, usdc, { collateralAmount: 1_000_000n * C, principal: 100n * U, buyback: 104n * U, minPrincipal: 10n * U, duration: 14 * DAY, expiry: now() + DAY, epoch: await epochOf(lender2.publicKey), salt: nextSalt() });
    c = await cfg();
    const l2 = c.loanCount + 1n;
    const pre2 = [makeAta(borrower.publicKey, usdc, borrower.publicKey)];
    await send([...pre2, ...(await lien.accept(borrower.publicKey, standing, 40n * U, l2, HEAD + pre2.length))], [borrower]);
    const q40 = quote(standing.terms, 40n * U);
    L = await loan(l2);
    check("offer: a partial fill starts a loan at the offer's ratio", L.principal === 40n * U && L.collateralAmount === q40.collateralIn && L.buyback === q40.buybackDue && (await held(L.noteMint, lender2.publicKey)) === 1n);
    await refused("offer: more than what is left is refused", "FillTooLarge", await lien.accept(borrower.publicKey, standing, 70n * U, l2 + 1n, HEAD), [borrower]);
    await refused("offer: a fill under the smallest amount is refused", "FillTooSmall", await lien.accept(borrower.publicKey, standing, 5n * U, l2 + 1n, HEAD), [borrower]);
    {
      const [checkIx] = await lien.accept(borrower.publicKey, standing, 10n * U, l2 + 1n, HEAD);
      const tampered = { ...standing, terms: { ...standing.terms, buyback: 100n * U } };
      const [, acceptIx] = await lien.accept(borrower.publicKey, tampered, 10n * U, l2 + 1n, HEAD);
      await refused("offer: changed terms do not pass the signature check", "BadSignature", [checkIx, acceptIx], [borrower]);
    }
    await send([await lien.cancelOffer(lender2.publicKey, offerHash(lender2.publicKey, null, coin, usdc, standing.terms))], [lender2]);
    await refused("withdraw: a withdrawn offer cannot be filled", "OfferCancelled", await lien.accept(borrower.publicKey, standing, 20n * U, l2 + 1n, HEAD), [borrower]);

    const stale = sign(lender2, null, coin, usdc, { collateralAmount: 1_000_000n * C, principal: 50n * U, buyback: 52n * U, minPrincipal: 0n, duration: 14 * DAY, expiry: now() + DAY, epoch: await epochOf(lender2.publicKey), salt: nextSalt() });
    await send([await lien.cancelAllOffers(lender2.publicKey)], [lender2]);
    await refused("withdraw all: every earlier offer stops working", "WrongEpoch", await lien.accept(borrower.publicKey, stale, 20n * U, l2 + 1n, HEAD), [borrower]);

    // ---------------------------------------------------------------- private offer
    await send([createApproveInstruction(ata(usdc, lender.publicKey), pda.escrow(), lender.publicKey, 50_000n * U)], [lender]);
    const priv = sign(lender, borrower.publicKey, coin, usdc, { collateralAmount: 500_000n * C, principal: 60n * U, buyback: 63n * U, minPrincipal: 0n, duration: 10 * DAY, expiry: now() + DAY, epoch: await epochOf(lender.publicKey), salt: nextSalt() });
    await mintTo(coin, lender2.publicKey, 600_000n * C);
    {
      // Someone else presents the same signed offer as their own.
      const pre = [makeAta(lender2.publicKey, usdc, lender2.publicKey)];
      const asOther = { ...priv, taker: lender2.publicKey };
      const [, acceptIx] = await lien.accept(lender2.publicKey, asOther, 60n * U, l2 + 1n, HEAD + pre.length);
      const [checkIx] = await lien.accept(borrower.publicKey, priv, 60n * U, l2 + 1n, HEAD + pre.length);
      await refused("private offer: another wallet cannot take it", "BadSignature", [...pre, checkIx, acceptIx], [lender2]);
    }
    c = await cfg();
    const l3 = c.loanCount + 1n;
    pauseLoan = l3;
    await send(await lien.accept(borrower.publicKey, priv, 60n * U, l3, HEAD), [borrower]);
    L = await loan(l3);
    check("private offer: the named borrower accepts it", L.status === STATUS.active && L.principal === 60n * U && (await held(L.noteMint, lender.publicKey)) === 1n);

    // ---------------------------------------------------------------- a SOL loan, wrapped and unwrapped inside the transactions
    const wsolLender = ata(sol, lender.publicKey);
    await send([makeAta(lender.publicKey, sol, lender.publicKey), SystemProgram.transfer({ fromPubkey: lender.publicKey, toPubkey: wsolLender, lamports: 5_000_000_000n }), createSyncNativeInstruction(wsolLender), createApproveInstruction(wsolLender, pda.escrow(), lender.publicKey, 5_000_000_000n)], [lender]);
    const solOffer = sign(lender, null, coin, sol, { collateralAmount: 400_000n * C, principal: 2_000_000_000n, buyback: 2_100_000_000n, minPrincipal: 0n, duration: 5 * DAY, expiry: now() + DAY, epoch: await epochOf(lender.publicKey), salt: nextSalt() });
    c = await cfg();
    const l4 = c.loanCount + 1n;
    const wsolBorrower = ata(sol, borrower.publicKey);
    const lamportsBefore = await conn.getBalance(borrower.publicKey);
    {
      const pre = [makeAta(borrower.publicKey, sol, borrower.publicKey)];
      await send([...pre, ...(await lien.accept(borrower.publicKey, solOffer, 2_000_000_000n, l4, HEAD + pre.length)), createCloseAccountInstruction(wsolBorrower, borrower.publicKey, borrower.publicKey)], [borrower]);
    }
    const gained = (await conn.getBalance(borrower.publicKey)) - lamportsBefore;
    check("SOL loan: the borrower receives plain SOL and no wrapped account is left", gained > 1_970_000_000 && gained < 1_990_000_000 && (await conn.getAccountInfo(wsolBorrower)) === null, `${gained} lamports`);
    L = await loan(l4);
    {
      // Repaying in SOL: wrap the buyback, repay, close the wrapped account again.
      const pre = [makeAta(borrower.publicKey, sol, borrower.publicKey), SystemProgram.transfer({ fromPubkey: borrower.publicKey, toPubkey: wsolBorrower, lamports: L.buyback }), createSyncNativeInstruction(wsolBorrower)];
      await send([...pre, await lien.repay(borrower.publicKey, l4, { borrower: borrower.publicKey, vault: L.vault, assetMint: sol, collateralMint: coin }), createCloseAccountInstruction(wsolBorrower, borrower.publicKey, borrower.publicKey)], [borrower]);
    }
    check("SOL loan: repaid from plain SOL in one transaction", (await loan(l4)).status === STATUS.repaid && (await cfg()).owedSol === L.buyback && (await conn.getAccountInfo(wsolBorrower)) === null);
    await send([await lien.claimRepaid(lender.publicKey, l4, { noteMint: L.noteMint, assetMint: sol })], [lender]);
    check("SOL loan: the lender collects the buyback in wrapped SOL", (await loan(l4)).status === STATUS.settled && (await cfg()).owedSol === 0n);

    // ---------------------------------------------------------------- refinance
    const old = await loan(l2);
    const refi = sign(lender, null, coin, usdc, { collateralAmount: 900_000n * C, principal: 100n * U, buyback: 103n * U, minPrincipal: 0n, duration: 20 * DAY, expiry: now() + DAY, epoch: await epochOf(lender.publicKey), salt: nextSalt() });
    c = await cfg();
    const l5 = c.loanCount + 1n;
    const bBefore = await held(usdc, borrower.publicKey);
    const coinBefore = await held(coin, borrower.publicKey);
    await send(await lien.refinance(borrower.publicKey, l2, { vault: old.vault, assetMint: usdc, collateralMint: coin }, refi, 50n * U, l5, HEAD), [borrower]);
    const q50 = quote(refi.terms, 50n * U);
    const net = 50n * U - (50n * U * 50n) / 10_000n;
    const fresh = await loan(l5);
    check("refinance: the old loan is repaid and a new one starts", (await loan(l2)).status === STATUS.repaid && fresh.status === STATUS.active && fresh.collateralAmount === q50.collateralIn && fresh.vault.equals(old.vault));
    check("refinance: the borrower receives the surplus and the collateral difference", (await held(usdc, borrower.publicKey)) === bBefore + net - old.buyback && (await held(coin, borrower.publicKey)) === coinBefore + old.collateralAmount - q50.collateralIn);
    const l2Usdc = await held(usdc, lender2.publicKey);
    await send([await lien.claimRepaid(lender2.publicKey, l2, { noteMint: old.noteMint, assetMint: usdc })], [lender2]);
    check("refinance: the old lender collects the old buyback", (await held(usdc, lender2.publicKey)) === l2Usdc + old.buyback);

    // ---------------------------------------------------------------- note sale
    await send([await lien.listNote(lender.publicKey, fresh.noteMint, usdc, 49n * U)], [lender]);
    await refused("note sale: a buyer naming another price is refused", "ListingChanged", [await lien.buyNote(lender2.publicKey, fresh.noteMint, { seller: lender.publicKey, assetMint: usdc, price: 48n * U })], [lender2]);
    const sellerBefore = await held(usdc, lender.publicKey);
    await send([await lien.buyNote(lender2.publicKey, fresh.noteMint, { seller: lender.publicKey, assetMint: usdc, price: 49n * U })], [lender2]);
    check("note sale: the buyer holds the note and the seller is paid", (await held(fresh.noteMint, lender2.publicKey)) === 1n && (await held(fresh.noteMint, lender.publicKey)) === 0n && (await held(usdc, lender.publicKey)) === sellerBefore + 49n * U);
    await send([await lien.listNote(lender2.publicKey, fresh.noteMint, usdc, 60n * U)], [lender2]);
    await send([await lien.unlistNote(lender2.publicKey, fresh.noteMint)], [lender2]);
    check("note sale: a listing can be taken down", (await conn.getAccountInfo(pda.listing(fresh.noteMint))) === null);
    await send([await lien.repay(borrower.publicKey, l5, { borrower: borrower.publicKey, vault: fresh.vault, assetMint: usdc, collateralMint: coin })], [borrower]);
    await refused("note sale: the old holder can no longer collect", "NotHolder", [await lien.claimRepaid(lender.publicKey, l5, { noteMint: fresh.noteMint, assetMint: usdc })], [lender]);
    const buyerBefore = await held(usdc, lender2.publicKey);
    await send([await lien.claimRepaid(lender2.publicKey, l5, { noteMint: fresh.noteMint, assetMint: usdc })], [lender2]);
    check("note sale: the buyer collects the buyback", (await held(usdc, lender2.publicKey)) === buyerBefore + fresh.buyback);

    // ---------------------------------------------------------------- fee sweep
    c = await cfg();
    const waiting = await tokens(pda.fees(usdc));
    const feeBefore = await held(usdc, c.feeRecipient);
    await send([makeAta(borrower.publicKey, usdc, c.feeRecipient), await lien.sweepFees(usdc, c.feeRecipient)], [borrower]);
    check("fee sweep: anyone can send the fees, and only to the fee wallet", waiting > 0n && (await held(usdc, c.feeRecipient)) === feeBefore + waiting && (await tokens(pda.fees(usdc))) === 0n, `${waiting} sent`);
  }

  // ---------------------------------------------------------------- pause
  if (TIMED) pauseLoan = await quickLoan(7 * DAY);
  const pauser = guard ?? deployer;
  await send([await lien.setPaused(pauser.publicKey, true)], [pauser]);
  c = await cfg();
  await refused("pause: new requests are refused", "Paused", [await lien.openRequest(borrower.publicKey, c.requestCount + 1n, coin, usdc, { collateralAmount: 5n * C, principal: 1n * U, buyback: 1n * U, duration: DAY, expiry: 0 })], [borrower]);
  await refused("pause: a stranger cannot resume", "NotGuardian", [await lien.setPaused(borrower.publicKey, false)], [borrower]);
  L = await loan(pauseLoan);
  await send([await lien.repay(borrower.publicKey, pauseLoan, { borrower: borrower.publicKey, vault: L.vault, assetMint: usdc, collateralMint: coin })], [borrower]);
  await send([await lien.claimRepaid(lender.publicKey, pauseLoan, { noteMint: L.noteMint, assetMint: usdc })], [lender]);
  check("pause: repaying and collecting still work while paused", (await loan(pauseLoan)).status === STATUS.settled);
  await send([await lien.setPaused(pauser.publicKey, false)], [pauser]);
  check("pause: the guardian resumes new loans", !(await cfg()).paused);

  // ---------------------------------------------------------------- timelocked change
  await refused("change: only the admin can announce one", "NotAdmin", [await lien.announceChange(borrower.publicKey, CHANGE.feeRecipient, borrower.publicKey)], [borrower]);
  await send([await lien.announceChange(deployer.publicKey, CHANGE.guardian, lender2.publicKey)], [deployer]);
  await send([await lien.cancelChange(deployer.publicKey)], [deployer]);
  await refused("change: a cancelled change cannot be carried out", "BadChange", [await lien.executeChange(deployer.publicKey)], [deployer]);
  const newFeeWallet = Keypair.generate().publicKey;
  await send([await lien.announceChange(deployer.publicKey, CHANGE.feeRecipient, newFeeWallet)], [deployer]);
  await refused("change: it cannot be carried out before the wait is over", "TooEarly", [await lien.executeChange(deployer.publicKey)], [deployer]);
  await sleep((DELAY + 3) * 1000);
  await send([await lien.executeChange(deployer.publicKey)], [deployer]);
  check("change: carried out after the wait", (await cfg()).feeRecipient.equals(newFeeWallet));
  // Put the fee wallet back so the setup written for the site stays true.
  await send([await lien.announceChange(deployer.publicKey, CHANGE.feeRecipient, first.feeRecipient)], [deployer]);
  await sleep((DELAY + 3) * 1000);
  await send([await lien.executeChange(deployer.publicKey)], [deployer]);
  check("change: the fee wallet is restored the same way", (await cfg()).feeRecipient.equals(first.feeRecipient));

  // ---------------------------------------------------------------- a loan left to pass its deadline
  c = await cfg();
  const r3 = c.requestCount + 1n;
  await send([await lien.openRequest(borrower.publicKey, r3, coin, usdc, { collateralAmount: 200_000n * C, principal: 20n * U, buyback: 21n * U, duration: MIN_TERM, expiry: 0 })], [borrower]);
  const l6 = c.loanCount + 1n;
  await send([await lien.fund(lender.publicKey, r3, l6, { borrower: borrower.publicKey, assetMint: usdc })], [lender]);
  L = await loan(l6);
  await refused("deadline: the lender cannot take the collateral early", "NothingToClaim", [makeAta(lender.publicKey, coin, lender.publicKey), await lien.claimCollateral(lender.publicKey, l6, { borrower: borrower.publicKey, noteMint: L.noteMint, vault: L.vault, collateralMint: coin })], [lender]);
  for (let i = 0; i < 60; i++) {
    const t = await conn.getBlockTime(await conn.getSlot("confirmed"));
    if (t != null && BigInt(t) > L.deadline) break;
    await sleep(1000);
  }
  await refused("deadline: repaying late is refused", "PastDeadline", [await lien.repay(borrower.publicKey, l6, { borrower: borrower.publicKey, vault: L.vault, assetMint: usdc, collateralMint: coin })], [borrower]);
  const lCoin = await held(coin, lender.publicKey);
  await send([makeAta(lender.publicKey, coin, lender.publicKey), await lien.claimCollateral(lender.publicKey, l6, { borrower: borrower.publicKey, noteMint: L.noteMint, vault: L.vault, collateralMint: coin })], [lender]);
  check("deadline: the note holder keeps the collateral", (await held(coin, lender.publicKey)) === lCoin + 200_000n * C && (await loan(l6)).status === STATUS.seized);

  // ---------------------------------------------------------------- the books
  if (TIMED) {
    c = await cfg();
    check("books: the pools hold what is owed", (await tokens(pda.pool(usdc))) >= c.owedUsdc && c.owedUsdc === 0n && (await tokens(pda.pool(sol))) >= c.owedSol);
  } else {
    // One request is left open, so the site has something to show and the vault check has something to count.
    c = await cfg();
    const r4 = c.requestCount + 1n;
    await send([await lien.openRequest(borrower.publicKey, r4, coin, usdc, { collateralAmount: 300_000n * C, principal: 25n * U, buyback: 26n * U, duration: 7 * DAY, expiry: 0 })], [borrower]);
    c = await cfg();
    check("books: the pools hold what is owed and the open request's collateral is in its vault", (await tokens(pda.pool(usdc))) >= c.owedUsdc && c.owedUsdc === 0n && (await tokens(pda.pool(sol))) >= c.owedSol && (await tokens(pda.requestVault(r4))) === 300_000n * C);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error(`FAIL  the rehearsal stopped: ${(e as Error).message}`);
  process.exit(1);
});
