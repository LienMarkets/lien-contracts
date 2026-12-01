// Test harness: an in-process Solana VM with the Lien program loaded, stand-in mints for USDC
// and wrapped SOL, and helpers to send transactions and read balances.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AccountLayout,
  MINT_SIZE,
  MintLayout,
  TOKEN_PROGRAM_ID,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createTransferInstruction,
} from "@solana/spl-token";
import { AddressLookupTableAccount, AddressLookupTableProgram, Ed25519Program, Keypair, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, TransactionMessage, VersionedTransaction, type TransactionInstruction } from "@solana/web3.js";
import { Clock, FailedTransactionMetadata, LiteSVM } from "litesvm";
import nacl from "tweetnacl";
import { Lien, PROGRAM_ID, UPGRADEABLE_LOADER, ata, offerHash, offerMessage, pda, programData, type OfferTerms, type SignedOffer } from "../client/lien";

export const DAY = 86_400;
const HERE = dirname(fileURLToPath(import.meta.url));

export type ConfigState = { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; feeToken: PublicKey; feeFreeHold: bigint; paused: boolean; requestCount: bigint; loanCount: bigint; owedUsdc: bigint; owedSol: bigint; pendingKind: number; pendingEta: bigint };
export type LoanState = { id: bigint; borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; collateralAmount: bigint; principal: bigint; buyback: bigint; start: bigint; deadline: bigint; status: number; vault: PublicKey; noteMint: PublicKey };
export type RequestState = { id: bigint; borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; collateralAmount: bigint; principal: bigint; buyback: bigint; duration: bigint; expiry: bigint; open: boolean; vault: PublicKey };

// bn.js decimal printing is unreliable on current Node, so numbers are read through hex.
const big = (v: { toString(radix?: number): string }) => BigInt("0x" + v.toString(16));

export class Env {
  readonly svm = new LiteSVM();
  readonly lien = new Lien();
  readonly payer = Keypair.generate();
  readonly admin = Keypair.generate();
  readonly guardian = Keypair.generate();
  readonly feeWallet = Keypair.generate();
  usdc!: PublicKey;
  sol!: PublicKey;
  coin!: PublicKey;
  now = 1_800_000_000;

  static async create(opts: { minDuration?: number; maxDuration?: number; delay?: number; deployedBy?: PublicKey; skipInit?: boolean } = {}): Promise<Env> {
    const e = new Env();
    e.deployProgram(opts.deployedBy ?? e.payer.publicKey);
    e.svm.airdrop(e.payer.publicKey, 1_000_000_000_000n);
    for (const k of [e.admin, e.guardian, e.feeWallet]) e.svm.airdrop(k.publicKey, 10_000_000_000n);
    e.setTime(e.now);
    e.usdc = await e.createMint(6);
    e.sol = await e.createMint(9);
    e.coin = await e.createMint(6);
    e.makeTable();
    if (opts.skipInit) return e;
    await e.ok([await e.lien.initialize(e.payer.publicKey, e.usdc, e.sol, { admin: e.admin.publicKey, guardian: e.guardian.publicKey, feeRecipient: e.feeWallet.publicKey, minDuration: opts.minDuration ?? DAY, maxDuration: opts.maxDuration ?? 90 * DAY, delay: opts.delay ?? DAY })], []);
    return e;
  }

  /**
   * Puts the program on the chain the way a real deployment does: a program account that points
   * at a deployment record, which names the wallet allowed to upgrade it and holds the code.
   */
  deployProgram(authority: PublicKey) {
    const elf = readFileSync(join(HERE, "../target/deploy/lien.so"));
    const record = Buffer.alloc(45 + elf.length);
    record.writeUInt32LE(3, 0); // ProgramData
    record.writeBigUInt64LE(0n, 4); // deployed in slot 0
    record.writeUInt8(1, 12); // an upgrade authority is set
    authority.toBuffer().copy(record, 13);
    elf.copy(record, 45);
    this.svm.setAccount(programData(), { lamports: 10_000_000_000, data: record, owner: UPGRADEABLE_LOADER, executable: false, rentEpoch: 0 });
    const program = Buffer.alloc(36);
    program.writeUInt32LE(2, 0); // Program
    programData().toBuffer().copy(program, 4);
    this.svm.setAccount(PROGRAM_ID, { lamports: 10_000_000, data: program, owner: UPGRADEABLE_LOADER, executable: true, rentEpoch: 0 });
  }

  setTime(unix: number) {
    this.now = unix;
    const c = this.svm.getClock();
    this.svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, BigInt(unix)));
  }
  advance(seconds: number) {
    this.setTime(this.now + seconds);
  }

  /** The accounts every transaction repeats, kept in a lookup table so a long instruction still fits. */
  private table?: AddressLookupTableAccount;

  private makeTable() {
    const addresses = [pda.config(), pda.escrow(), this.usdc, this.sol, pda.pool(this.usdc), pda.pool(this.sol), pda.fees(this.usdc), pda.fees(this.sol), TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SystemProgram.programId, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program.programId, PROGRAM_ID, this.coin];
    const key = Keypair.generate().publicKey;
    // The table account, written directly: type 1, never deactivated, last extended at slot 0.
    const head = Buffer.alloc(56);
    head.writeUInt32LE(1, 0);
    head.writeBigUInt64LE(0xffffffffffffffffn, 4);
    head.writeBigUInt64LE(0n, 12);
    head.writeUInt8(0, 20);
    head.writeUInt8(0, 21); // no authority: the table is frozen
    const data = Buffer.concat([head, ...addresses.map((a) => a.toBuffer())]);
    this.svm.setAccount(key, { lamports: 10_000_000, data, owner: AddressLookupTableProgram.programId, executable: false, rentEpoch: 0 });
    this.table = new AddressLookupTableAccount({ key, state: { deactivationSlot: 0xffffffffffffffffn, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses } });
  }

  private tx(ixs: TransactionInstruction[], signers: Keypair[]) {
    const msg = new TransactionMessage({ payerKey: this.payer.publicKey, recentBlockhash: this.svm.latestBlockhash(), instructions: ixs }).compileToV0Message(this.table ? [this.table] : []);
    const t = new VersionedTransaction(msg);
    const seen = new Set<string>();
    t.sign([this.payer, ...signers].filter((k) => !seen.has(k.publicKey.toBase58()) && seen.add(k.publicKey.toBase58())));
    const res = this.svm.sendTransaction(t);
    // a fresh blockhash for the next one, so two identical transactions are never confused
    this.svm.expireBlockhash();
    return res;
  }

  /** Sends and expects success. */
  async ok(ixs: (TransactionInstruction | Promise<TransactionInstruction>)[], signers: Keypair[]) {
    const res = this.tx(await Promise.all(ixs), signers);
    if (res instanceof FailedTransactionMetadata) throw new Error(`${res.toString()}\n${res.meta().logs().join("\n")}`);
    return res;
  }

  /** Sends and expects a refusal. Returns the program's error name. */
  async err(ixs: (TransactionInstruction | Promise<TransactionInstruction>)[], signers: Keypair[]): Promise<string> {
    const res = this.tx(await Promise.all(ixs), signers);
    if (!(res instanceof FailedTransactionMetadata)) throw new Error("expected the transaction to fail, but it went through");
    const logs = res.meta().logs().join("\n");
    const named = /Error Code: (\w+)/.exec(logs);
    if (named) return named[1];
    if (/insufficient funds/i.test(logs)) return "InsufficientFunds";
    if (/owner does not match/i.test(logs)) return "OwnerMismatch";
    if (process.env.SHOW_LOGS) console.log(logs);
    return `Other: ${/err: ([^,]+(?:\([^)]*\))*)/.exec(res.toString())?.[1] ?? res.toString().slice(0, 120)}`;
  }

  wallet(sol = 10): Keypair {
    const k = Keypair.generate();
    this.svm.airdrop(k.publicKey, BigInt(sol) * 1_000_000_000n);
    return k;
  }

  async createMint(decimals: number): Promise<PublicKey> {
    const mint = Keypair.generate();
    await this.ok(
      [
        SystemProgram.createAccount({ fromPubkey: this.payer.publicKey, newAccountPubkey: mint.publicKey, space: MINT_SIZE, lamports: Number(this.svm.minimumBalanceForRentExemption(BigInt(MINT_SIZE))), programId: TOKEN_PROGRAM_ID }),
        createInitializeMint2Instruction(mint.publicKey, decimals, this.payer.publicKey, null),
      ],
      [mint],
    );
    return mint.publicKey;
  }

  /** Gives a wallet tokens, creating its token account if needed. */
  async give(mint: PublicKey, owner: PublicKey, amount: bigint) {
    await this.ok([createAssociatedTokenAccountIdempotentInstruction(this.payer.publicKey, ata(mint, owner), owner, mint), createMintToInstruction(mint, ata(mint, owner), this.payer.publicKey, amount)], []);
  }

  async ensureAta(mint: PublicKey, owner: PublicKey) {
    await this.ok([createAssociatedTokenAccountIdempotentInstruction(this.payer.publicKey, ata(mint, owner), owner, mint)], []);
  }

  /** A lender lets the desk take up to `amount` of an asset from their account when an offer of theirs is filled. */
  async allow(owner: Keypair, mint: PublicKey, amount: bigint) {
    await this.ok([createApproveInstruction(ata(mint, owner.publicKey), pda.escrow(), owner.publicKey, amount)], [owner]);
  }

  async transferToken(owner: Keypair, mint: PublicKey, to: PublicKey, amount: bigint) {
    await this.ok([createAssociatedTokenAccountIdempotentInstruction(this.payer.publicKey, ata(mint, to), to, mint), createTransferInstruction(ata(mint, owner.publicKey), ata(mint, to), owner.publicKey, amount)], [owner]);
  }

  bal(mint: PublicKey, owner: PublicKey): bigint {
    return this.tokenAmount(ata(mint, owner));
  }
  tokenAmount(account: PublicKey): bigint {
    const a = this.svm.getAccount(account);
    if (!a || a.data.length < AccountLayout.span) return 0n;
    return AccountLayout.decode(Buffer.from(a.data)).amount;
  }
  exists(account: PublicKey): boolean {
    const a = this.svm.getAccount(account);
    return !!a && a.lamports > 0;
  }
  mintInfo(mint: PublicKey) {
    const a = this.svm.getAccount(mint)!;
    const m = MintLayout.decode(Buffer.from(a.data));
    return { supply: m.supply, hasAuthority: m.mintAuthorityOption === 1, decimals: m.decimals };
  }

  config(): ConfigState {
    const c = this.lien.decode<Record<string, never>>("config", this.svm.getAccount(pda.config())!.data) as Record<string, { toString(radix?: number): string }> & { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; feeToken: PublicKey; paused: boolean; pendingKind: number };
    return { admin: c.admin, guardian: c.guardian, feeRecipient: c.feeRecipient, feeToken: c.feeToken, feeFreeHold: big(c.feeFreeHold), paused: c.paused, requestCount: big(c.requestCount), loanCount: big(c.loanCount), owedUsdc: big(c.owedUsdc), owedSol: big(c.owedSol), pendingKind: c.pendingKind, pendingEta: big(c.pendingEta) };
  }
  loan(id: bigint): LoanState {
    const l = this.lien.decode<Record<string, never>>("loan", this.svm.getAccount(pda.loan(id))!.data) as Record<string, { toString(radix?: number): string }> & { borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; vault: PublicKey; noteMint: PublicKey; status: number };
    return { id: big(l.id), borrower: l.borrower, collateralMint: l.collateralMint, assetMint: l.assetMint, collateralAmount: big(l.collateralAmount), principal: big(l.principal), buyback: big(l.buyback), start: big(l.start), deadline: big(l.deadline), status: l.status, vault: l.vault, noteMint: l.noteMint };
  }
  request(id: bigint): RequestState {
    const r = this.lien.decode<Record<string, never>>("request", this.svm.getAccount(pda.request(id))!.data) as Record<string, { toString(radix?: number): string }> & { borrower: PublicKey; collateralMint: PublicKey; assetMint: PublicKey; vault: PublicKey; open: boolean };
    return { id: big(r.id), borrower: r.borrower, collateralMint: r.collateralMint, assetMint: r.assetMint, collateralAmount: big(r.collateralAmount), principal: big(r.principal), buyback: big(r.buyback), duration: big(r.duration), expiry: big(r.expiry), open: r.open, vault: r.vault };
  }

  /** A lender signs an offer the way a wallet would: the offer text, with their key. */
  signOffer(lender: Keypair, collateralMint: PublicKey, assetMint: PublicKey, terms: Partial<OfferTerms> & { collateralAmount: bigint; principal: bigint; buyback: bigint }, taker: PublicKey | null = null): SignedOffer {
    const t: OfferTerms = { minPrincipal: 0n, duration: 7 * DAY, expiry: this.now + 30 * DAY, epoch: 0n, salt: BigInt(Math.floor(Math.random() * 1e15)), private: taker !== null, ...terms };
    const hash = offerHash(lender.publicKey, taker, collateralMint, assetMint, t);
    return { lender: lender.publicKey, taker, collateralMint, assetMint, terms: t, signature: nacl.sign.detached(offerMessage(hash), lender.secretKey) };
  }

  // ------------------------------------------------------------- common flows

  async openRequest(borrower: Keypair, a: { collateral?: PublicKey; asset?: PublicKey; collateralAmount: bigint; principal: bigint; buyback: bigint; duration?: number; expiry?: number }): Promise<bigint> {
    const id = this.config().requestCount + 1n;
    await this.ok([this.lien.openRequest(borrower.publicKey, id, a.collateral ?? this.coin, a.asset ?? this.usdc, { collateralAmount: a.collateralAmount, principal: a.principal, buyback: a.buyback, duration: a.duration ?? 7 * DAY, expiry: a.expiry ?? 0 })], [borrower]);
    return id;
  }

  async fund(lender: Keypair, requestId: bigint, feeTokenAccount: PublicKey | null = null): Promise<bigint> {
    const r = this.request(requestId);
    const id = this.config().loanCount + 1n;
    await this.ensureAta(r.assetMint, r.borrower);
    await this.ok([this.lien.fund(lender.publicKey, requestId, id, r, feeTokenAccount)], [lender]);
    return id;
  }

  async accept(borrower: Keypair, o: SignedOffer, principalOut: bigint, feeTokenAccount: PublicKey | null = null): Promise<bigint> {
    const id = this.config().loanCount + 1n;
    await this.ensureAta(o.assetMint, borrower.publicKey);
    await this.ok(await this.lien.accept(borrower.publicKey, o, principalOut, id, 0, feeTokenAccount), [borrower]);
    return id;
  }

  async acceptErr(borrower: Keypair, o: SignedOffer, principalOut: bigint): Promise<string> {
    const id = this.config().loanCount + 1n;
    await this.ensureAta(o.assetMint, borrower.publicKey);
    return this.err(await this.lien.accept(borrower.publicKey, o, principalOut, id, 0), [borrower]);
  }

  async repay(payer: Keypair, loanId: bigint) {
    await this.ok([this.lien.repay(payer.publicKey, loanId, this.loan(loanId))], [payer]);
  }

  async claim(holder: Keypair, loanId: bigint) {
    const l = this.loan(loanId);
    if (l.status === 2) {
      await this.ensureAta(l.assetMint, holder.publicKey);
      await this.ok([this.lien.claimRepaid(holder.publicKey, loanId, l)], [holder]);
    } else {
      await this.ensureAta(l.collateralMint, holder.publicKey);
      await this.ok([this.lien.claimCollateral(holder.publicKey, loanId, l)], [holder]);
    }
  }

  /** A funded USDC loan: 1,000,000 coin for 1,000 USDC, 1,050 back in 7 days. */
  async standardLoan(borrower: Keypair, lender: Keypair): Promise<bigint> {
    const rid = await this.openRequest(borrower, { collateralAmount: 1_000_000_000_000n, principal: 1_000_000_000n, buyback: 1_050_000_000n });
    return this.fund(lender, rid);
  }

  /** Every pool holds exactly what is owed, and every live vault holds exactly its collateral. */
  assertSolvent(assert: { equal: (a: unknown, b: unknown, m?: string) => void }) {
    const c = this.config();
    assert.equal(this.tokenAmount(pda.pool(this.usdc)), c.owedUsdc, "USDC pool must equal what is owed");
    assert.equal(this.tokenAmount(pda.pool(this.sol)), c.owedSol, "SOL pool must equal what is owed");
    let owedUsdc = 0n;
    let owedSol = 0n;
    for (let id = 1n; id <= c.loanCount; id++) {
      const l = this.loan(id);
      if (l.status === 2) {
        if (l.assetMint.equals(this.usdc)) owedUsdc += l.buyback;
        else owedSol += l.buyback;
      }
    }
    assert.equal(c.owedUsdc, owedUsdc, "owed USDC must be the sum of repaid loans");
    assert.equal(c.owedSol, owedSol, "owed SOL must be the sum of repaid loans");
    // vaults: a refinanced loan hands its vault on, so count per vault
    const vaults = new Map<string, bigint>();
    for (let id = 1n; id <= c.requestCount; id++) {
      const r = this.request(id);
      if (r.open) vaults.set(r.vault.toBase58(), (vaults.get(r.vault.toBase58()) ?? 0n) + r.collateralAmount);
    }
    for (let id = 1n; id <= c.loanCount; id++) {
      const l = this.loan(id);
      if (l.status === 1) vaults.set(l.vault.toBase58(), (vaults.get(l.vault.toBase58()) ?? 0n) + l.collateralAmount);
    }
    for (const [v, want] of vaults) assert.equal(this.tokenAmount(new PublicKey(v)), want, "a vault must hold exactly its collateral");
  }
}

export { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, pda, ata };
