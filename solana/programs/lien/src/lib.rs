//! Lien on Solana.
//!
//! A pawn desk: a borrower locks tokens and names a buyback price and a deadline, a lender
//! funds the loan in USDC or SOL, and the borrower repays by the deadline or the holder of the
//! loan note keeps the tokens. There is no oracle, no margin call and no liquidation. The
//! program never reads a price.
//!
//! What nobody can do, by construction:
//! - move collateral or repayments except to the party the loan names (no such instruction),
//! - change the fee (a constant),
//! - pause repaying, collecting, refinancing, cancelling a request or withdrawing an offer.
//!
//! The admin can change the fee wallet, the fee waiver token, the guardian and the admin
//! itself, each only after an announced wait. The guardian can pause new loans.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    ed25519_program,
    hash::hashv,
    sysvar::instructions::{load_instruction_at_checked, ID as INSTRUCTIONS_ID},
};
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Approve, Burn, CloseAccount, Mint, MintTo, Revoke, SetAuthority, Token, TokenAccount, Transfer};

#[cfg(not(feature = "testcopy"))] declare_id!("HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf"); #[cfg(feature = "testcopy")] declare_id!("FTP4JFHk72H3T9HaL3xW153a4dbddcRWmQ8QUXVP5rUJ"); // one line on purpose: error messages carry line numbers. `--features testcopy` builds a short-lived test copy under the second address.

/// Fee on the amount borrowed when a loan is funded, in basis points. It cannot change.
pub const FEE_BPS: u64 = 50;
const BPS: u64 = 10_000;

pub const STATUS_ACTIVE: u8 = 1;
pub const STATUS_REPAID: u8 = 2;
pub const STATUS_SETTLED: u8 = 3;
pub const STATUS_SEIZED: u8 = 4;

pub const CHANGE_FEE_RECIPIENT: u8 = 1;
pub const CHANGE_FEE_TOKEN: u8 = 2;
pub const CHANGE_GUARDIAN: u8 = 3;
pub const CHANGE_ADMIN: u8 = 4;

#[program]
pub mod lien {
    use super::*;

    /// One-time setup. Creates the config, the pools that hold repayments for note holders and
    /// the fee vaults, for USDC and for wrapped SOL.
    pub fn initialize(ctx: Context<Initialize>, args: InitArgs) -> Result<()> {
        require!(args.min_duration > 0 && args.max_duration >= args.min_duration, LienError::BadDuration);
        require!(args.delay > 0, LienError::BadDuration);
        {
            // Layout of the record: tag 3, the deploy slot, then the upgrade authority as an option.
            let loader = anchor_lang::solana_program::bpf_loader_upgradeable::ID;
            let record = &ctx.accounts.program_data;
            let (expected, _) = Pubkey::find_program_address(&[crate::ID.as_ref()], &loader);
            require!(record.key() == expected && *record.owner == loader, LienError::NotDeployer);
            let d = record.try_borrow_data()?;
            require!(d.len() >= 45 && d[0..4] == [3, 0, 0, 0] && d[12] == 1 && d[13..45] == ctx.accounts.payer.key().to_bytes(), LienError::NotDeployer);
        }
        let c = &mut ctx.accounts.config;
        c.admin = args.admin;
        c.guardian = args.guardian;
        c.fee_recipient = args.fee_recipient;
        c.fee_token = Pubkey::default();
        c.fee_free_hold = 0;
        c.usdc_mint = ctx.accounts.usdc_mint.key();
        c.sol_mint = ctx.accounts.sol_mint.key();
        c.min_duration = args.min_duration;
        c.max_duration = args.max_duration;
        c.delay = args.delay;
        c.paused = false;
        c.request_count = 0;
        c.loan_count = 0;
        c.owed_usdc = 0;
        c.owed_sol = 0;
        c.pending_kind = 0;
        c.pending_key = Pubkey::default();
        c.pending_amount = 0;
        c.pending_eta = 0;
        c.bump = ctx.bumps.config;
        c.escrow_bump = ctx.bumps.escrow;
        Ok(())
    }

    // ------------------------------------------------------------------ borrower requests

    /// Lock collateral and ask for a loan. Any lender can fund it as it stands.
    pub fn open_request(ctx: Context<OpenRequest>, collateral_amount: u64, principal: u64, buyback: u64, duration: i64, expiry: i64) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require!(!c.paused, LienError::Paused);
        check_terms(c, &ctx.accounts.collateral_mint.key(), &ctx.accounts.asset_mint.key(), collateral_amount, principal, buyback, duration)?;
        let now = Clock::get()?.unix_timestamp;
        require!(expiry == 0 || expiry > now, LienError::Expired);

        c.request_count += 1;
        let r = &mut ctx.accounts.request;
        r.id = c.request_count;
        r.borrower = ctx.accounts.borrower.key();
        r.collateral_mint = ctx.accounts.collateral_mint.key();
        r.asset_mint = ctx.accounts.asset_mint.key();
        r.collateral_amount = collateral_amount;
        r.principal = principal;
        r.buyback = buyback;
        r.duration = duration;
        r.expiry = expiry;
        r.open = true;
        r.vault = ctx.accounts.vault.key();
        r.bump = ctx.bumps.request;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.borrower_collateral.to_account_info(), to: ctx.accounts.vault.to_account_info(), authority: ctx.accounts.borrower.to_account_info() },
            ),
            collateral_amount,
        )?;
        emit!(RequestOpened { id: r.id, borrower: r.borrower, collateral_mint: r.collateral_mint, asset_mint: r.asset_mint, collateral_amount, principal, buyback, duration, expiry });
        Ok(())
    }

    /// Take the collateral of an unfunded request back. Works while paused.
    pub fn cancel_request(ctx: Context<CancelRequest>) -> Result<()> {
        let r = &mut ctx.accounts.request;
        require!(r.open, LienError::NotOpen);
        r.open = false;
        let seeds: &[&[u8]] = &[b"escrow", &[ctx.accounts.config.escrow_bump]];
        pay_from(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.borrower_collateral, &ctx.accounts.escrow, seeds, r.collateral_amount)?;
        close_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.borrower.to_account_info(), &ctx.accounts.escrow, seeds)?;
        emit!(RequestCancelled { id: r.id });
        Ok(())
    }

    /// Fund an open request. The lender pays the amount, the borrower receives it less the fee,
    /// and the lender receives the loan note.
    pub fn fund(ctx: Context<Fund>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require!(!c.paused, LienError::Paused);
        let now = Clock::get()?.unix_timestamp;
        let r = &mut ctx.accounts.request;
        require!(r.open, LienError::NotOpen);
        require!(r.expiry == 0 || now <= r.expiry, LienError::Expired);
        r.open = false;

        let fee = fee_for(c, r.principal, &ctx.accounts.borrower_fee_token, &r.borrower);
        let auth = ctx.accounts.lender.to_account_info();
        move_tokens(&ctx.accounts.token_program, &ctx.accounts.lender_asset, &ctx.accounts.borrower_asset, &auth, r.principal - fee)?;
        if fee > 0 {
            move_tokens(&ctx.accounts.token_program, &ctx.accounts.lender_asset, &ctx.accounts.fee_vault, &auth, fee)?;
        }

        c.loan_count += 1;
        let l = &mut ctx.accounts.loan;
        start_loan(l, c.loan_count, r.borrower, r.collateral_mint, r.asset_mint, r.collateral_amount, r.principal, r.buyback, now, r.duration, r.vault, ctx.accounts.note_mint.key(), ctx.bumps.loan);
        let seeds: &[&[u8]] = &[b"escrow", &[c.escrow_bump]];
        mint_note(&ctx.accounts.token_program, &ctx.accounts.note_mint, &ctx.accounts.lender_note, &ctx.accounts.escrow, seeds)?;
        emit!(LoanStarted { id: l.id, borrower: l.borrower, lender: ctx.accounts.lender.key(), collateral_mint: l.collateral_mint, asset_mint: l.asset_mint, collateral_amount: l.collateral_amount, principal: l.principal, buyback: l.buyback, deadline: l.deadline, fee, request_id: r.id, offer: [0u8; 32] });
        Ok(())
    }

    // ------------------------------------------------------------------ lender offers

    /// Accept a lender's signed offer, in full or in part. The transaction must also carry the
    /// Ed25519 check of the lender's signature over the offer; `sig_ix` is its position.
    pub fn accept(ctx: Context<Accept>, terms: OfferTerms, principal_out: u64, sig_ix: u8, hash: [u8; 32]) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require!(!c.paused, LienError::Paused);
        let now = Clock::get()?.unix_timestamp;
        let borrower = ctx.accounts.borrower.key();
        let (collateral_in, buyback_due) = use_offer(
            c,
            &terms,
            &ctx.accounts.lender.key(),
            &borrower,
            &ctx.accounts.collateral_mint.key(),
            &ctx.accounts.asset_mint.key(),
            principal_out,
            now,
            &mut ctx.accounts.offer_state,
            ctx.bumps.offer_state,
            &ctx.accounts.epoch.to_account_info(),
            &ctx.accounts.instructions.to_account_info(),
            sig_ix,
            &hash,
        )?;

        move_tokens(&ctx.accounts.token_program, &ctx.accounts.borrower_collateral, &ctx.accounts.vault, &ctx.accounts.borrower.to_account_info(), collateral_in)?;

        // The lender's money moves on the lender's own signature over the offer, through the
        // allowance the lender gave the desk on that token account.
        let seeds: &[&[u8]] = &[b"escrow", &[c.escrow_bump]];
        let fee = fee_for(c, principal_out, &ctx.accounts.borrower_fee_token, &borrower);
        pay_from(&ctx.accounts.token_program, &ctx.accounts.lender_asset, &ctx.accounts.borrower_asset, &ctx.accounts.escrow, seeds, principal_out - fee)?;
        if fee > 0 {
            pay_from(&ctx.accounts.token_program, &ctx.accounts.lender_asset, &ctx.accounts.fee_vault, &ctx.accounts.escrow, seeds, fee)?;
        }

        c.loan_count += 1;
        let l = &mut ctx.accounts.loan;
        start_loan(l, c.loan_count, borrower, ctx.accounts.collateral_mint.key(), ctx.accounts.asset_mint.key(), collateral_in, principal_out, buyback_due, now, terms.duration, ctx.accounts.vault.key(), ctx.accounts.note_mint.key(), ctx.bumps.loan);
        mint_note(&ctx.accounts.token_program, &ctx.accounts.note_mint, &ctx.accounts.lender_note, &ctx.accounts.escrow, seeds)?;
        emit!(LoanStarted { id: l.id, borrower, lender: ctx.accounts.lender.key(), collateral_mint: l.collateral_mint, asset_mint: l.asset_mint, collateral_amount: collateral_in, principal: principal_out, buyback: buyback_due, deadline: l.deadline, fee, request_id: 0, offer: hash });
        Ok(())
    }

    /// Withdraw one signed offer. Only its hash is shown onchain.
    pub fn cancel_offer(ctx: Context<CancelOffer>, hash: [u8; 32]) -> Result<()> {
        let s = &mut ctx.accounts.offer_state;
        s.cancelled = true;
        s.bump = ctx.bumps.offer_state;
        emit!(OfferCancelled { lender: ctx.accounts.lender.key(), offer: hash });
        Ok(())
    }

    /// Withdraw every offer the caller has signed so far.
    pub fn cancel_all_offers(ctx: Context<CancelAllOffers>) -> Result<()> {
        let e = &mut ctx.accounts.epoch;
        e.epoch += 1;
        e.bump = ctx.bumps.epoch;
        emit!(EpochBumped { lender: ctx.accounts.lender.key(), epoch: e.epoch });
        Ok(())
    }

    // ------------------------------------------------------------------ repay, claim, refinance

    /// Pay the buyback of a loan by its deadline. Anyone may pay. The collateral goes to the
    /// borrower and the buyback waits for the note holder. Never paused.
    pub fn repay(ctx: Context<Repay>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &mut ctx.accounts.loan;
        require!(l.status == STATUS_ACTIVE, LienError::NotActive);
        require!(now <= l.deadline, LienError::PastDeadline);
        l.status = STATUS_REPAID;

        move_tokens(&ctx.accounts.token_program, &ctx.accounts.payer_asset, &ctx.accounts.pool, &ctx.accounts.payer.to_account_info(), l.buyback)?;
        let c = &mut ctx.accounts.config;
        add_owed(c, &l.asset_mint, l.buyback)?;

        let seeds: &[&[u8]] = &[b"escrow", &[c.escrow_bump]];
        pay_from(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.borrower_collateral, &ctx.accounts.escrow, seeds, l.collateral_amount)?;
        close_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.borrower.to_account_info(), &ctx.accounts.escrow, seeds)?;
        emit!(Repaid { id: l.id, payer: ctx.accounts.payer.key() });
        Ok(())
    }

    /// The note holder collects the buyback of a repaid loan. The note is burned. Never paused.
    pub fn claim_repaid(ctx: Context<ClaimRepaid>) -> Result<()> {
        let l = &mut ctx.accounts.loan;
        require!(l.status == STATUS_REPAID, LienError::NothingToClaim);
        l.status = STATUS_SETTLED;
        burn_note(&ctx.accounts.token_program, &ctx.accounts.note_mint, &ctx.accounts.holder_note, &ctx.accounts.holder)?;
        let c = &mut ctx.accounts.config;
        sub_owed(c, &l.asset_mint, l.buyback)?;
        let seeds: &[&[u8]] = &[b"escrow", &[c.escrow_bump]];
        pay_from(&ctx.accounts.token_program, &ctx.accounts.pool, &ctx.accounts.to, &ctx.accounts.escrow, seeds, l.buyback)?;
        emit!(Claimed { id: l.id, holder: ctx.accounts.holder.key(), seized: false });
        Ok(())
    }

    /// The note holder takes the collateral of a loan that was not repaid in time. The note is
    /// burned. Never paused.
    pub fn claim_collateral(ctx: Context<ClaimCollateral>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let l = &mut ctx.accounts.loan;
        require!(l.status == STATUS_ACTIVE && now > l.deadline, LienError::NothingToClaim);
        l.status = STATUS_SEIZED;
        burn_note(&ctx.accounts.token_program, &ctx.accounts.note_mint, &ctx.accounts.holder_note, &ctx.accounts.holder)?;
        let seeds: &[&[u8]] = &[b"escrow", &[ctx.accounts.config.escrow_bump]];
        pay_from(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.to, &ctx.accounts.escrow, seeds, l.collateral_amount)?;
        close_vault(&ctx.accounts.token_program, &ctx.accounts.vault, &ctx.accounts.borrower.to_account_info(), &ctx.accounts.escrow, seeds)?;
        emit!(Claimed { id: l.id, holder: ctx.accounts.holder.key(), seized: true });
        Ok(())
    }

    /// Roll an active loan into a new lender's signed offer before the deadline. The old
    /// buyback is set aside for the old note holder, the collateral stays in escrow and a new
    /// loan starts. The borrower pays any shortfall and receives any surplus. Never paused.
    pub fn refinance(ctx: Context<Refinance>, terms: OfferTerms, principal_out: u64, sig_ix: u8, hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let borrower = ctx.accounts.borrower.key();
        let old = &mut ctx.accounts.old_loan;
        require!(old.status == STATUS_ACTIVE, LienError::NotActive);
        require!(now <= old.deadline, LienError::PastDeadline);
        let c = &mut ctx.accounts.config;
        let (collateral_in, buyback_due) = use_offer(
            c,
            &terms,
            &ctx.accounts.lender.key(),
            &borrower,
            &old.collateral_mint,
            &ctx.accounts.new_asset_mint.key(),
            principal_out,
            now,
            &mut ctx.accounts.offer_state,
            ctx.bumps.offer_state,
            &ctx.accounts.epoch.to_account_info(),
            &ctx.accounts.instructions.to_account_info(),
            sig_ix,
            &hash,
        )?;

        // close the old loan: its buyback now waits for the old note holder
        old.status = STATUS_REPAID;
        let old_buyback = old.buyback;
        let old_collateral = old.collateral_amount;
        add_owed(c, &old.asset_mint, old_buyback)?;
        let seeds: &[&[u8]] = &[b"escrow", &[c.escrow_bump]];
        let tp = &ctx.accounts.token_program;
        let b_auth = ctx.accounts.borrower.to_account_info();

        // collateral: top up or hand back the difference
        if collateral_in > old_collateral {
            move_tokens(tp, &ctx.accounts.borrower_collateral, &ctx.accounts.vault, &b_auth, collateral_in - old_collateral)?;
        } else if collateral_in < old_collateral {
            pay_from(tp, &ctx.accounts.vault, &ctx.accounts.borrower_collateral, &ctx.accounts.escrow, seeds, old_collateral - collateral_in)?;
        }

        // money: the new lender funds, the fee is taken, the old buyback is covered
        let fee = fee_for(c, principal_out, &ctx.accounts.borrower_fee_token, &borrower);
        let net = principal_out - fee;
        if fee > 0 {
            pay_from(tp, &ctx.accounts.lender_asset, &ctx.accounts.fee_vault, &ctx.accounts.escrow, seeds, fee)?;
        }
        if ctx.accounts.new_asset_mint.key() == old.asset_mint {
            if net >= old_buyback {
                pay_from(tp, &ctx.accounts.lender_asset, &ctx.accounts.old_pool, &ctx.accounts.escrow, seeds, old_buyback)?;
                pay_from(tp, &ctx.accounts.lender_asset, &ctx.accounts.borrower_new_asset, &ctx.accounts.escrow, seeds, net - old_buyback)?;
            } else {
                pay_from(tp, &ctx.accounts.lender_asset, &ctx.accounts.old_pool, &ctx.accounts.escrow, seeds, net)?;
                move_tokens(tp, &ctx.accounts.borrower_old_asset, &ctx.accounts.old_pool, &b_auth, old_buyback - net)?;
            }
        } else {
            move_tokens(tp, &ctx.accounts.borrower_old_asset, &ctx.accounts.old_pool, &b_auth, old_buyback)?;
            pay_from(tp, &ctx.accounts.lender_asset, &ctx.accounts.borrower_new_asset, &ctx.accounts.escrow, seeds, net)?;
        }
        emit!(Repaid { id: old.id, payer: borrower });

        c.loan_count += 1;
        let l = &mut ctx.accounts.new_loan;
        start_loan(l, c.loan_count, borrower, old.collateral_mint, ctx.accounts.new_asset_mint.key(), collateral_in, principal_out, buyback_due, now, terms.duration, old.vault, ctx.accounts.note_mint.key(), ctx.bumps.new_loan);
        mint_note(tp, &ctx.accounts.note_mint, &ctx.accounts.lender_note, &ctx.accounts.escrow, seeds)?;
        emit!(LoanStarted { id: l.id, borrower, lender: ctx.accounts.lender.key(), collateral_mint: l.collateral_mint, asset_mint: l.asset_mint, collateral_amount: collateral_in, principal: principal_out, buyback: buyback_due, deadline: l.deadline, fee, request_id: 0, offer: hash });
        emit!(Refinanced { old_id: old.id, new_id: l.id });
        Ok(())
    }

    // ------------------------------------------------------------------ selling a note

    /// List a note at a fixed price. The note stays in the seller's wallet: the desk is only
    /// allowed to move it when a buyer pays.
    pub fn list_note(ctx: Context<ListNote>, price: u64) -> Result<()> {
        require!(price > 0, LienError::BadTerms);
        let c = &ctx.accounts.config;
        let asset = ctx.accounts.asset_mint.key();
        require!(asset == c.usdc_mint || asset == c.sol_mint, LienError::BadAsset);
        token::approve(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Approve { to: ctx.accounts.seller_note.to_account_info(), delegate: ctx.accounts.escrow.to_account_info(), authority: ctx.accounts.seller.to_account_info() },
            ),
            1,
        )?;
        let li = &mut ctx.accounts.listing;
        li.seller = ctx.accounts.seller.key();
        li.note_mint = ctx.accounts.note_mint.key();
        li.asset_mint = asset;
        li.price = price;
        li.bump = ctx.bumps.listing;
        emit!(NoteListed { note_mint: li.note_mint, seller: li.seller, asset_mint: asset, price });
        Ok(())
    }

    pub fn unlist_note(ctx: Context<UnlistNote>) -> Result<()> {
        token::revoke(CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            Revoke { source: ctx.accounts.seller_note.to_account_info(), authority: ctx.accounts.seller.to_account_info() },
        ))?;
        emit!(NoteUnlisted { note_mint: ctx.accounts.listing.note_mint });
        Ok(())
    }

    /// Buy a listed note. The buyer pays the seller directly in this same transaction. `price`
    /// must match the listing, so the terms cannot change under the buyer.
    pub fn buy_note(ctx: Context<BuyNote>, price: u64) -> Result<()> {
        let li = &ctx.accounts.listing;
        require!(li.price == price, LienError::ListingChanged);
        move_tokens(&ctx.accounts.token_program, &ctx.accounts.buyer_asset, &ctx.accounts.seller_asset, &ctx.accounts.buyer.to_account_info(), price)?;
        let seeds: &[&[u8]] = &[b"escrow", &[ctx.accounts.config.escrow_bump]];
        pay_from(&ctx.accounts.token_program, &ctx.accounts.seller_note, &ctx.accounts.buyer_note, &ctx.accounts.escrow, seeds, 1)?;
        emit!(NoteSold { note_mint: li.note_mint, seller: li.seller, buyer: ctx.accounts.buyer.key(), asset_mint: li.asset_mint, price });
        Ok(())
    }

    // ------------------------------------------------------------------ fees and admin

    /// Send the fees collected in one asset to the fee wallet. Anyone may call.
    pub fn sweep_fees(ctx: Context<SweepFees>) -> Result<()> {
        let amount = ctx.accounts.fee_vault.amount;
        if amount == 0 {
            return Ok(());
        }
        let seeds: &[&[u8]] = &[b"escrow", &[ctx.accounts.config.escrow_bump]];
        pay_from(&ctx.accounts.token_program, &ctx.accounts.fee_vault, &ctx.accounts.recipient_account, &ctx.accounts.escrow, seeds, amount)?;
        emit!(FeesSwept { asset_mint: ctx.accounts.fee_vault.mint, amount });
        Ok(())
    }

    /// Stop or resume new requests, new fundings and new offer fills. Nothing else.
    pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
        let c = &mut ctx.accounts.config;
        let who = ctx.accounts.signer.key();
        require!(who == c.guardian || who == c.admin, LienError::NotGuardian);
        c.paused = paused;
        emit!(PausedSet { paused });
        Ok(())
    }

    /// Announce an admin change. It can be carried out only after the wait.
    pub fn announce_change(ctx: Context<AdminOnly>, kind: u8, key: Pubkey, amount: u64) -> Result<()> {
        require!((CHANGE_FEE_RECIPIENT..=CHANGE_ADMIN).contains(&kind), LienError::BadChange);
        require!(!((kind == CHANGE_FEE_RECIPIENT || kind == CHANGE_ADMIN) && key == Pubkey::default()), LienError::BadChange);
        let c = &mut ctx.accounts.config;
        c.pending_kind = kind;
        c.pending_key = key;
        c.pending_amount = amount;
        c.pending_eta = Clock::get()?.unix_timestamp + c.delay;
        emit!(ChangeAnnounced { kind, key, amount, eta: c.pending_eta });
        Ok(())
    }

    pub fn cancel_change(ctx: Context<AdminOnly>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        c.pending_kind = 0;
        c.pending_eta = 0;
        emit!(ChangeCancelled {});
        Ok(())
    }

    pub fn execute_change(ctx: Context<AdminOnly>) -> Result<()> {
        let c = &mut ctx.accounts.config;
        require!(c.pending_kind != 0, LienError::BadChange);
        require!(Clock::get()?.unix_timestamp >= c.pending_eta, LienError::TooEarly);
        match c.pending_kind {
            CHANGE_FEE_RECIPIENT => c.fee_recipient = c.pending_key,
            CHANGE_FEE_TOKEN => {
                c.fee_token = c.pending_key;
                c.fee_free_hold = c.pending_amount;
            }
            CHANGE_GUARDIAN => c.guardian = c.pending_key,
            CHANGE_ADMIN => c.admin = c.pending_key,
            _ => return err!(LienError::BadChange),
        }
        emit!(ChangeExecuted { kind: c.pending_kind, key: c.pending_key, amount: c.pending_amount });
        c.pending_kind = 0;
        c.pending_eta = 0;
        Ok(())
    }
}

// ---------------------------------------------------------------------- helpers

fn check_terms(c: &Config, collateral: &Pubkey, asset: &Pubkey, collateral_amount: u64, principal: u64, buyback: u64, duration: i64) -> Result<()> {
    require!(*asset == c.usdc_mint || *asset == c.sol_mint, LienError::BadAsset);
    require!(collateral != asset, LienError::BadAsset);
    require!(collateral_amount > 0 && principal > 0 && buyback >= principal, LienError::BadTerms);
    require!(duration >= c.min_duration && duration <= c.max_duration, LienError::BadDuration);
    Ok(())
}

/// The fee a borrower pays on a principal. A borrower who shows a token account of the fee
/// waiver token, their own and holding enough, pays nothing.
fn fee_for(c: &Config, principal: u64, waiver: &Option<Account<TokenAccount>>, borrower: &Pubkey) -> u64 {
    if c.fee_token != Pubkey::default() {
        if let Some(acc) = waiver {
            if acc.mint == c.fee_token && acc.owner == *borrower && acc.amount >= c.fee_free_hold {
                return 0;
            }
        }
    }
    ((principal as u128) * (FEE_BPS as u128) / (BPS as u128)) as u64
}

fn ceil_mul_div(a: u64, b: u64, d: u64) -> Result<u64> {
    let n = (a as u128) * (b as u128);
    let q = n.div_ceil(d as u128);
    u64::try_from(q).map_err(|_| error!(LienError::BadTerms))
}

/// The hash of an offer. It binds the program, both parties and every term.
pub fn offer_hash(program: &Pubkey, lender: &Pubkey, taker: &Pubkey, collateral_mint: &Pubkey, asset_mint: &Pubkey, t: &OfferTerms) -> [u8; 32] {
    hashv(&[
        b"lien-offer-v1",
        program.as_ref(),
        lender.as_ref(),
        taker.as_ref(),
        collateral_mint.as_ref(),
        asset_mint.as_ref(),
        &t.collateral_amount.to_le_bytes(),
        &t.principal.to_le_bytes(),
        &t.buyback.to_le_bytes(),
        &t.min_principal.to_le_bytes(),
        &t.duration.to_le_bytes(),
        &t.expiry.to_le_bytes(),
        &t.epoch.to_le_bytes(),
        &t.salt.to_le_bytes(),
    ])
    .to_bytes()
}

/// The text a lender signs in their wallet: a fixed label and the offer hash in hex.
pub fn offer_message(hash: &[u8; 32]) -> Vec<u8> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut m = Vec::with_capacity(11 + 64);
    m.extend_from_slice(b"Lien offer ");
    for b in hash {
        m.push(HEX[(b >> 4) as usize]);
        m.push(HEX[(b & 15) as usize]);
    }
    m
}

/// Checks that the transaction carries an Ed25519 verification of `message` by `signer`.
fn check_signature(instructions: &AccountInfo, index: u8, signer: &Pubkey, message: &[u8]) -> Result<()> {
    let ix = load_instruction_at_checked(index as usize, instructions).map_err(|_| error!(LienError::BadSignature))?;
    require!(ix.program_id == ed25519_program::ID && ix.accounts.is_empty(), LienError::BadSignature);
    let d = &ix.data;
    require!(d.len() >= 16 && d[0] == 1, LienError::BadSignature);
    let u = |i: usize| u16::from_le_bytes([d[i], d[i + 1]]);
    let (sig_off, sig_ix, pk_off, pk_ix, msg_off, msg_len, msg_ix) = (u(2) as usize, u(4), u(6) as usize, u(8), u(10) as usize, u(12) as usize, u(14));
    // every part must sit inside this same instruction
    require!(sig_ix == u16::MAX && pk_ix == u16::MAX && msg_ix == u16::MAX, LienError::BadSignature);
    require!(d.len() >= sig_off + 64 && d.len() >= pk_off + 32 && d.len() >= msg_off + msg_len, LienError::BadSignature);
    require!(&d[pk_off..pk_off + 32] == signer.as_ref(), LienError::BadSignature);
    require!(&d[msg_off..msg_off + msg_len] == message, LienError::BadSignature);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn use_offer<'info>(
    c: &Config,
    t: &OfferTerms,
    lender: &Pubkey,
    borrower: &Pubkey,
    collateral_mint: &Pubkey,
    asset_mint: &Pubkey,
    principal_out: u64,
    now: i64,
    state: &mut Account<'info, OfferState>,
    state_bump: u8,
    epoch: &AccountInfo<'info>,
    instructions: &AccountInfo<'info>,
    sig_ix: u8,
    given: &[u8; 32],
) -> Result<(u64, u64)> {
    check_terms(c, collateral_mint, asset_mint, t.collateral_amount, t.principal, t.buyback, t.duration)?;
    require!(now <= t.expiry, LienError::Expired);
    require!(t.epoch == read_epoch(epoch, lender)?, LienError::WrongEpoch);
    let taker = if t.private { *borrower } else { Pubkey::default() };
    // The offer's state account is addressed by the hash the caller gave. It must be the hash
    // of exactly these terms, these parties and these tokens.
    let hash = offer_hash(&crate::ID, lender, &taker, collateral_mint, asset_mint, t);
    require!(hash == *given, LienError::BadSignature);
    require!(!state.cancelled, LienError::OfferCancelled);
    let left = t.principal.checked_sub(state.filled).ok_or(error!(LienError::FillTooLarge))?;
    require!(principal_out > 0 && principal_out <= left, LienError::FillTooLarge);
    require!(principal_out >= t.min_principal || principal_out == left, LienError::FillTooSmall);
    state.filled += principal_out;
    state.bump = state_bump;
    check_signature(instructions, sig_ix, lender, &offer_message(&hash))?;
    let collateral_in = ceil_mul_div(principal_out, t.collateral_amount, t.principal)?;
    let buyback_due = ceil_mul_div(principal_out, t.buyback, t.principal)?;
    Ok((collateral_in, buyback_due))
}

/// A lender's epoch account exists only after they have withdrawn all offers at least once.
fn read_epoch(acc: &AccountInfo, lender: &Pubkey) -> Result<u64> {
    let (expected, _) = Pubkey::find_program_address(&[b"epoch", lender.as_ref()], &crate::ID);
    require_keys_eq!(acc.key(), expected, LienError::WrongEpoch);
    if acc.owner != &crate::ID || acc.data_is_empty() {
        return Ok(0);
    }
    let data = acc.try_borrow_data()?;
    let e = Epoch::try_deserialize(&mut &data[..])?;
    Ok(e.epoch)
}

#[allow(clippy::too_many_arguments)]
fn start_loan(l: &mut Account<Loan>, id: u64, borrower: Pubkey, collateral_mint: Pubkey, asset_mint: Pubkey, collateral_amount: u64, principal: u64, buyback: u64, now: i64, duration: i64, vault: Pubkey, note_mint: Pubkey, bump: u8) {
    l.id = id;
    l.borrower = borrower;
    l.collateral_mint = collateral_mint;
    l.asset_mint = asset_mint;
    l.collateral_amount = collateral_amount;
    l.principal = principal;
    l.buyback = buyback;
    l.start = now;
    l.deadline = now + duration;
    l.status = STATUS_ACTIVE;
    l.vault = vault;
    l.note_mint = note_mint;
    l.bump = bump;
}

fn add_owed(c: &mut Config, asset: &Pubkey, amount: u64) -> Result<()> {
    if *asset == c.usdc_mint {
        c.owed_usdc = c.owed_usdc.checked_add(amount).ok_or(error!(LienError::BadTerms))?;
    } else {
        c.owed_sol = c.owed_sol.checked_add(amount).ok_or(error!(LienError::BadTerms))?;
    }
    Ok(())
}

fn sub_owed(c: &mut Config, asset: &Pubkey, amount: u64) -> Result<()> {
    if *asset == c.usdc_mint {
        c.owed_usdc = c.owed_usdc.checked_sub(amount).ok_or(error!(LienError::BadTerms))?;
    } else {
        c.owed_sol = c.owed_sol.checked_sub(amount).ok_or(error!(LienError::BadTerms))?;
    }
    Ok(())
}

fn move_tokens<'info>(tp: &Program<'info, Token>, from: &Account<'info, TokenAccount>, to: &Account<'info, TokenAccount>, authority: &AccountInfo<'info>, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::transfer(CpiContext::new(tp.to_account_info(), Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: authority.clone() }), amount)
}

/// A transfer signed by the escrow authority: out of a vault or a pool, or out of a lender's
/// account under the allowance the lender gave.
fn pay_from<'info>(tp: &Program<'info, Token>, from: &Account<'info, TokenAccount>, to: &Account<'info, TokenAccount>, escrow: &UncheckedAccount<'info>, seeds: &[&[u8]], amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::transfer(
        CpiContext::new_with_signer(tp.to_account_info(), Transfer { from: from.to_account_info(), to: to.to_account_info(), authority: escrow.to_account_info() }, &[seeds]),
        amount,
    )
}

/// An emptied collateral vault is closed and its rent returns to the borrower who paid it.
fn close_vault<'info>(tp: &Program<'info, Token>, vault: &Account<'info, TokenAccount>, rent_to: &AccountInfo<'info>, escrow: &UncheckedAccount<'info>, seeds: &[&[u8]]) -> Result<()> {
    token::close_account(CpiContext::new_with_signer(
        tp.to_account_info(),
        CloseAccount { account: vault.to_account_info(), destination: rent_to.clone(), authority: escrow.to_account_info() },
        &[seeds],
    ))
}

/// One note per loan: a token with no decimals and a supply of exactly one, forever.
fn mint_note<'info>(tp: &Program<'info, Token>, mint: &Account<'info, Mint>, to: &Account<'info, TokenAccount>, escrow: &UncheckedAccount<'info>, seeds: &[&[u8]]) -> Result<()> {
    token::mint_to(CpiContext::new_with_signer(tp.to_account_info(), MintTo { mint: mint.to_account_info(), to: to.to_account_info(), authority: escrow.to_account_info() }, &[seeds]), 1)?;
    token::set_authority(
        CpiContext::new_with_signer(tp.to_account_info(), SetAuthority { current_authority: escrow.to_account_info(), account_or_mint: mint.to_account_info() }, &[seeds]),
        anchor_spl::token::spl_token::instruction::AuthorityType::MintTokens,
        None,
    )
}

fn burn_note<'info>(tp: &Program<'info, Token>, mint: &Account<'info, Mint>, from: &Account<'info, TokenAccount>, holder: &Signer<'info>) -> Result<()> {
    require!(from.amount == 1, LienError::NotHolder);
    token::burn(CpiContext::new(tp.to_account_info(), Burn { mint: mint.to_account_info(), from: from.to_account_info(), authority: holder.to_account_info() }), 1)
}

// ---------------------------------------------------------------------- accounts

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitArgs {
    pub admin: Pubkey,
    pub guardian: Pubkey,
    pub fee_recipient: Pubkey,
    pub min_duration: i64,
    pub max_duration: i64,
    pub delay: i64,
}

/// The terms of a lender's signed offer. The lender, the collateral token and the loan asset
/// come from the accounts of the instruction, and all of them are part of what was signed.
#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct OfferTerms {
    /// collateral for the full principal
    pub collateral_amount: u64,
    /// most the lender will lend through this offer
    pub principal: u64,
    /// repayment for the full principal
    pub buyback: u64,
    /// smallest single fill
    pub min_principal: u64,
    /// loan term in seconds, counted from the fill
    pub duration: i64,
    /// the offer cannot be filled after this time
    pub expiry: i64,
    /// must equal the lender's current epoch
    pub epoch: u64,
    pub salt: u64,
    /// true when the offer was signed for this one borrower only
    pub private: bool,
}

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub guardian: Pubkey,
    pub fee_recipient: Pubkey,
    /// Borrowers holding at least `fee_free_hold` of this token pay no fee. Default key = off.
    pub fee_token: Pubkey,
    pub fee_free_hold: u64,
    pub usdc_mint: Pubkey,
    pub sol_mint: Pubkey,
    pub min_duration: i64,
    pub max_duration: i64,
    /// seconds an announced admin change must wait
    pub delay: i64,
    pub paused: bool,
    pub request_count: u64,
    pub loan_count: u64,
    /// buybacks waiting in the pools for note holders
    pub owed_usdc: u64,
    pub owed_sol: u64,
    pub pending_kind: u8,
    pub pending_key: Pubkey,
    pub pending_amount: u64,
    pub pending_eta: i64,
    pub bump: u8,
    pub escrow_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Request {
    pub id: u64,
    pub borrower: Pubkey,
    pub collateral_mint: Pubkey,
    pub asset_mint: Pubkey,
    pub collateral_amount: u64,
    pub principal: u64,
    pub buyback: u64,
    pub duration: i64,
    pub expiry: i64,
    pub open: bool,
    pub vault: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Loan {
    pub id: u64,
    pub borrower: Pubkey,
    pub collateral_mint: Pubkey,
    pub asset_mint: Pubkey,
    pub collateral_amount: u64,
    pub principal: u64,
    pub buyback: u64,
    pub start: i64,
    pub deadline: i64,
    pub status: u8,
    pub vault: Pubkey,
    pub note_mint: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct OfferState {
    pub filled: u64,
    pub cancelled: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Epoch {
    pub epoch: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Listing {
    pub seller: Pubkey,
    pub note_mint: Pubkey,
    pub asset_mint: Pubkey,
    pub price: u64,
    pub bump: u8,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(init, payer = payer, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: the authority over every vault and pool. It is a program address with no key.
    #[account(seeds = [b"escrow"], bump)]
    pub escrow: UncheckedAccount<'info>,
    pub usdc_mint: Box<Account<'info, Mint>>,
    pub sol_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = payer, seeds = [b"pool", usdc_mint.key().as_ref()], bump, token::mint = usdc_mint, token::authority = escrow)]
    pub usdc_pool: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = payer, seeds = [b"pool", sol_mint.key().as_ref()], bump, token::mint = sol_mint, token::authority = escrow)]
    pub sol_pool: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = payer, seeds = [b"fees", usdc_mint.key().as_ref()], bump, token::mint = usdc_mint, token::authority = escrow)]
    pub usdc_fees: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = payer, seeds = [b"fees", sol_mint.key().as_ref()], bump, token::mint = sol_mint, token::authority = escrow)]
    pub sol_fees: Box<Account<'info, TokenAccount>>,
    /// CHECK: the program's deployment record under the upgradeable loader. The handler checks its
    /// address and reads the upgrade authority from it, so the one-time setup is only open to the
    /// wallet that controls the deployment and nobody can run it first with their own admin.
    pub program_data: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OpenRequest<'info> {
    #[account(mut)]
    pub borrower: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(init, payer = borrower, space = 8 + Request::INIT_SPACE, seeds = [b"request", (config.request_count + 1).to_le_bytes().as_ref()], bump)]
    pub request: Box<Account<'info, Request>>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub asset_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = borrower, seeds = [b"vault".as_ref(), b"r".as_ref(), (config.request_count + 1).to_le_bytes().as_ref()], bump, token::mint = collateral_mint, token::authority = escrow)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint, token::authority = borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelRequest<'info> {
    #[account(mut)]
    pub borrower: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"request", request.id.to_le_bytes().as_ref()], bump = request.bump, has_one = borrower @ LienError::NotBorrower, has_one = vault)]
    pub request: Box<Account<'info, Request>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = request.collateral_mint, token::authority = borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Fund<'info> {
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"request", request.id.to_le_bytes().as_ref()], bump = request.bump)]
    pub request: Box<Account<'info, Request>>,
    #[account(init, payer = lender, space = 8 + Loan::INIT_SPACE, seeds = [b"loan", (config.loan_count + 1).to_le_bytes().as_ref()], bump)]
    pub loan: Box<Account<'info, Loan>>,
    #[account(mut, token::mint = request.asset_mint, token::authority = lender)]
    pub lender_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = request.asset_mint, constraint = borrower_asset.owner == request.borrower @ LienError::NotBorrower)]
    pub borrower_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"fees", request.asset_mint.as_ref()], bump)]
    pub fee_vault: Box<Account<'info, TokenAccount>>,
    /// The borrower's holding of the fee waiver token, when they have one.
    pub borrower_fee_token: Option<Account<'info, TokenAccount>>,
    #[account(init, payer = lender, seeds = [b"note", (config.loan_count + 1).to_le_bytes().as_ref()], bump, mint::decimals = 0, mint::authority = escrow)]
    pub note_mint: Box<Account<'info, Mint>>,
    #[account(init, payer = lender, associated_token::mint = note_mint, associated_token::authority = lender)]
    pub lender_note: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(terms: OfferTerms, principal_out: u64, sig_ix: u8, hash: [u8; 32])]
pub struct Accept<'info> {
    #[account(mut)]
    pub borrower: Signer<'info>,
    /// CHECK: the lender who signed the offer. Their signature is checked against the offer.
    pub lender: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    pub collateral_mint: Box<Account<'info, Mint>>,
    pub asset_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed, payer = borrower, space = 8 + OfferState::INIT_SPACE,
        seeds = [b"offer", lender.key().as_ref(), hash.as_ref()],
        bump
    )]
    pub offer_state: Box<Account<'info, OfferState>>,
    /// CHECK: the lender's epoch account, which may not exist yet. Its address is checked.
    pub epoch: UncheckedAccount<'info>,
    #[account(init, payer = borrower, space = 8 + Loan::INIT_SPACE, seeds = [b"loan", (config.loan_count + 1).to_le_bytes().as_ref()], bump)]
    pub loan: Box<Account<'info, Loan>>,
    #[account(init, payer = borrower, seeds = [b"vault".as_ref(), b"l".as_ref(), (config.loan_count + 1).to_le_bytes().as_ref()], bump, token::mint = collateral_mint, token::authority = escrow)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint, token::authority = borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = asset_mint, token::authority = lender)]
    pub lender_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = asset_mint, token::authority = borrower)]
    pub borrower_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"fees", asset_mint.key().as_ref()], bump)]
    pub fee_vault: Box<Account<'info, TokenAccount>>,
    pub borrower_fee_token: Option<Account<'info, TokenAccount>>,
    #[account(init, payer = borrower, seeds = [b"note", (config.loan_count + 1).to_le_bytes().as_ref()], bump, mint::decimals = 0, mint::authority = escrow)]
    pub note_mint: Box<Account<'info, Mint>>,
    #[account(init_if_needed, payer = borrower, associated_token::mint = note_mint, associated_token::authority = lender)]
    pub lender_note: Box<Account<'info, TokenAccount>>,
    /// CHECK: the instructions sysvar, read to find the signature check
    #[account(address = INSTRUCTIONS_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(hash: [u8; 32])]
pub struct CancelOffer<'info> {
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(init_if_needed, payer = lender, space = 8 + OfferState::INIT_SPACE, seeds = [b"offer", lender.key().as_ref(), hash.as_ref()], bump)]
    pub offer_state: Account<'info, OfferState>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CancelAllOffers<'info> {
    #[account(mut)]
    pub lender: Signer<'info>,
    #[account(init_if_needed, payer = lender, space = 8 + Epoch::INIT_SPACE, seeds = [b"epoch", lender.key().as_ref()], bump)]
    pub epoch: Account<'info, Epoch>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Repay<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"loan", loan.id.to_le_bytes().as_ref()], bump = loan.bump, has_one = vault, has_one = borrower @ LienError::NotBorrower)]
    pub loan: Box<Account<'info, Loan>>,
    /// CHECK: the borrower, who receives the collateral and the vault's rent. Checked against the loan.
    #[account(mut)]
    pub borrower: UncheckedAccount<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = loan.asset_mint, token::authority = payer)]
    pub payer_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"pool", loan.asset_mint.as_ref()], bump)]
    pub pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = loan.collateral_mint, constraint = borrower_collateral.owner == loan.borrower @ LienError::NotBorrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimRepaid<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"loan", loan.id.to_le_bytes().as_ref()], bump = loan.bump, has_one = note_mint)]
    pub loan: Box<Account<'info, Loan>>,
    #[account(mut)]
    pub note_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = note_mint, token::authority = holder)]
    pub holder_note: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"pool", loan.asset_mint.as_ref()], bump)]
    pub pool: Box<Account<'info, TokenAccount>>,
    /// Where the buyback is paid. Any account of the loan asset the holder chooses.
    #[account(mut, token::mint = loan.asset_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ClaimCollateral<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"loan", loan.id.to_le_bytes().as_ref()], bump = loan.bump, has_one = note_mint, has_one = vault, has_one = borrower @ LienError::NotBorrower)]
    pub loan: Box<Account<'info, Loan>>,
    /// CHECK: the borrower, who gets the vault's rent back. Checked against the loan.
    #[account(mut)]
    pub borrower: UncheckedAccount<'info>,
    #[account(mut)]
    pub note_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = note_mint, token::authority = holder)]
    pub holder_note: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    /// Where the collateral is paid. Any account of the collateral token the holder chooses.
    #[account(mut, token::mint = loan.collateral_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(terms: OfferTerms, principal_out: u64, sig_ix: u8, hash: [u8; 32])]
pub struct Refinance<'info> {
    #[account(mut)]
    pub borrower: Signer<'info>,
    /// CHECK: the lender who signed the offer. Their signature is checked against the offer.
    pub lender: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"loan", old_loan.id.to_le_bytes().as_ref()], bump = old_loan.bump, has_one = borrower @ LienError::NotBorrower, has_one = vault)]
    pub old_loan: Box<Account<'info, Loan>>,
    #[account(init, payer = borrower, space = 8 + Loan::INIT_SPACE, seeds = [b"loan", (config.loan_count + 1).to_le_bytes().as_ref()], bump)]
    pub new_loan: Box<Account<'info, Loan>>,
    pub new_asset_mint: Box<Account<'info, Mint>>,
    #[account(
        init_if_needed, payer = borrower, space = 8 + OfferState::INIT_SPACE,
        seeds = [b"offer", lender.key().as_ref(), hash.as_ref()],
        bump
    )]
    pub offer_state: Box<Account<'info, OfferState>>,
    /// CHECK: the lender's epoch account, which may not exist yet. Its address is checked.
    pub epoch: UncheckedAccount<'info>,
    #[account(mut)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = old_loan.collateral_mint, token::authority = borrower)]
    pub borrower_collateral: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = new_asset_mint, token::authority = lender)]
    pub lender_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = old_loan.asset_mint, token::authority = borrower)]
    pub borrower_old_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = new_asset_mint, token::authority = borrower)]
    pub borrower_new_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"pool", old_loan.asset_mint.as_ref()], bump)]
    pub old_pool: Box<Account<'info, TokenAccount>>,
    #[account(mut, seeds = [b"fees", new_asset_mint.key().as_ref()], bump)]
    pub fee_vault: Box<Account<'info, TokenAccount>>,
    pub borrower_fee_token: Option<Account<'info, TokenAccount>>,
    #[account(init, payer = borrower, seeds = [b"note", (config.loan_count + 1).to_le_bytes().as_ref()], bump, mint::decimals = 0, mint::authority = escrow)]
    pub note_mint: Box<Account<'info, Mint>>,
    #[account(init_if_needed, payer = borrower, associated_token::mint = note_mint, associated_token::authority = lender)]
    pub lender_note: Box<Account<'info, TokenAccount>>,
    /// CHECK: the instructions sysvar, read to find the signature check
    #[account(address = INSTRUCTIONS_ID)]
    pub instructions: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ListNote<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    pub note_mint: Box<Account<'info, Mint>>,
    pub asset_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = note_mint, token::authority = seller, constraint = seller_note.amount == 1 @ LienError::NotHolder)]
    pub seller_note: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = seller, space = 8 + Listing::INIT_SPACE, seeds = [b"listing", note_mint.key().as_ref()], bump)]
    pub listing: Box<Account<'info, Listing>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UnlistNote<'info> {
    #[account(mut)]
    pub seller: Signer<'info>,
    #[account(mut, close = seller, seeds = [b"listing", listing.note_mint.as_ref()], bump = listing.bump, has_one = seller @ LienError::NotHolder)]
    pub listing: Box<Account<'info, Listing>>,
    #[account(mut, token::mint = listing.note_mint, token::authority = seller)]
    pub seller_note: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct BuyNote<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    /// CHECK: the seller, who receives the listing account's rent. Checked against the listing.
    #[account(mut)]
    pub seller: UncheckedAccount<'info>,
    #[account(mut, close = seller, seeds = [b"listing", note_mint.key().as_ref()], bump = listing.bump, has_one = seller @ LienError::NotListed, has_one = note_mint)]
    pub listing: Box<Account<'info, Listing>>,
    pub note_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = note_mint, token::authority = seller, constraint = seller_note.amount == 1 @ LienError::NotListed)]
    pub seller_note: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = buyer, associated_token::mint = note_mint, associated_token::authority = buyer)]
    pub buyer_note: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = listing.asset_mint, token::authority = buyer)]
    pub buyer_asset: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = listing.asset_mint, token::authority = seller)]
    pub seller_asset: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SweepFees<'info> {
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    /// CHECK: escrow authority
    #[account(seeds = [b"escrow"], bump = config.escrow_bump)]
    pub escrow: UncheckedAccount<'info>,
    #[account(mut, seeds = [b"fees", fee_vault.mint.as_ref()], bump)]
    pub fee_vault: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = fee_vault.mint, constraint = recipient_account.owner == config.fee_recipient @ LienError::NotAdmin)]
    pub recipient_account: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct SetPaused<'info> {
    pub signer: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin @ LienError::NotAdmin)]
    pub config: Box<Account<'info, Config>>,
}

// ---------------------------------------------------------------------- events

#[event]
pub struct RequestOpened {
    pub id: u64,
    pub borrower: Pubkey,
    pub collateral_mint: Pubkey,
    pub asset_mint: Pubkey,
    pub collateral_amount: u64,
    pub principal: u64,
    pub buyback: u64,
    pub duration: i64,
    pub expiry: i64,
}
#[event]
pub struct RequestCancelled {
    pub id: u64,
}
#[event]
pub struct LoanStarted {
    pub id: u64,
    pub borrower: Pubkey,
    pub lender: Pubkey,
    pub collateral_mint: Pubkey,
    pub asset_mint: Pubkey,
    pub collateral_amount: u64,
    pub principal: u64,
    pub buyback: u64,
    pub deadline: i64,
    pub fee: u64,
    pub request_id: u64,
    pub offer: [u8; 32],
}
#[event]
pub struct Repaid {
    pub id: u64,
    pub payer: Pubkey,
}
#[event]
pub struct Claimed {
    pub id: u64,
    pub holder: Pubkey,
    pub seized: bool,
}
#[event]
pub struct Refinanced {
    pub old_id: u64,
    pub new_id: u64,
}
#[event]
pub struct OfferCancelled {
    pub lender: Pubkey,
    pub offer: [u8; 32],
}
#[event]
pub struct EpochBumped {
    pub lender: Pubkey,
    pub epoch: u64,
}
#[event]
pub struct NoteListed {
    pub note_mint: Pubkey,
    pub seller: Pubkey,
    pub asset_mint: Pubkey,
    pub price: u64,
}
#[event]
pub struct NoteUnlisted {
    pub note_mint: Pubkey,
}
#[event]
pub struct NoteSold {
    pub note_mint: Pubkey,
    pub seller: Pubkey,
    pub buyer: Pubkey,
    pub asset_mint: Pubkey,
    pub price: u64,
}
#[event]
pub struct FeesSwept {
    pub asset_mint: Pubkey,
    pub amount: u64,
}
#[event]
pub struct PausedSet {
    pub paused: bool,
}
#[event]
pub struct ChangeAnnounced {
    pub kind: u8,
    pub key: Pubkey,
    pub amount: u64,
    pub eta: i64,
}
#[event]
pub struct ChangeCancelled {}
#[event]
pub struct ChangeExecuted {
    pub kind: u8,
    pub key: Pubkey,
    pub amount: u64,
}

// ---------------------------------------------------------------------- errors

#[error_code]
pub enum LienError {
    #[msg("Only the admin can do this.")]
    NotAdmin,
    #[msg("Only the guardian or the admin can do this.")]
    NotGuardian,
    #[msg("New loans are paused. Repaying, collecting and refinancing still work.")]
    Paused,
    #[msg("Loans are paid in USDC or SOL, and the collateral must be a different token.")]
    BadAsset,
    #[msg("The buyback must be at least the amount borrowed, and no amount can be zero.")]
    BadTerms,
    #[msg("The term is outside the allowed range.")]
    BadDuration,
    #[msg("This has expired.")]
    Expired,
    #[msg("This request is no longer open.")]
    NotOpen,
    #[msg("Only the borrower can do this.")]
    NotBorrower,
    #[msg("Only the wallet holding the loan note can do this.")]
    NotHolder,
    #[msg("This loan is no longer active.")]
    NotActive,
    #[msg("The deadline has passed.")]
    PastDeadline,
    #[msg("There is nothing to collect yet.")]
    NothingToClaim,
    #[msg("The lender withdrew this offer.")]
    WrongEpoch,
    #[msg("The lender withdrew this offer.")]
    OfferCancelled,
    #[msg("The offer's signature does not match its terms.")]
    BadSignature,
    #[msg("That is below the smallest amount this offer lends.")]
    FillTooSmall,
    #[msg("That is more than this offer has left.")]
    FillTooLarge,
    #[msg("The listing changed. Check the price again.")]
    ListingChanged,
    #[msg("This note is not for sale.")]
    NotListed,
    #[msg("That admin change is not valid.")]
    BadChange,
    #[msg("The announced change is still waiting.")]
    TooEarly,
    #[msg("Only the wallet that deployed the program can set it up.")]
    NotDeployer,
}
