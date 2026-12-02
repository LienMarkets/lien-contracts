# Security notes

This file records what was checked and how, so a reader can repeat it.

## Tests

- `test/LienDesk.t.sol`: unit and fuzz tests for requests, offers, repay, collect, refinance, fees, admin, the note and the note market.
- `test/Invariant.t.sol`: a handler drives the desk with random sequences of every action from several wallets (128 runs of 128 calls). After every call these hold:
  - for each token, the desk's balance equals `escrowed + feesAccrued`, and no native HYPE is left in the desk,
  - `escrowed` equals books kept independently by the test,
  - `escrowed` equals the sum of open requests and live loans, position by position,
  - a note exists exactly while its loan still has something to collect.
- `test/Fork.t.sol`: full loans with the real USDC, wrapped HYPE, UPUMP, UFART, PENGU and PURR contracts on a HyperEVM fork.
- `test/ForkVet.t.sol`: every token the site lists on Elysium, HyperEVM and Robinhood Chain, taken through a repaid loan and a forfeited loan on a fork of its chain, with exact balances checked at each step.
- A mainnet test on each chain right after deployment, with small real amounts. The reports are in `docs/minitest/`.

## Properties the tests pin down

- A borrower always gets the collateral back by repaying on time, whatever the lender does. Repayment never transfers to the lender, so a lender on a token blocklist cannot block it.
- Only the note holder collects, and only once. A note that changes hands carries the claim with it.
- Pause blocks `openRequest`, `fund` and `accept` and nothing else.
- The fee waiver token is read with a gas cap and a bounded copy of the answer. A token that reverts, loops or returns nothing counts as zero.
- A signed offer cannot be filled past its amount, after expiry, after withdrawal, by the wrong taker, with any changed term, or on another deployment (the EIP-712 domain binds chain and contract).
- Partial fills round collateral and buyback up, never by more than one unit.
- Tokens that take a cut on transfer are refused as collateral.
- Reentrancy from a collateral token's transfer hook is refused by the guard on every state-changing function.

## Static analysis (Slither)

No high or medium finding that survives review. The reported items and why each is intended:

| Finding | Where | Why it is intended |
| --- | --- | --- |
| `transferFrom` with a `from` that is not the caller | `accept`, `refinance`, market `buy` | The lender's funds move only on the lender's own EIP-712 signature, checked first. The note moves only on the seller's listing and approval. |
| Sends native HYPE to an address | `_payOut`, `_pullAsset` | Payouts to the party the loan names, and wrapping into the fixed wrapped HYPE contract. |
| State written after an external call | `fund`, `repay`, `refinance` | The calls are to the fixed wrapped HYPE contract and the desk's own note. Every entry point holds the reentrancy guard. |
| Gas-limited calls with returned data | note `_symbol`, `_decimals` | View-only rendering of a note. It cannot affect funds. The desk's own read of the fee token copies at most 32 bytes. |
| Timestamp comparisons | deadlines and expiries | Loan terms are days long. |
| Missing zero checks | guardian, fee token | Zero is a valid setting for both: no guardian, no waiver. |

## Trust that remains

- The loan assets (USDC and wrapped HYPE on Elysium and on HyperEVM, USDG and wrapped ETH on Robinhood Chain) and any collateral token are other people's contracts. A token whose issuer can pause or freeze it, such as a stock token, cannot be moved by the desk while it is paused. A collateral token that misbehaves can harm the loans that use it and nothing else.
- The chains themselves (Elysium, HyperEVM, Robinhood Chain), and for Unit, LayerZero and other bridged tokens the bridges behind them. On Elysium that includes its own bridge from HyperEVM, whose owner can upgrade the tokens it brought over (USDC, kHYPE, KNTQ).
- The timelock owner can change the fee wallet, the waiver token and the guardian after the delay. None of these reaches escrow.
