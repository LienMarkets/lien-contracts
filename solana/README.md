# Lien on Solana

The same pawn desk as the EVM contracts in this repository, written as one native Solana program with Anchor. A borrower locks tokens and names a buyback price and a deadline. A lender funds the loan in USDC or SOL. The borrower repays the buyback by the deadline and takes the tokens back, or the holder of the loan note keeps the tokens.

There is no oracle, no margin call and no liquidation. The program never reads a price.

Program address: `HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf`

## Deployment (Solana mainnet)

| | |
| --- | --- |
| Program | `HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf` |
| Upgrade authority | none, removed after verification |
| Admin and guardian | `4LNqNFeTHbYAvdvP33HZCieRPGwabBUf2YVHHDfBkKG8` |
| Fee wallet | `9vcxEUGYRik5ruDSxi3AN7ub8Qxf2W6GsNy8PuWgNk8r` |
| Lookup table used by transactions | `35p2q899iU2xqTHAdtGmdB4tRh5eohKGMFQPMsB12okZ` |
| Terms | 1 to 90 days, admin changes wait 24 hours |

Deployed in slot 476321218 from the file the workflow built at commit `fd456fd08319477f0b6ab55ee44620be667e8865`. Its hash, `d77584971e1f9a9733d865a235c6ae80834eac417455329e4e4f8a765718246f`, matches the program on chain, and the match is recorded by an independent verifier at https://verify.osec.io/status/HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf. The upgrade authority was then removed, so the program can no longer be changed by anyone, the deployer included.

`deployments/mainnet.json` holds the same data. `docs/minitest/` holds the report of the test that was run on the live program with real funds right after setup. The paths that need time to pass (a pause, a missed deadline, a timelocked change) were run first on a short-lived copy of the program on mainnet, built from the same code under a second address and closed afterwards.

## How a loan runs

1. **Request.** The borrower calls `open_request` with the collateral, the amount wanted, the buyback and the term. The collateral moves into a vault that only the program can sign for. An unfunded request can be cancelled at any time with `cancel_request`, which returns the collateral.
2. **Fund.** Any lender calls `fund`. The borrower receives the amount less the fee, and the lender receives the loan note.
3. **Repay.** Anyone can call `repay` up to and including the deadline. The buyback goes into the program's pool for the note holder and the collateral goes back to the borrower.
4. **Collect.** The note holder calls `claim_repaid` to take the buyback, or `claim_collateral` after a deadline that passed unpaid to take the collateral.

`refinance` moves a running loan into a new lender's signed offer in one transaction: the old lender is paid in full and the collateral never leaves the program.

## Signed offers

A lender can make a standing offer without sending a transaction. The offer is a message signed with the lender's wallet: the text `Lien offer ` followed by the hex of a hash over the program address, the lender, an optional single taker, the two tokens and every term. A borrower accepts with `accept`, which must travel in the same transaction as an Ed25519 signature check of that exact message by that lender. The program reads the check from the transaction and refuses anything that does not match.

The lender's money stays in the lender's wallet until a borrower accepts. The lender gives the program's escrow address permission to move up to a chosen amount of USDC or wrapped SOL (a token delegate approval), and can take that permission away at any time. Offers can be filled in part, down to a minimum the lender sets. `cancel_offer` withdraws one offer and `cancel_all_offers` withdraws every offer the lender has signed so far.

## The note

Each loan has a note: a token with no decimals and a supply of exactly one, minted to the lender when the loan starts. Nobody can mint a second one. Whoever holds the note collects on the loan, so sending the token to another wallet hands the loan over. `list_note`, `unlist_note` and `buy_note` let a holder sell a note for USDC or SOL; the note stays in the seller's wallet until the moment it is bought.

## Fee

0.5% of the amount borrowed, taken when a loan is funded. The rate is a constant in the code. Fees collect in two fee vaults and `sweep_fees`, which anyone can call, sends them to the fee wallet and nowhere else. A fee waiver token can be set through the timelock: a borrower who holds at least the set amount pays no fee.

## What the admin can and cannot do

- The guardian or the admin can pause new loans with `set_paused`. A pause stops `open_request`, `fund` and `accept`. Repaying, collecting, cancelling a request, refinancing and withdrawing offers are never paused.
- The admin can change four settings: the fee wallet, the fee waiver token and amount, the guardian, and the admin itself. Each change is announced on chain with `announce_change`, waits out the delay set at setup, and only then can be carried out with `execute_change`. One change can wait at a time, and the admin can cancel it.
- Nothing lets the admin, the guardian or anyone else move collateral, repayments or the fee rate. Vaults and pools belong to a program address that has no key.
- The one-time setup (`initialize`) can only be run by the wallet that controls the program's deployment, so nobody can run it first with their own admin.

## Tokens

Collateral is any token of the classic SPL Token program other than the loan asset. Tokens of the Token-2022 program are not accepted. Loan assets are USDC and wrapped SOL, fixed at setup. A token whose issuer can freeze accounts can be frozen inside a vault by that issuer; the launch list on the site has only tokens with no freeze authority and no mint authority.

## Build and test

```
anchor build                       # builds target/deploy/lien.so and the IDL
npm ci
npm test                           # 30 tests in an in-process Solana VM
```

The tests cover requests, repayment and collection, signed offers with partial fills, refinancing, note sales, fees, the pause, the timelocked changes, the setup guard, and a run of 160 random steps that checks after every step that each vault, pool and fee vault holds exactly what the program's books say.

`scripts/devnet.ts` walks every path with real transactions against a local validator, with the program really deployed. `scripts/deploy.sh`, `scripts/setup.ts` and `scripts/mainnet-test.ts` are the deployment and the small mainnet test. Keys are read from the operator's own machine at run time; none are in this repository.

Without Anchor installed, `idl/lien.json` is the interface the client needs: copy it to `target/idl/lien.json`.

## Reproducible build

The workflow in `.github/workflows/solana.yml` builds the program in the pinned container of `solana-verify`, prints the hash of the result and runs the tests against that exact file. The file it produced is the one that is deployed, so anyone can rebuild this repository and compare the hash with the program on chain. The build container is chosen by `[workspace.metadata.cli]` in `Cargo.toml`, so run the build from inside `solana/`:

```
solana-verify build --library-name lien          # run inside solana/
solana-verify get-executable-hash target/deploy/lien.so
solana-verify get-program-hash -u mainnet-beta HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf
```

## Known limits

- The deadline is exact. A borrower who is one second late loses the collateral, and there is no grace period.
- The fee waiver looks at the balance at the moment of funding. It is a discount, not a security boundary.
- A signed offer can only be filled while the lender's wallet holds the asset and the program's permission to move it is large enough. A fill that cannot be paid fails and changes nothing.
- SOL loans are paid in wrapped SOL. A front end wraps and unwraps it inside the same transaction.
- Prices, loan-to-value and safe sizes shown by any front end are that front end's opinion. The program enforces only the terms the two sides agreed.
