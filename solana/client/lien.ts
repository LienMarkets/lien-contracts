/**
 * Client for the Lien program on Solana: addresses, the offer hash and message, and one
 * function per instruction. It builds instructions only. Sending them is the caller's job,
 * so the same code serves the site, the backup page, the tests and the scripts.
 */
import { AnchorProvider, BN, Program, type Idl } from "@coral-xyz/anchor";
import { ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, Ed25519Program, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram, type TransactionInstruction } from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import idl from "../target/idl/lien.json";

/**
 * The program's address. Scripts can drive a second copy of the same code (a short-lived test
 * copy) by naming its address in LIEN_PROGRAM_ID before this file loads. The site never does.
 */
const NAMED = typeof process !== "undefined" ? process.env?.LIEN_PROGRAM_ID : undefined;
export const PROGRAM_ID = new PublicKey(NAMED || (idl as { address: string }).address);
export const STATUS = { active: 1, repaid: 2, settled: 3, seized: 4 } as const;
export const CHANGE = { feeRecipient: 1, feeToken: 2, guardian: 3, admin: 4 } as const;
export const FEE_BPS = 50n;

const u64 = (n: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const i64 = (n: bigint | number) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return b;
};
const find = (seeds: (Buffer | Uint8Array)[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];

/** The loader that holds upgradeable programs, and the record it keeps of this program's deployment. */
export const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const programData = () => PublicKey.findProgramAddressSync([PROGRAM_ID.toBuffer()], UPGRADEABLE_LOADER)[0];

export const pda = {
  config: () => find([Buffer.from("config")]),
  escrow: () => find([Buffer.from("escrow")]),
  pool: (mint: PublicKey) => find([Buffer.from("pool"), mint.toBuffer()]),
  fees: (mint: PublicKey) => find([Buffer.from("fees"), mint.toBuffer()]),
  request: (id: bigint) => find([Buffer.from("request"), u64(id)]),
  loan: (id: bigint) => find([Buffer.from("loan"), u64(id)]),
  requestVault: (id: bigint) => find([Buffer.from("vault"), Buffer.from("r"), u64(id)]),
  loanVault: (id: bigint) => find([Buffer.from("vault"), Buffer.from("l"), u64(id)]),
  note: (loanId: bigint) => find([Buffer.from("note"), u64(loanId)]),
  offer: (lender: PublicKey, hash: Uint8Array) => find([Buffer.from("offer"), lender.toBuffer(), Buffer.from(hash)]),
  epoch: (lender: PublicKey) => find([Buffer.from("epoch"), lender.toBuffer()]),
  listing: (noteMint: PublicKey) => find([Buffer.from("listing"), noteMint.toBuffer()]),
};

export const ata = (mint: PublicKey, owner: PublicKey) => getAssociatedTokenAddressSync(mint, owner, true);

/** The terms a lender signs. Amounts are in the tokens' smallest units, times are unix seconds. */
export type OfferTerms = {
  collateralAmount: bigint;
  principal: bigint;
  buyback: bigint;
  minPrincipal: bigint;
  duration: number;
  expiry: number;
  epoch: bigint;
  salt: bigint;
  /** true when the offer is for one borrower only */
  private: boolean;
};

export type SignedOffer = { lender: PublicKey; taker: PublicKey | null; collateralMint: PublicKey; assetMint: PublicKey; terms: OfferTerms; signature: Uint8Array };

/** The offer hash, computed exactly as the program computes it. */
export function offerHash(lender: PublicKey, taker: PublicKey | null, collateralMint: PublicKey, assetMint: PublicKey, t: OfferTerms): Uint8Array {
  return sha256(
    Buffer.concat([
      Buffer.from("lien-offer-v1"),
      PROGRAM_ID.toBuffer(),
      lender.toBuffer(),
      (taker ?? PublicKey.default).toBuffer(),
      collateralMint.toBuffer(),
      assetMint.toBuffer(),
      u64(t.collateralAmount),
      u64(t.principal),
      u64(t.buyback),
      u64(t.minPrincipal),
      i64(t.duration),
      i64(t.expiry),
      u64(t.epoch),
      u64(t.salt),
    ]),
  );
}

/** The text the lender's wallet signs: a fixed label and the offer hash in hex. */
export function offerMessage(hash: Uint8Array): Uint8Array {
  return new TextEncoder().encode(`Lien offer ${Buffer.from(hash).toString("hex")}`);
}

/** What a fill of `principalOut` takes and owes. Rounded up, as in the program. */
export function quote(t: OfferTerms, principalOut: bigint) {
  const ceil = (a: bigint, b: bigint, d: bigint) => (a * b + d - 1n) / d;
  return { collateralIn: ceil(principalOut, t.collateralAmount, t.principal), buybackDue: ceil(principalOut, t.buyback, t.principal) };
}

const termsArg = (t: OfferTerms) => ({
  collateralAmount: bn(t.collateralAmount),
  principal: bn(t.principal),
  buyback: bn(t.buyback),
  minPrincipal: bn(t.minPrincipal),
  duration: bn(t.duration),
  expiry: bn(t.expiry),
  epoch: bn(t.epoch),
  salt: bn(t.salt),
  private: t.private,
});

// Numbers go in through hex: bn.js decimal handling is unreliable on current Node.
const bn = (v: bigint | number) => new BN(BigInt(v).toString(16), 16);

/** A program handle that only builds and decodes. It never sends anything by itself. */
export function program(connection?: Connection): Program {
  const conn = connection ?? new Connection("http://127.0.0.1:1");
  const provider = new AnchorProvider(conn, { publicKey: PublicKey.default, signTransaction: async (t: never) => t, signAllTransactions: async (t: never) => t } as never, {});
  return new Program({ ...(idl as Idl), address: PROGRAM_ID.toBase58() }, provider);
}

export type Counts = { requestCount: bigint; loanCount: bigint };

export class Lien {
  readonly p: Program;
  constructor(connection?: Connection) {
    this.p = program(connection);
  }

  decode<T>(name: "config" | "request" | "loan" | "offerState" | "epoch" | "listing", data: Buffer | Uint8Array): T {
    return this.p.coder.accounts.decode(name, Buffer.from(data)) as T;
  }

  /** One-time setup. `payer` must be the wallet that controls the program's deployment. */
  initialize(payer: PublicKey, usdcMint: PublicKey, solMint: PublicKey, a: { admin: PublicKey; guardian: PublicKey; feeRecipient: PublicKey; minDuration: number; maxDuration: number; delay: number }) {
    return this.p.methods
      .initialize({ admin: a.admin, guardian: a.guardian, feeRecipient: a.feeRecipient, minDuration: bn(a.minDuration), maxDuration: bn(a.maxDuration), delay: bn(a.delay) })
      .accountsStrict({ payer, config: pda.config(), escrow: pda.escrow(), usdcMint, solMint, usdcPool: pda.pool(usdcMint), solPool: pda.pool(solMint), usdcFees: pda.fees(usdcMint), solFees: pda.fees(solMint), programData: programData(), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .instruction();
  }

  /** `nextId` is the config's request count plus one. */
  openRequest(borrower: PublicKey, nextId: bigint, collateralMint: PublicKey, assetMint: PublicKey, a: { collateralAmount: bigint; principal: bigint; buyback: bigint; duration: number; expiry: number }, borrowerCollateral?: PublicKey) {
    return this.p.methods
      .openRequest(bn(a.collateralAmount), bn(a.principal), bn(a.buyback), bn(a.duration), bn(a.expiry))
      .accountsStrict({ borrower, config: pda.config(), escrow: pda.escrow(), request: pda.request(nextId), collateralMint, assetMint, vault: pda.requestVault(nextId), borrowerCollateral: borrowerCollateral ?? ata(collateralMint, borrower), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .instruction();
  }

  cancelRequest(borrower: PublicKey, id: bigint, vault: PublicKey, collateralMint: PublicKey) {
    return this.p.methods
      .cancelRequest()
      .accountsStrict({ borrower, config: pda.config(), escrow: pda.escrow(), request: pda.request(id), vault, borrowerCollateral: ata(collateralMint, borrower), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction();
  }

  /** `nextLoan` is the config's loan count plus one. */
  fund(lender: PublicKey, requestId: bigint, nextLoan: bigint, r: { borrower: PublicKey; assetMint: PublicKey }, feeTokenAccount: PublicKey | null = null) {
    const noteMint = pda.note(nextLoan);
    return this.p.methods
      .fund()
      .accountsStrict({
        lender,
        config: pda.config(),
        escrow: pda.escrow(),
        request: pda.request(requestId),
        loan: pda.loan(nextLoan),
        lenderAsset: ata(r.assetMint, lender),
        borrowerAsset: ata(r.assetMint, r.borrower),
        feeVault: pda.fees(r.assetMint),
        borrowerFeeToken: feeTokenAccount as never, // an optional account: null means "not given"
        noteMint,
        lenderNote: ata(noteMint, lender),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  /**
   * Accepting an offer takes two instructions in one transaction: the Ed25519 check of the
   * lender's signature, then the accept itself, which points at it by position.
   */
  async accept(borrower: PublicKey, o: SignedOffer, principalOut: bigint, nextLoan: bigint, sigIxIndex: number, feeTokenAccount: PublicKey | null = null): Promise<[TransactionInstruction, TransactionInstruction]> {
    const hash = offerHash(o.lender, o.taker, o.collateralMint, o.assetMint, o.terms);
    const check = Ed25519Program.createInstructionWithPublicKey({ publicKey: o.lender.toBytes(), message: offerMessage(hash), signature: o.signature });
    const noteMint = pda.note(nextLoan);
    const ix = await this.p.methods
      .accept(termsArg(o.terms), bn(principalOut), sigIxIndex, Array.from(hash))
      .accountsStrict({
        borrower,
        lender: o.lender,
        config: pda.config(),
        escrow: pda.escrow(),
        collateralMint: o.collateralMint,
        assetMint: o.assetMint,
        offerState: pda.offer(o.lender, hash),
        epoch: pda.epoch(o.lender),
        loan: pda.loan(nextLoan),
        vault: pda.loanVault(nextLoan),
        borrowerCollateral: ata(o.collateralMint, borrower),
        lenderAsset: ata(o.assetMint, o.lender),
        borrowerAsset: ata(o.assetMint, borrower),
        feeVault: pda.fees(o.assetMint),
        borrowerFeeToken: feeTokenAccount as never, // an optional account: null means "not given"
        noteMint,
        lenderNote: ata(noteMint, o.lender),
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    return [check, ix];
  }

  cancelOffer(lender: PublicKey, hash: Uint8Array) {
    return this.p.methods.cancelOffer(Array.from(hash)).accountsStrict({ lender, offerState: pda.offer(lender, hash), systemProgram: SystemProgram.programId }).instruction();
  }

  cancelAllOffers(lender: PublicKey) {
    return this.p.methods.cancelAllOffers().accountsStrict({ lender, epoch: pda.epoch(lender), systemProgram: SystemProgram.programId }).instruction();
  }

  repay(payer: PublicKey, loanId: bigint, l: { borrower: PublicKey; vault: PublicKey; assetMint: PublicKey; collateralMint: PublicKey }) {
    return this.p.methods
      .repay()
      .accountsStrict({ payer, config: pda.config(), escrow: pda.escrow(), loan: pda.loan(loanId), borrower: l.borrower, vault: l.vault, payerAsset: ata(l.assetMint, payer), pool: pda.pool(l.assetMint), borrowerCollateral: ata(l.collateralMint, l.borrower), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction();
  }

  claimRepaid(holder: PublicKey, loanId: bigint, l: { noteMint: PublicKey; assetMint: PublicKey }, to?: PublicKey) {
    return this.p.methods
      .claimRepaid()
      .accountsStrict({ holder, config: pda.config(), escrow: pda.escrow(), loan: pda.loan(loanId), noteMint: l.noteMint, holderNote: ata(l.noteMint, holder), pool: pda.pool(l.assetMint), to: to ?? ata(l.assetMint, holder), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction();
  }

  claimCollateral(holder: PublicKey, loanId: bigint, l: { borrower: PublicKey; noteMint: PublicKey; vault: PublicKey; collateralMint: PublicKey }, to?: PublicKey) {
    return this.p.methods
      .claimCollateral()
      .accountsStrict({ holder, config: pda.config(), escrow: pda.escrow(), loan: pda.loan(loanId), borrower: l.borrower, noteMint: l.noteMint, holderNote: ata(l.noteMint, holder), vault: l.vault, to: to ?? ata(l.collateralMint, holder), tokenProgram: TOKEN_PROGRAM_ID })
      .instruction();
  }

  async refinance(borrower: PublicKey, oldLoanId: bigint, old: { vault: PublicKey; assetMint: PublicKey; collateralMint: PublicKey }, o: SignedOffer, principalOut: bigint, nextLoan: bigint, sigIxIndex: number, feeTokenAccount: PublicKey | null = null): Promise<[TransactionInstruction, TransactionInstruction]> {
    const hash = offerHash(o.lender, o.taker, old.collateralMint, o.assetMint, o.terms);
    const check = Ed25519Program.createInstructionWithPublicKey({ publicKey: o.lender.toBytes(), message: offerMessage(hash), signature: o.signature });
    const noteMint = pda.note(nextLoan);
    const ix = await this.p.methods
      .refinance(termsArg(o.terms), bn(principalOut), sigIxIndex, Array.from(hash))
      .accountsStrict({
        borrower,
        lender: o.lender,
        config: pda.config(),
        escrow: pda.escrow(),
        oldLoan: pda.loan(oldLoanId),
        newLoan: pda.loan(nextLoan),
        newAssetMint: o.assetMint,
        offerState: pda.offer(o.lender, hash),
        epoch: pda.epoch(o.lender),
        vault: old.vault,
        borrowerCollateral: ata(old.collateralMint, borrower),
        lenderAsset: ata(o.assetMint, o.lender),
        borrowerOldAsset: ata(old.assetMint, borrower),
        borrowerNewAsset: ata(o.assetMint, borrower),
        oldPool: pda.pool(old.assetMint),
        feeVault: pda.fees(o.assetMint),
        borrowerFeeToken: feeTokenAccount as never, // an optional account: null means "not given"
        noteMint,
        lenderNote: ata(noteMint, o.lender),
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    return [check, ix];
  }

  listNote(seller: PublicKey, noteMint: PublicKey, assetMint: PublicKey, price: bigint) {
    return this.p.methods
      .listNote(bn(price))
      .accountsStrict({ seller, config: pda.config(), escrow: pda.escrow(), noteMint, assetMint, sellerNote: ata(noteMint, seller), listing: pda.listing(noteMint), tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .instruction();
  }

  unlistNote(seller: PublicKey, noteMint: PublicKey) {
    return this.p.methods.unlistNote().accountsStrict({ seller, listing: pda.listing(noteMint), sellerNote: ata(noteMint, seller), tokenProgram: TOKEN_PROGRAM_ID }).instruction();
  }

  buyNote(buyer: PublicKey, noteMint: PublicKey, li: { seller: PublicKey; assetMint: PublicKey; price: bigint }) {
    return this.p.methods
      .buyNote(bn(li.price))
      .accountsStrict({
        buyer,
        config: pda.config(),
        escrow: pda.escrow(),
        seller: li.seller,
        listing: pda.listing(noteMint),
        noteMint,
        sellerNote: ata(noteMint, li.seller),
        buyerNote: ata(noteMint, buyer),
        buyerAsset: ata(li.assetMint, buyer),
        sellerAsset: ata(li.assetMint, li.seller),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
  }

  sweepFees(assetMint: PublicKey, feeRecipient: PublicKey) {
    return this.p.methods.sweepFees().accountsStrict({ config: pda.config(), escrow: pda.escrow(), feeVault: pda.fees(assetMint), recipientAccount: ata(assetMint, feeRecipient), tokenProgram: TOKEN_PROGRAM_ID }).instruction();
  }

  setPaused(signer: PublicKey, paused: boolean) {
    return this.p.methods.setPaused(paused).accountsStrict({ signer, config: pda.config() }).instruction();
  }

  announceChange(admin: PublicKey, kind: number, key: PublicKey, amount: bigint = 0n) {
    return this.p.methods.announceChange(kind, key, bn(amount)).accountsStrict({ admin, config: pda.config() }).instruction();
  }

  cancelChange(admin: PublicKey) {
    return this.p.methods.cancelChange().accountsStrict({ admin, config: pda.config() }).instruction();
  }

  executeChange(admin: PublicKey) {
    return this.p.methods.executeChange().accountsStrict({ admin, config: pda.config() }).instruction();
  }
}
