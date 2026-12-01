import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createApproveInstruction } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { CHANGE, offerHash, programData, quote } from "../client/lien";
import { DAY, Env, ata, pda } from "./harness";

const U = 1_000_000n; // one USDC, and one unit of the 6 decimal test coin
const S = 1_000_000_000n; // one SOL

async function party(env: Env) {
  const borrower = env.wallet();
  const lender = env.wallet();
  const lender2 = env.wallet();
  const stranger = env.wallet();
  for (const w of [borrower, lender, lender2, stranger]) {
    await env.give(env.usdc, w.publicKey, 1_000_000n * U);
    await env.give(env.sol, w.publicKey, 1_000n * S);
    await env.give(env.coin, w.publicKey, 1_000_000_000n * U);
  }
  for (const l of [lender, lender2]) {
    await env.allow(l, env.usdc, 1_000_000n * U);
    await env.allow(l, env.sol, 1_000n * S);
  }
  return { borrower, lender, lender2, stranger };
}

describe("requests", () => {
  it("a request locks the collateral and a cancel returns it", async () => {
    const env = await Env.create();
    const { borrower, stranger } = await party(env);
    const before = env.bal(env.coin, borrower.publicKey);
    const id = await env.openRequest(borrower, { collateralAmount: 500n * U, principal: 100n * U, buyback: 104n * U });
    const r = env.request(id);
    assert.equal(env.bal(env.coin, borrower.publicKey), before - 500n * U);
    assert.equal(env.tokenAmount(r.vault), 500n * U);
    assert.equal(r.open, true);
    env.assertSolvent(assert);

    assert.equal(await env.err([env.lien.cancelRequest(stranger.publicKey, id, r.vault, env.coin)], [stranger]), "NotBorrower");
    await env.ok([env.lien.cancelRequest(borrower.publicKey, id, r.vault, env.coin)], [borrower]);
    assert.equal(env.bal(env.coin, borrower.publicKey), before);
    assert.equal(env.exists(r.vault), false, "the emptied vault is closed");
    assert.equal(env.request(id).open, false);
  });

  it("bad terms are refused", async () => {
    const env = await Env.create();
    const { borrower } = await party(env);
    const next = () => env.config().requestCount + 1n;
    const open = (c: PublicKey, a: PublicKey, t: { collateralAmount: bigint; principal: bigint; buyback: bigint; duration: number; expiry: number }) => env.err([env.lien.openRequest(borrower.publicKey, next(), c, a, t)], [borrower]);
    const ok = { collateralAmount: 1n, principal: 1n, buyback: 1n, duration: DAY, expiry: 0 };
    assert.equal(await open(env.usdc, env.coin, ok), "BadAsset", "loans are paid in USDC or SOL");
    assert.equal(await open(env.usdc, env.usdc, ok), "BadAsset", "collateral must differ from the asset");
    assert.equal(await open(env.coin, env.usdc, { ...ok, collateralAmount: 0n }), "BadTerms");
    assert.equal(await open(env.coin, env.usdc, { ...ok, principal: 0n, buyback: 0n }), "BadTerms");
    assert.equal(await open(env.coin, env.usdc, { ...ok, principal: 10n, buyback: 9n }), "BadTerms");
    assert.equal(await open(env.coin, env.usdc, { ...ok, duration: DAY - 1 }), "BadDuration");
    assert.equal(await open(env.coin, env.usdc, { ...ok, duration: 90 * DAY + 1 }), "BadDuration");
    assert.equal(await open(env.coin, env.usdc, { ...ok, expiry: env.now }), "Expired");
    await env.openRequest(borrower, { collateralAmount: 1n, principal: 1n, buyback: 1n, duration: DAY });
    await env.openRequest(borrower, { collateralAmount: 1n, principal: 1n, buyback: 1n, duration: 90 * DAY });
  });

  it("funding starts the loan, pays the borrower less 0.5% and gives the lender a note", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const b0 = env.bal(env.usdc, borrower.publicKey);
    const l0 = env.bal(env.usdc, lender.publicKey);
    const rid = await env.openRequest(borrower, { collateralAmount: 1_000_000n * U, principal: 1_000n * U, buyback: 1_050n * U });
    const id = await env.fund(lender, rid);
    const l = env.loan(id);
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 + 995n * U);
    assert.equal(env.bal(env.usdc, lender.publicKey), l0 - 1_000n * U);
    assert.equal(env.tokenAmount(pda.fees(env.usdc)), 5n * U);
    assert.equal(l.status, 1);
    assert.equal(l.deadline, BigInt(env.now + 7 * DAY));
    assert.equal(env.bal(l.noteMint, lender.publicKey), 1n);
    const note = env.mintInfo(l.noteMint);
    assert.deepEqual([note.supply, note.hasAuthority, note.decimals], [1n, false, 0], "one note, and no more can ever be minted");

    const r = env.request(rid);
    assert.equal(await env.err([env.lien.fund(lender2.publicKey, rid, env.config().loanCount + 1n, r)], [lender2]), "NotOpen");
    env.assertSolvent(assert);
  });

  it("a request past its own expiry cannot be funded but can still be cancelled", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const rid = await env.openRequest(borrower, { collateralAmount: 10n * U, principal: 10n * U, buyback: 11n * U, expiry: env.now + 100 });
    env.advance(101);
    const r = env.request(rid);
    assert.equal(await env.err([env.lien.fund(lender.publicKey, rid, 1n, r)], [lender]), "Expired");
    await env.ok([env.lien.cancelRequest(borrower.publicKey, rid, r.vault, env.coin)], [borrower]);
  });
});

describe("repay and collect", () => {
  it("repaying returns the collateral and the lender collects the buyback", async () => {
    const env = await Env.create();
    const { borrower, lender, stranger } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const coin0 = env.bal(env.coin, borrower.publicKey);
    const l = env.loan(id);

    assert.equal(await env.err([env.lien.claimRepaid(lender.publicKey, id, l)], [lender]), "NothingToClaim");
    await env.ensureAta(env.coin, lender.publicKey);
    assert.equal(await env.err([env.lien.claimCollateral(lender.publicKey, id, l)], [lender]), "NothingToClaim");

    await env.repay(stranger, id); // anyone may pay, the collateral still goes to the borrower
    assert.equal(env.bal(env.coin, borrower.publicKey), coin0 + 1_000_000n * U);
    assert.equal(env.loan(id).status, 2);
    assert.equal(env.config().owedUsdc, 1_050n * U);
    assert.equal(env.exists(l.vault), false);
    assert.match(await env.err([env.lien.repay(borrower.publicKey, id, l)], [borrower]), /NotActive|AccountNotInitialized/, "a second repayment is refused");
    env.assertSolvent(assert);

    const l0 = env.bal(env.usdc, lender.publicKey);
    await env.claim(lender, id);
    assert.equal(env.bal(env.usdc, lender.publicKey), l0 + 1_050n * U);
    assert.equal(env.loan(id).status, 3);
    assert.equal(env.mintInfo(l.noteMint).supply, 0n, "the note is burned");
    assert.equal(await env.err([env.lien.claimRepaid(lender.publicKey, id, l)], [lender]), "NothingToClaim");
    env.assertSolvent(assert);
  });

  it("the deadline is inclusive, and one second later only the lender can act", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const a = await env.standardLoan(borrower, lender);
    const b = await env.standardLoan(borrower, lender);
    env.setTime(Number(env.loan(a).deadline));
    await env.repay(borrower, a);
    env.advance(1);
    assert.equal(await env.err([env.lien.repay(borrower.publicKey, b, env.loan(b))], [borrower]), "PastDeadline");
    const c0 = env.bal(env.coin, lender.publicKey);
    await env.claim(lender, b);
    assert.equal(env.bal(env.coin, lender.publicKey), c0 + 1_000_000n * U);
    assert.equal(env.loan(b).status, 4);
    env.assertSolvent(assert);
  });

  it("only the holder of the note collects, and the claim follows the note", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2, stranger } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const l = env.loan(id);
    await env.transferToken(lender, l.noteMint, lender2.publicKey, 1n);
    await env.repay(borrower, id);
    assert.equal(await env.err([env.lien.claimRepaid(lender.publicKey, id, l)], [lender]), "NotHolder", "the old holder's account is empty");
    await env.ensureAta(l.noteMint, stranger.publicKey);
    assert.equal(await env.err([env.lien.claimRepaid(stranger.publicKey, id, l)], [stranger]), "NotHolder");
    const before = env.bal(env.usdc, lender2.publicKey);
    await env.claim(lender2, id);
    assert.equal(env.bal(env.usdc, lender2.publicKey), before + 1_050n * U);
  });

  it("a loan in SOL runs the same way", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const rid = await env.openRequest(borrower, { asset: env.sol, collateralAmount: 1_000n * U, principal: 2n * S, buyback: 2_100_000_000n, duration: DAY });
    const b0 = env.bal(env.sol, borrower.publicKey);
    const id = await env.fund(lender, rid);
    assert.equal(env.bal(env.sol, borrower.publicKey), b0 + 1_990_000_000n);
    assert.equal(env.tokenAmount(pda.fees(env.sol)), 10_000_000n);
    await env.repay(borrower, id);
    const l0 = env.bal(env.sol, lender.publicKey);
    await env.claim(lender, id);
    assert.equal(env.bal(env.sol, lender.publicKey), l0 + 2_100_000_000n);
    env.assertSolvent(assert);
  });
});

describe("signed offers", () => {
  it("an offer is filled in full, with the lender's money moving on their signature", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: 2_000_000n * U, principal: 1_000n * U, buyback: 1_030n * U });
    const b0 = env.bal(env.usdc, borrower.publicKey);
    const c0 = env.bal(env.coin, borrower.publicKey);
    const id = await env.accept(borrower, o, 1_000n * U);
    const l = env.loan(id);
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 + 995n * U);
    assert.equal(env.bal(env.coin, borrower.publicKey), c0 - 2_000_000n * U);
    assert.equal(env.bal(l.noteMint, lender.publicKey), 1n);
    assert.deepEqual([l.collateralAmount, l.principal, l.buyback], [2_000_000n * U, 1_000n * U, 1_030n * U]);
    assert.equal(await env.acceptErr(borrower, o, 1n), "FillTooLarge", "a filled offer cannot be used again");
    env.assertSolvent(assert);
  });

  it("partial fills keep the ratio, respect the minimum and never exceed the offer", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: 3_000_000n * U, principal: 900n * U, buyback: 930n * U, minPrincipal: 100n * U });
    const a = env.loan(await env.accept(borrower, o, 300n * U));
    assert.deepEqual([a.collateralAmount, a.buyback], [1_000_000n * U, 310n * U]);
    assert.equal(await env.acceptErr(borrower, o, 99n * U), "FillTooSmall");
    assert.equal(await env.acceptErr(borrower, o, 601n * U), "FillTooLarge");
    assert.equal(await env.acceptErr(borrower, o, 0n), "FillTooLarge");
    await env.accept(borrower, o, 550n * U);
    await env.accept(borrower, o, 50n * U); // what is left may be taken even below the minimum
    assert.equal(await env.acceptErr(borrower, o, 1n), "FillTooLarge");
    env.assertSolvent(assert);
  });

  it("rounding goes up, in the lender's favour", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: 7n, principal: 3n, buyback: 10n });
    assert.deepEqual(quote(o.terms, 1n), { collateralIn: 3n, buybackDue: 4n });
    const l = env.loan(await env.accept(borrower, o, 1n));
    assert.deepEqual([l.collateralAmount, l.buyback], [3n, 4n]);
  });

  it("a changed term, a wrong signer or a missing signature is refused", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U });
    await env.ensureAta(env.usdc, borrower.publicKey);
    // The lender's genuine signature check rides along, but the accept names other terms.
    const tampered = async (changed: typeof o) => {
      const next = env.config().loanCount + 1n;
      const [genuine] = await env.lien.accept(borrower.publicKey, o, U, next, 0);
      const [, ix] = await env.lien.accept(borrower.publicKey, changed, U, next, 0);
      return env.err([genuine, ix], [borrower]);
    };
    assert.equal(await tampered({ ...o, terms: { ...o.terms, buyback: 2n * U } }), "BadSignature");
    assert.equal(await tampered({ ...o, terms: { ...o.terms, collateralAmount: U / 2n } }), "BadSignature");
    assert.equal(await tampered({ ...o, terms: { ...o.terms, duration: 8 * DAY } }), "BadSignature");
    assert.equal(await tampered({ ...o, terms: { ...o.terms, minPrincipal: 1n } }), "BadSignature");
    assert.equal(await tampered({ ...o, terms: { ...o.terms, expiry: o.terms.expiry + 1 } }), "BadSignature");
    assert.equal(await tampered({ ...o, terms: { ...o.terms, private: true }, taker: borrower.publicKey }), "BadSignature");
    await env.give(env.coin, lender.publicKey, 0n);
    assert.equal(await tampered({ ...o, collateralMint: env.sol, assetMint: env.usdc }), "BadSignature", "another collateral token");
    // and a signature that does not fit the text it is shown with never gets past the check itself
    assert.match(await env.acceptErr(borrower, { ...o, terms: { ...o.terms, buyback: 2n * U } }, U), /Other/);
    // signed by someone else, presented as the lender's
    const forged = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U, salt: o.terms.salt });
    const fake = { ...o, signature: forged.signature };
    const id = env.config().loanCount + 1n;
    const [check, ix] = await env.lien.accept(borrower.publicKey, fake, U, id, 0);
    assert.match(await env.err([check, ix], [borrower]), /Other/, "the signature check itself fails");
    // no signature check in the transaction at all
    const [, alone] = await env.lien.accept(borrower.publicKey, o, U, id, 0);
    assert.equal(await env.err([alone], [borrower]), "BadSignature");
    // a check for another message
    const other = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: 5n * U, principal: U, buyback: U });
    const [otherCheck] = await env.lien.accept(borrower.publicKey, other, U, id, 0);
    assert.equal(await env.err([otherCheck, alone], [borrower]), "BadSignature");
    await env.accept(borrower, o, U);
  });

  it("an offer ends at its expiry", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U, expiry: env.now + 500 });
    env.setTime(o.terms.expiry);
    await env.accept(borrower, o, U / 2n);
    env.advance(1);
    assert.equal(await env.acceptErr(borrower, o, U / 2n), "Expired");
  });

  it("a private offer is only for its taker", async () => {
    const env = await Env.create();
    const { borrower, lender, stranger } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U }, borrower.publicKey);
    assert.equal(await env.acceptErr(stranger, o, U), "BadSignature", "for anyone else the signed text does not match");
    await env.accept(borrower, o, U);
  });

  it("the lender can withdraw one offer, or all of them", async () => {
    const env = await Env.create();
    const { borrower, lender, stranger } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U });
    const hash = offerHash(o.lender, null, o.collateralMint, o.assetMint, o.terms);
    await env.ok([env.lien.cancelOffer(stranger.publicKey, hash)], [stranger]); // someone else's cancel changes nothing
    await env.accept(borrower, o, U / 2n);
    await env.ok([env.lien.cancelOffer(lender.publicKey, hash)], [lender]);
    assert.equal(await env.acceptErr(borrower, o, U / 2n), "OfferCancelled");

    const o2 = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U });
    await env.ok([env.lien.cancelAllOffers(lender.publicKey)], [lender]);
    assert.equal(await env.acceptErr(borrower, o2, U), "WrongEpoch");
    const o3 = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U, epoch: 1n });
    await env.accept(borrower, o3, U);
  });

  it("an offer cannot be filled once the lender has taken the allowance away", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U });
    await env.ok([createApproveInstruction(ata(env.usdc, lender.publicKey), pda.escrow(), lender.publicKey, 0n)], [lender]);
    assert.match(await env.acceptErr(borrower, o, U), /OwnerMismatch|Other|InsufficientFunds/);
    await env.allow(lender, env.usdc, 10n * U);
    await env.accept(borrower, o, U);
  });

  it("the desk can never take more from a lender than an offer of theirs was filled for", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const before = env.bal(env.usdc, lender.publicKey);
    const o = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: 10n * U, principal: 10n * U, buyback: 10n * U });
    await env.accept(borrower, o, 4n * U);
    await env.accept(borrower, o, 6n * U);
    assert.equal(env.bal(env.usdc, lender.publicKey), before - 10n * U);
    assert.equal(await env.acceptErr(borrower, o, 1n), "FillTooLarge");
  });
});

describe("refinance", () => {
  it("same asset, more money: the borrower receives the surplus and the old lender is paid in full", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const id = await env.standardLoan(borrower, lender); // owes 1,050
    const old = env.loan(id);
    const o = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: 1_000_000n * U, principal: 1_200n * U, buyback: 1_260n * U });
    const b0 = env.bal(env.usdc, borrower.publicKey);
    const c0 = env.bal(env.coin, borrower.publicKey);
    const next = env.config().loanCount + 1n;
    await env.ok(await env.lien.refinance(borrower.publicKey, id, old, o, 1_200n * U, next, 0), [borrower]);
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 + 144n * U, "1,200 less 6 fee less 1,050");
    assert.equal(env.bal(env.coin, borrower.publicKey), c0, "the collateral stays in escrow");
    assert.equal(env.loan(id).status, 2);
    const nl = env.loan(next);
    assert.equal(nl.status, 1);
    assert.equal(nl.vault.toBase58(), old.vault.toBase58(), "the same vault carries over");
    assert.equal(env.bal(nl.noteMint, lender2.publicKey), 1n);
    const l0 = env.bal(env.usdc, lender.publicKey);
    await env.claim(lender, id);
    assert.equal(env.bal(env.usdc, lender.publicKey), l0 + 1_050n * U);
    env.assertSolvent(assert);
  });

  it("same asset, less money: the borrower pays the shortfall", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const o = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: 1_000_000n * U, principal: 800n * U, buyback: 830n * U });
    const b0 = env.bal(env.usdc, borrower.publicKey);
    await env.ok(await env.lien.refinance(borrower.publicKey, id, env.loan(id), o, 800n * U, env.config().loanCount + 1n, 0), [borrower]);
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 - 254n * U, "800 less 4 fee is 796, 254 short of 1,050");
    assert.equal(env.config().owedUsdc, 1_050n * U);
    env.assertSolvent(assert);
  });

  it("collateral is topped up or handed back to match the new offer", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const c0 = env.bal(env.coin, borrower.publicKey);
    const more = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: 1_500_000n * U, principal: 1_100n * U, buyback: 1_150n * U });
    const id2 = env.config().loanCount + 1n;
    await env.ok(await env.lien.refinance(borrower.publicKey, id, env.loan(id), more, 1_100n * U, id2, 0), [borrower]);
    assert.equal(env.bal(env.coin, borrower.publicKey), c0 - 500_000n * U);
    const less = env.signOffer(lender, env.coin, env.usdc, { collateralAmount: 600_000n * U, principal: 1_200n * U, buyback: 1_230n * U });
    const id3 = env.config().loanCount + 1n;
    await env.ok(await env.lien.refinance(borrower.publicKey, id2, env.loan(id2), less, 1_200n * U, id3, 0), [borrower]);
    assert.equal(env.bal(env.coin, borrower.publicKey), c0 - 500_000n * U + 900_000n * U);
    assert.equal(env.tokenAmount(env.loan(id3).vault), 600_000n * U);
    env.assertSolvent(assert);
  });

  it("into another asset: the old loan is paid in its own asset", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const o = env.signOffer(lender2, env.coin, env.sol, { collateralAmount: 1_000_000n * U, principal: 20n * S, buyback: 21n * S });
    const u0 = env.bal(env.usdc, borrower.publicKey);
    const s0 = env.bal(env.sol, borrower.publicKey);
    const next = env.config().loanCount + 1n;
    await env.ok(await env.lien.refinance(borrower.publicKey, id, env.loan(id), o, 20n * S, next, 0), [borrower]);
    assert.equal(env.bal(env.usdc, borrower.publicKey), u0 - 1_050n * U);
    assert.equal(env.bal(env.sol, borrower.publicKey), s0 + 19_900_000_000n);
    assert.equal(env.loan(next).assetMint.toBase58(), env.sol.toBase58());
    env.assertSolvent(assert);
  });

  it("only the borrower, only before the deadline, only an active loan", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2, stranger } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const o = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: 1_000_000n * U, principal: 3_000n * U, buyback: 3_100n * U });
    const next = () => env.config().loanCount + 1n;
    assert.equal(await env.err(await env.lien.refinance(stranger.publicKey, id, env.loan(id), o, 1_200n * U, next(), 0), [stranger]), "NotBorrower");
    await env.ok(await env.lien.refinance(borrower.publicKey, id, env.loan(id), o, 1_200n * U, next(), 0), [borrower]);
    assert.equal(await env.err(await env.lien.refinance(borrower.publicKey, id, env.loan(id), o, 1_200n * U, next(), 0), [borrower]), "NotActive");
    const late = await env.standardLoan(borrower, lender);
    env.setTime(Number(env.loan(late).deadline) + 1);
    const o2 = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: 1_000_000n * U, principal: 3_000n * U, buyback: 3_100n * U, expiry: env.now + DAY });
    assert.equal(await env.err(await env.lien.refinance(borrower.publicKey, late, env.loan(late), o2, 1_200n * U, next(), 0), [borrower]), "PastDeadline");
  });
});

describe("selling a note", () => {
  it("a listed note is bought at its price, the seller is paid directly and the buyer collects", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    const l = env.loan(id);
    await env.ok([env.lien.listNote(lender.publicKey, l.noteMint, env.usdc, 1_020n * U)], [lender]);
    assert.equal(env.bal(l.noteMint, lender.publicKey), 1n, "the note stays in the seller's wallet until it sells");
    const li = { seller: lender.publicKey, assetMint: env.usdc, price: 1_020n * U };
    assert.equal(await env.err([env.lien.buyNote(lender2.publicKey, l.noteMint, { ...li, price: 1_000n * U })], [lender2]), "ListingChanged");
    const s0 = env.bal(env.usdc, lender.publicKey);
    await env.ok([env.lien.buyNote(lender2.publicKey, l.noteMint, li)], [lender2]);
    assert.equal(env.bal(l.noteMint, lender2.publicKey), 1n);
    assert.equal(env.bal(env.usdc, lender.publicKey), s0 + 1_020n * U);
    assert.equal(env.exists(pda.listing(l.noteMint)), false);
    await env.repay(borrower, id);
    await env.claim(lender2, id);
  });

  it("an unlisted or moved note cannot be bought", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2, stranger } = await party(env);
    const a = env.loan(await env.standardLoan(borrower, lender));
    const b = env.loan(await env.standardLoan(borrower, lender));
    assert.match(await env.err([env.lien.listNote(stranger.publicKey, a.noteMint, env.usdc, U)], [stranger]), /AccountNotInitialized|NotHolder|Other/);
    assert.equal(await env.err([env.lien.listNote(lender.publicKey, a.noteMint, env.coin, U)], [lender]), "BadAsset");
    await env.ok([env.lien.listNote(lender.publicKey, a.noteMint, env.usdc, 10n * U)], [lender]);
    await env.ok([env.lien.unlistNote(lender.publicKey, a.noteMint)], [lender]);
    assert.match(await env.err([env.lien.buyNote(lender2.publicKey, a.noteMint, { seller: lender.publicKey, assetMint: env.usdc, price: 10n * U })], [lender2]), /AccountNotInitialized|Other/);
    await env.ok([env.lien.listNote(lender.publicKey, b.noteMint, env.usdc, 10n * U)], [lender]);
    await env.transferToken(lender, b.noteMint, stranger.publicKey, 1n);
    assert.equal(await env.err([env.lien.buyNote(lender2.publicKey, b.noteMint, { seller: lender.publicKey, assetMint: env.usdc, price: 10n * U })], [lender2]), "NotListed");
  });
});

describe("fees and admin", () => {
  it("only the wallet that deployed the program can set it up", async () => {
    const deployer = Keypair.generate();
    const env = await Env.create({ deployedBy: deployer.publicKey, skipInit: true });
    env.svm.airdrop(deployer.publicKey, 10_000_000_000n);
    const args = { admin: env.payer.publicKey, guardian: env.payer.publicKey, feeRecipient: env.payer.publicKey, minDuration: DAY, maxDuration: 90 * DAY, delay: DAY };
    assert.equal(await env.err([env.lien.initialize(env.payer.publicKey, env.usdc, env.sol, args)], []), "NotDeployer", "a stranger cannot run the setup first");
    const fake = await env.lien.initialize(deployer.publicKey, env.usdc, env.sol, args);
    const at = fake.keys.findIndex((k) => k.pubkey.equals(programData()));
    fake.keys[at].pubkey = env.usdc;
    assert.equal(await env.err([fake], [deployer]), "NotDeployer", "another account cannot stand in for the deployment record");
    await env.ok([env.lien.initialize(deployer.publicKey, env.usdc, env.sol, { ...args, admin: env.admin.publicKey })], [deployer]);
    // the setup cannot be run twice: err() itself fails the test if this goes through
    await env.err([env.lien.initialize(deployer.publicKey, env.usdc, env.sol, args)], [deployer]);
  });

  it("fees go only to the fee wallet, and sweeping never touches what is owed to users", async () => {
    const env = await Env.create();
    const { borrower, lender, stranger } = await party(env);
    const id = await env.standardLoan(borrower, lender);
    await env.repay(borrower, id);
    await env.ensureAta(env.usdc, env.feeWallet.publicKey);
    await env.ensureAta(env.usdc, stranger.publicKey);
    const wrong = await env.lien.sweepFees(env.usdc, env.feeWallet.publicKey);
    wrong.keys[3].pubkey = ata(env.usdc, stranger.publicKey);
    assert.equal(await env.err([wrong], []), "NotAdmin", "fees cannot be sent anywhere else");
    await env.ok([env.lien.sweepFees(env.usdc, env.feeWallet.publicKey)], []);
    assert.equal(env.bal(env.usdc, env.feeWallet.publicKey), 5n * U);
    assert.equal(env.tokenAmount(pda.pool(env.usdc)), 1_050n * U);
    env.assertSolvent(assert);
  });

  it("holders of the fee token borrow without a fee once the admin has set it", async () => {
    const env = await Env.create();
    const { borrower, lender } = await party(env);
    const lienToken = await env.createMint(6);
    await env.ok([env.lien.announceChange(env.admin.publicKey, CHANGE.feeToken, lienToken, 10_000n * U)], [env.admin]);
    env.advance(DAY);
    await env.ok([env.lien.executeChange(env.admin.publicKey)], [env.admin]);
    await env.give(lienToken, borrower.publicKey, 9_999n * U);
    const holding = ata(lienToken, borrower.publicKey);
    let rid = await env.openRequest(borrower, { collateralAmount: U, principal: 1_000n * U, buyback: 1_000n * U });
    let b0 = env.bal(env.usdc, borrower.publicKey);
    await env.fund(lender, rid, holding);
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 + 995n * U, "one short of the holding still pays");
    await env.give(lienToken, borrower.publicKey, U);
    rid = await env.openRequest(borrower, { collateralAmount: U, principal: 1_000n * U, buyback: 1_000n * U });
    b0 = env.bal(env.usdc, borrower.publicKey);
    await env.fund(lender, rid, holding);
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 + 1_000n * U, "a holder pays no fee");
    // someone else's holding does not count
    await env.give(lienToken, lender.publicKey, 50_000n * U);
    rid = await env.openRequest(borrower, { collateralAmount: U, principal: 1_000n * U, buyback: 1_000n * U });
    await env.transferToken(borrower, lienToken, lender.publicKey, 10_000n * U);
    b0 = env.bal(env.usdc, borrower.publicKey);
    await env.fund(lender, rid, ata(lienToken, lender.publicKey));
    assert.equal(env.bal(env.usdc, borrower.publicKey), b0 + 995n * U);
  });

  it("admin changes wait out the delay, and only the admin can make them", async () => {
    const env = await Env.create();
    const stranger = env.wallet();
    const next = Keypair.generate().publicKey;
    assert.equal(await env.err([env.lien.announceChange(stranger.publicKey, CHANGE.feeRecipient, next)], [stranger]), "NotAdmin");
    assert.equal(await env.err([env.lien.announceChange(env.guardian.publicKey, CHANGE.guardian, next)], [env.guardian]), "NotAdmin");
    assert.equal(await env.err([env.lien.announceChange(env.admin.publicKey, 9, next)], [env.admin]), "BadChange");
    assert.equal(await env.err([env.lien.announceChange(env.admin.publicKey, CHANGE.feeRecipient, PublicKey.default)], [env.admin]), "BadChange");
    assert.equal(await env.err([env.lien.executeChange(env.admin.publicKey)], [env.admin]), "BadChange", "nothing announced");
    await env.ok([env.lien.announceChange(env.admin.publicKey, CHANGE.feeRecipient, next)], [env.admin]);
    env.advance(DAY - 1);
    assert.equal(await env.err([env.lien.executeChange(env.admin.publicKey)], [env.admin]), "TooEarly");
    env.advance(1);
    await env.ok([env.lien.executeChange(env.admin.publicKey)], [env.admin]);
    assert.equal(env.config().feeRecipient.toBase58(), next.toBase58());
    // an announced change can be withdrawn
    await env.ok([env.lien.announceChange(env.admin.publicKey, CHANGE.guardian, next)], [env.admin]);
    await env.ok([env.lien.cancelChange(env.admin.publicKey)], [env.admin]);
    env.advance(2 * DAY);
    assert.equal(await env.err([env.lien.executeChange(env.admin.publicKey)], [env.admin]), "BadChange");
    // the admin itself can be handed on, also only after the wait
    await env.ok([env.lien.announceChange(env.admin.publicKey, CHANGE.admin, next)], [env.admin]);
    env.advance(DAY);
    await env.ok([env.lien.executeChange(env.admin.publicKey)], [env.admin]);
    assert.equal(await env.err([env.lien.announceChange(env.admin.publicKey, CHANGE.guardian, next)], [env.admin]), "NotAdmin");
  });

  it("a pause stops new loans and nothing else", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2, stranger } = await party(env);
    const active = await env.standardLoan(borrower, lender);
    const toRefi = await env.standardLoan(borrower, lender);
    const toSeize = await env.standardLoan(borrower, lender);
    const openReq = await env.openRequest(borrower, { collateralAmount: U, principal: U, buyback: U });
    const o = env.signOffer(lender2, env.coin, env.usdc, { collateralAmount: 1_000_000n * U, principal: 5_000n * U, buyback: 5_200n * U });

    assert.equal(await env.err([env.lien.setPaused(stranger.publicKey, true)], [stranger]), "NotGuardian");
    await env.ok([env.lien.setPaused(env.guardian.publicKey, true)], [env.guardian]);

    assert.equal(await env.err([env.lien.openRequest(borrower.publicKey, env.config().requestCount + 1n, env.coin, env.usdc, { collateralAmount: U, principal: U, buyback: U, duration: DAY, expiry: 0 })], [borrower]), "Paused");
    assert.equal(await env.acceptErr(borrower, o, 1_000n * U), "Paused");
    assert.equal(await env.err([env.lien.fund(lender.publicKey, openReq, env.config().loanCount + 1n, env.request(openReq))], [lender]), "Paused");

    const r = env.request(openReq);
    await env.ok([env.lien.cancelRequest(borrower.publicKey, openReq, r.vault, env.coin)], [borrower]);
    await env.repay(borrower, active);
    await env.claim(lender, active);
    await env.ok(await env.lien.refinance(borrower.publicKey, toRefi, env.loan(toRefi), o, 1_200n * U, env.config().loanCount + 1n, 0), [borrower]);
    await env.claim(lender, toRefi);
    env.setTime(Number(env.loan(toSeize).deadline) + 1);
    await env.claim(lender, toSeize);
    await env.ok([env.lien.cancelAllOffers(lender.publicKey)], [lender]);
    await env.ensureAta(env.usdc, env.feeWallet.publicKey);
    await env.ok([env.lien.sweepFees(env.usdc, env.feeWallet.publicKey)], []);

    await env.ok([env.lien.setPaused(env.admin.publicKey, false)], [env.admin]);
    assert.equal(env.config().paused, false);
    env.assertSolvent(assert);
  });
});

describe("random sequences", () => {
  it("after every step the pools hold exactly what is owed and every vault holds exactly its collateral", async () => {
    const env = await Env.create();
    const { borrower, lender, lender2 } = await party(env);
    // A fixed-seed generator, so every run takes the same path.
    let seed = 0x5eedn;
    const rnd = (n: number) => {
      seed = (seed * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
      return Number((seed >> 33n) % BigInt(n));
    };
    const lenders = [lender, lender2];
    const openRequests: bigint[] = [];
    const live: bigint[] = [];
    const holder = new Map<bigint, Keypair>();
    let steps = 0;
    for (let i = 0; i < 160; i++) {
      const op = rnd(8);
      const asset = rnd(2) ? env.usdc : env.sol;
      const unit = asset.equals(env.usdc) ? U : S / 100n;
      const principal = BigInt(1 + rnd(900)) * unit;
      const buyback = principal + BigInt(rnd(60)) * unit;
      const coll = BigInt(1 + rnd(5000)) * U;
      if (op === 0) {
        openRequests.push(await env.openRequest(borrower, { asset, collateralAmount: coll, principal, buyback, duration: (1 + rnd(20)) * DAY }));
      } else if (op === 1 && openRequests.length) {
        const id = openRequests.splice(rnd(openRequests.length), 1)[0];
        const r = env.request(id);
        if (rnd(3) === 0) await env.ok([env.lien.cancelRequest(borrower.publicKey, id, r.vault, r.collateralMint)], [borrower]);
        else {
          const who = lenders[rnd(2)];
          const loan = await env.fund(who, id);
          live.push(loan);
          holder.set(loan, who);
        }
      } else if (op === 2) {
        const who = lenders[rnd(2)];
        const o = env.signOffer(who, env.coin, asset, { collateralAmount: coll, principal, buyback, duration: (1 + rnd(20)) * DAY, expiry: env.now + DAY, epoch: 0n });
        const part = BigInt(1 + rnd(100)) * (principal / 100n || 1n);
        const loan = await env.accept(borrower, o, part > principal ? principal : part);
        live.push(loan);
        holder.set(loan, who);
      } else if (op === 3 && live.length) {
        const id = live[rnd(live.length)];
        const l = env.loan(id);
        if (l.status === 1 && BigInt(env.now) <= l.deadline) await env.repay(borrower, id);
      } else if (op === 4 && live.length) {
        const idx = rnd(live.length);
        const id = live[idx];
        const l = env.loan(id);
        if (l.status === 2 || (l.status === 1 && BigInt(env.now) > l.deadline)) {
          await env.claim(holder.get(id)!, id);
          live.splice(idx, 1);
        }
      } else if (op === 5 && live.length) {
        const id = live[rnd(live.length)];
        const l = env.loan(id);
        if (l.status === 1 && BigInt(env.now) <= l.deadline) {
          const who = lenders[rnd(2)];
          const o = env.signOffer(who, env.coin, asset, { collateralAmount: coll, principal, buyback, duration: (1 + rnd(20)) * DAY, expiry: env.now + DAY, epoch: 0n });
          const next = env.config().loanCount + 1n;
          await env.ok(await env.lien.refinance(borrower.publicKey, id, l, o, principal, next, 0), [borrower]);
          live.push(next);
          holder.set(next, who);
        }
      } else if (op === 6 && live.length) {
        const id = live[rnd(live.length)];
        const from = holder.get(id)!;
        const to = lenders[rnd(2)];
        if (!from.publicKey.equals(to.publicKey)) {
          await env.transferToken(from, env.loan(id).noteMint, to.publicKey, 1n);
          holder.set(id, to);
        }
      } else if (op === 7) {
        env.advance(rnd(4 * DAY));
      }
      env.assertSolvent(assert);
      steps++;
    }
    assert.equal(steps, 160);
    const c = env.config();
    assert.ok(c.loanCount > 20n, `${c.loanCount} loans were made`);
  });
});
