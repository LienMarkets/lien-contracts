/**
 * Shared pieces of the deployment scripts: which chain and program they talk to, the wallets,
 * sending a transaction and reading the program's accounts. Keys are read from
 * ~/.config/lien/solana and never printed.
 */
import { TEST_COPY } from "./env";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AccountLayout, TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction, createBurnInstruction, createCloseAccountInstruction, createTransferInstruction } from "@solana/spl-token";
import { AddressLookupTableAccount, ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { Lien, PROGRAM_ID, ata, pda, programData } from "../client/lien";

export { TEST_COPY };
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const flag = (name: string) => process.argv.includes(`--${name}`);
export const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

const NAMED: Record<string, string> = { mainnet: "https://api.mainnet-beta.solana.com", "mainnet-beta": "https://api.mainnet-beta.solana.com", devnet: "https://api.devnet.solana.com", local: "http://127.0.0.1:8899" };
const given = arg("url") ?? arg("rpc") ?? process.env.SOLANA_RPC_URL ?? "local";
export const RPC = NAMED[given] ?? given;
export const conn = new Connection(RPC, "confirmed");
export const lien = new Lien();
export const YES = flag("yes");

export const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const REAL_USDC = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
export type Cluster = "mainnet" | "devnet" | "local";
export async function cluster(): Promise<Cluster> {
  const g = await conn.getGenesisHash();
  if (g === MAINNET_GENESIS) return "mainnet";
  if (g === "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") return "devnet";
  return "local";
}

export const key = (name: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(join(homedir(), ".config/lien/solana", `${name}.json`), "utf8")) as number[]));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const big = (v: { toString(radix?: number): string }) => BigInt("0x" + v.toString(16));
export const sol = (lamports: number | bigint) => (Number(lamports) / 1e9).toFixed(6);
export const HEAD = 2; // the compute limit and its price always come first

/** Micro-lamports per compute unit. A small tip so transactions land on a busy chain. */
const PRICE = Number(arg("price") ?? 20_000);
let table: AddressLookupTableAccount | undefined;
export const useTable = (t: AddressLookupTableAccount | undefined) => {
  table = t;
};

async function build(payer: PublicKey, ixs: TransactionInstruction[], units = 400_000) {
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  const all = [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRICE }), ...ixs];
  return new VersionedTransaction(new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions: all }).compileToV0Message(table ? [table] : []));
}

export const sent: { label: string; signature: string }[] = [];

/** Sends one versioned transaction and waits until the chain confirms it. A dry run comes first, so a doomed transaction costs nothing. */
export async function send(label: string, ixs: TransactionInstruction[], signers: Keypair[]): Promise<string> {
  const tx = await build(signers[0].publicKey, ixs);
  tx.sign(signers);
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" });
  if (sim.value.err) throw new Error(`${label}: the dry run failed: ${JSON.stringify(sim.value.err)}\n${(sim.value.logs ?? []).slice(-8).join("\n")}`);
  const raw = tx.serialize();
  const sig = await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 });
  for (let i = 0; i < 240; i++) {
    // A transaction can be dropped without a word, so it is sent again until it lands or its blockhash runs out.
    if (i > 0 && i % 8 === 0) await conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
    const s = (await conn.getSignatureStatuses([sig])).value[0];
    if (s?.err) throw new Error(`${label}: failed onchain: ${JSON.stringify(s.err)} (${sig})`);
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) {
      sent.push({ label, signature: sig });
      return sig;
    }
    await sleep(250);
  }
  throw new Error(`${label}: not confirmed in time (${sig}). Check it before sending anything again.`);
}

/** The program's error name for a transaction that must fail, from a dry run. Null when it would succeed. */
export async function refusal(ixs: TransactionInstruction[], signers: Keypair[]): Promise<string | null> {
  const tx = await build(signers[0].publicKey, ixs);
  tx.sign(signers);
  const sim = await conn.simulateTransaction(tx, { sigVerify: false, commitment: "confirmed" });
  if (!sim.value.err) return null;
  return /Error Code: (\w+)/.exec((sim.value.logs ?? []).join("\n"))?.[1] ?? JSON.stringify(sim.value.err);
}

export async function tokens(account: PublicKey): Promise<bigint> {
  const info = await conn.getAccountInfo(account);
  return info && info.data.length >= 72 ? AccountLayout.decode(info.data).amount : 0n;
}
export const held = (mint: PublicKey, owner: PublicKey) => tokens(ata(mint, owner));
export const makeAta = (payer: PublicKey, mint: PublicKey, owner: PublicKey) => createAssociatedTokenAccountIdempotentInstruction(payer, ata(mint, owner), owner, mint);

type Bn = { toString(radix?: number): string };
export type Cfg = { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; usdcMint: PublicKey; solMint: PublicKey; minDuration: bigint; maxDuration: bigint; delay: bigint; paused: boolean; requestCount: bigint; loanCount: bigint; owedUsdc: bigint; owedSol: bigint };
export async function config(): Promise<Cfg | null> {
  const info = await conn.getAccountInfo(pda.config());
  if (!info) return null;
  const c = lien.decode<unknown>("config", info.data) as Record<string, Bn> & { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; usdcMint: PublicKey; solMint: PublicKey; paused: boolean };
  return { admin: c.admin, guardian: c.guardian, feeRecipient: c.feeRecipient, usdcMint: c.usdcMint, solMint: c.solMint, minDuration: big(c.minDuration), maxDuration: big(c.maxDuration), delay: big(c.delay), paused: c.paused, requestCount: big(c.requestCount), loanCount: big(c.loanCount), owedUsdc: big(c.owedUsdc), owedSol: big(c.owedSol) };
}

export type LoanAcc = { borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; collateralAmount: bigint; principal: bigint; buyback: bigint; deadline: bigint; status: number; vault: PublicKey; noteMint: PublicKey };
export async function loan(id: bigint): Promise<LoanAcc> {
  const info = await conn.getAccountInfo(pda.loan(id));
  if (!info) throw new Error(`Loan ${id} does not exist.`);
  const l = lien.decode<unknown>("loan", info.data) as Record<string, Bn> & { borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; status: number; vault: PublicKey; noteMint: PublicKey };
  return { borrower: l.borrower, collateralMint: l.collateralMint, assetMint: l.assetMint, collateralAmount: big(l.collateralAmount), principal: big(l.principal), buyback: big(l.buyback), deadline: big(l.deadline), status: l.status, vault: l.vault, noteMint: l.noteMint };
}

export async function epochOf(who: PublicKey): Promise<bigint> {
  const info = await conn.getAccountInfo(pda.epoch(who));
  return info ? big((lien.decode<unknown>("epoch", info.data) as { epoch: Bn }).epoch) : 0n;
}

/** The program's deployment record: the slot it was last deployed in and who may replace its code. */
export async function deployment(): Promise<{ slot: number; authority: PublicKey | null } | null> {
  const info = await conn.getAccountInfo(programData());
  if (!info || info.data.length < 45 || info.data.readUInt32LE(0) !== 3) return null;
  return { slot: Number(info.data.readBigUInt64LE(4)), authority: info.data[12] === 1 ? new PublicKey(info.data.subarray(13, 45)) : null };
}

export type DeploymentFile = {
  programId: string;
  deploySlot: number;
  lookupTable: string | null;
  admin: string | null;
  guardian: string | null;
  feeRecipient: string | null;
  delay: number;
  minDuration: number;
  maxDuration: number;
  immutable: boolean;
  /** Only in a test setup: the stand-in tokens it uses. */
  assets?: { USDC: string };
  coins?: { key: string; address: string; decimals: number }[];
};
export const deploymentPath = (tag: string) => join(ROOT, "deployments", `${tag}.json`);
export function readDeployment(tag: string): DeploymentFile | null {
  const p = deploymentPath(tag);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as DeploymentFile) : null;
}
export function writeDeployment(tag: string, d: DeploymentFile) {
  mkdirSync(join(ROOT, "deployments"), { recursive: true });
  writeFileSync(deploymentPath(tag), JSON.stringify(d, null, 2) + "\n");
}
export const defaultTag = async () => `${await cluster()}${TEST_COPY ? "-test" : ""}`;

/** Every address the larger transactions repeat, for the lookup table. */
export function tableAddresses(usdc: PublicKey, solMint: PublicKey, extra: PublicKey[]): PublicKey[] {
  return [pda.config(), pda.escrow(), usdc, solMint, pda.pool(usdc), pda.pool(solMint), pda.fees(usdc), pda.fees(solMint), ...extra, PROGRAM_ID, ComputeBudgetProgram.programId];
}

export async function loadTable(address: string | null | undefined): Promise<AddressLookupTableAccount | undefined> {
  if (!address) return undefined;
  const got = (await conn.getAddressLookupTable(new PublicKey(address))).value ?? undefined;
  useTable(got);
  return got;
}

/**
 * Returns everything a test wallet holds to `to`: the tokens it can move, the SOL locked in
 * its token accounts, and its SOL. Stand-in tokens that `burnable` may burn are burned so their
 * accounts can be closed. What cannot be moved is reported and left alone.
 */
export async function sweep(who: Keypair, to: PublicKey, burnable: (mint: PublicKey) => boolean, log: (line: string) => void) {
  const before = await conn.getBalance(who.publicKey);
  if (before === 0) return;
  const list = await conn.getTokenAccountsByOwner(who.publicKey, { programId: TOKEN_PROGRAM_ID });
  for (const { pubkey, account } of list.value) {
    const a = AccountLayout.decode(account.data);
    const ixs: TransactionInstruction[] = [];
    if (a.isNativeOption === 1) {
      // wrapped SOL: closing the account hands the SOL back
    } else if (a.amount > 0n && burnable(a.mint)) {
      ixs.push(createBurnInstruction(pubkey, a.mint, who.publicKey, a.amount));
    } else if (a.amount > 0n) {
      ixs.push(makeAta(who.publicKey, a.mint, to), createTransferInstruction(pubkey, ata(a.mint, to), who.publicKey, a.amount));
      log(`  ${who.publicKey.toBase58().slice(0, 4)}: ${a.amount} of ${a.mint.toBase58().slice(0, 6)} returned`);
    }
    ixs.push(createCloseAccountInstruction(pubkey, who.publicKey, who.publicKey));
    await send(`sweep ${pubkey.toBase58().slice(0, 6)}`, ixs, [who]).catch((e) => log(`  left in place: token account ${pubkey.toBase58()} (${(e as Error).message.split("\n")[0]})`));
  }
  const left = await conn.getBalance(who.publicKey);
  // The wallet must end at exactly zero: a few lamports left over would be refused as too little to keep an account open.
  const fee = 5_000 + Math.ceil((PRICE * 400_000) / 1_000_000);
  if (left > fee) {
    await send(`sweep SOL from ${who.publicKey.toBase58().slice(0, 4)}`, [SystemProgram.transfer({ fromPubkey: who.publicKey, toPubkey: to, lamports: left - fee })], [who]);
    log(`  ${who.publicKey.toBase58().slice(0, 4)}: ${sol(left - fee)} SOL returned`);
  }
}

let passed = 0;
let failed = 0;
export const lines: string[] = [];
export function check(name: string, ok: boolean, detail = "") {
  if (ok) passed += 1;
  else failed += 1;
  const line = `${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`;
  lines.push(line);
  console.log(line);
}
export const tally = () => ({ passed, failed });
export async function refused(name: string, want: string, ixs: TransactionInstruction[], signers: Keypair[]) {
  const got = await refusal(ixs, signers);
  check(name, got === want, got === want ? want : `wanted ${want}, got ${got ?? "success"}`);
}
