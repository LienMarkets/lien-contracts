# Lien contracts

Lien is a pawn desk for memecoins. The same contracts run on Elysium, HyperEVM and Robinhood Chain, each chain with its own deployment, its own timelock and its own escrow. A borrower locks tokens and names a buyback price and a deadline. A lender funds the loan in the chain's dollar token or its native coin (USDC or HYPE on Elysium and on HyperEVM, USDG or ETH on Robinhood Chain). The borrower repays the buyback by the deadline and takes the tokens back, or the holder of the loan note keeps the tokens.

There is no oracle, no margin call and no liquidation. The contracts never read a price.

The Solana desk is a separate native program with the same rules. Its source, tests and notes are in [`solana/`](solana/README.md).

## Contracts

| Contract | What it does |
| --- | --- |
| `LienDesk` | Holds collateral and repayments, starts loans, takes repayments, pays out. Not upgradeable. |
| `LienNote` | One ERC-721 token per loan, held by the lender. Whoever holds it collects. Its picture and data are built onchain from the loan. |
| `LienNoteMarket` | A fixed-price sale of a note. It never holds a note or any money, has no admin and takes no fee. |
| `TimelockController` | OpenZeppelin's timelock, unchanged. It is the desk's admin. |

## How a loan runs

1. **Borrower request.** `openRequest` locks the collateral and states the amount wanted, the buyback, the term (1 to 90 days, counted from funding) and an optional last moment for funding. `cancelRequest` returns the collateral any time before a lender funds.
2. **Funding.** `fund` pays the amount (USDC by approval, HYPE as value or as wrapped HYPE). The borrower receives it less the fee and the lender receives the note.
3. **Lender offer.** A lender can instead sign an `Offer` off chain (EIP-712). It states the collateral token, the most they will lend, the collateral and buyback for that full amount, the smallest fill, the term and an expiry. A borrower calls `accept` with the offer, the signature and how much to borrow. A fill takes the same ratio of collateral and buyback as the full offer, rounded up. An offer can name one `taker`, which makes it private to that borrower. Nothing about an offer is onchain until it is accepted. `cancelOffer(hash)` withdraws one offer and reveals only its hash. `cancelAllOffers` withdraws every offer signed so far.
4. **Repay.** Anyone may `repay` a loan up to and including its deadline. The collateral goes to the borrower. The buyback stays in the desk for the note holder, so a lender who cannot receive a transfer can never block a repayment.
5. **Collect.** The note holder calls `claim`. If the loan was repaid they receive the buyback. If the deadline passed without repayment they receive the collateral. The note is burned.
6. **Refinance.** Before the deadline the borrower can call `refinance` with a new lender's signed offer. The old buyback is set aside for the old note holder, the collateral stays in escrow and a new loan starts. The borrower pays any shortfall and receives any surplus, and tops up or gets back collateral if the new offer asks for a different amount.

## Fee

0.5% of the amount borrowed (`FEE_BPS = 50`, a constant), taken when a loan is funded or refinanced. Nothing is charged on repayment, on collecting or on a note sale. Fees are counted apart from escrow in `feesAccrued` and sent to the fee wallet by `sweepFees`, which anyone may call.

The admin can name a token whose holders borrow without the fee, and the amount they must hold. The desk reads the borrower's balance at the moment of funding. A token that fails, reverts or burns gas on that read simply counts as zero, so it can never block a loan.

## What the admin can and cannot do

The desk's admin is the timelock, fixed at deployment (`admin` is immutable).

Through the timelock, after its delay, the owner can:

- set the wallet that receives swept fees,
- set or clear the fee waiver token and its minimum holding,
- set the guardian.

The guardian (and the timelock) can pause and unpause **new** business: `openRequest`, `fund` and `accept`.

Nobody can:

- move, lend out or withdraw collateral or repayments held by the desk (no such function exists),
- change the fee rate, the term limits or the loan assets (they are constants or immutables),
- upgrade or replace the desk, the note or the market (there is no proxy and no self-destruct),
- pause `repay`, `claim`, `refinance`, `cancelRequest`, `cancelOffer`, `cancelAllOffers` or `sweepFees` (they never check the pause flag),
- mint or burn a note outside the desk's own loan lifecycle.

## Accounting you can check

For every token the desk keeps `escrowed[token]`: everything it holds for users, which is collateral in open requests and active loans plus buybacks waiting for a note holder. The invariant, tested with random action sequences, is:

```
token.balanceOf(desk) == escrowed[token] + feesAccrued[token]
escrowed[token]      == sum over open requests and live loans
```

Tokens sent to the desk by mistake are not part of either number and cannot be withdrawn by anyone.

## Tokens

Collateral can be any standard ERC-20 other than the loan asset. The desk checks that the full amount arrives, so tokens that take a cut on transfer are refused. Rebasing tokens are not supported. A broken or malicious collateral token can only affect loans that use it, because every token is accounted for separately.

Loan assets are a dollar token and the wrapped native coin, fixed at deployment: USDC and wrapped HYPE on Elysium and on HyperEVM, USDG and wrapped ETH on Robinhood Chain. The native coin is wrapped on the way in. On the way out the desk tries the native coin when asked and falls back to the wrapped form if the receiver does not take it. In the source the two are named `usdc` and `whype` on every chain.

Some tokens can be paused or frozen by their issuer, for example the stock tokens on Robinhood Chain. The desk cannot move such a token while its issuer has it paused, so a repayment or a collection that pays it out waits until the issuer lifts the pause.

## Build and test

```
forge build
forge test                                             # unit, fuzz and invariant tests
HYPEREVM_RPC_URL=https://rpc.hyperliquid.xyz/evm \
  forge test --match-contract ForkTest                 # the real tokens on a fork
```

`test/ForkVet.t.sol` takes any list of tokens on any chain through a full loan on a fork, once repaid and once left to pass its deadline, and checks the balances to the last unit. Every token the site lists was put through it first:

```
VET_RPC_URL=https://rpc.mainnet.chain.robinhood.com \
VET_STABLE=0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168 \
VET_WRAPPED=0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73 \
VET_TOKENS=0x0b7c6C138dc75622f4200D157b13FB93E6bD94fA \
  forge test --match-contract ForkVetTest -vv
```

`script/Deploy.s.sol` deploys the timelock, the note, the desk and the market in that order. The note is given the desk's address before the desk exists, so the two point at each other without any setter. The desk is larger than a standard 3M gas HyperEVM block allows for a deployment, so it is deployed in a large block.

## Deployment (HyperEVM, chain 999)

| Contract | Address |
| --- | --- |
| LienDesk | `0x6D27d50992589056D98acEf39E403Aa09fD95606` |
| LienNote | `0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586` |
| LienNoteMarket | `0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC` |
| TimelockController (24 hour delay) | `0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9` |

Deployed at block 52753583. All four are an exact match on Sourcify. `deployments/hyperevm.json` holds the same data, and `docs/minitest/` holds the report of the mainnet test that was run right after deployment.

## Deployment (Robinhood Chain, chain 4663)

| Contract | Address |
| --- | --- |
| LienDesk | `0x6D27d50992589056D98acEf39E403Aa09fD95606` |
| LienNote | `0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586` |
| LienNoteMarket | `0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC` |
| TimelockController (24 hour delay) | `0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9` |

The addresses are the same as on HyperEVM because the same deployer sent the same four deployments in the same order. They are separate contracts with separate state: a loan, a note or an admin change on one chain does not exist on the other, and a signed offer names its chain, so it cannot be used on the other one.

Deployed at block 127627636, with USDG as the dollar token and wrapped ETH as the wrapped native coin. All four are an exact match on Sourcify. `deployments/robinhood.json` holds the same data, and `docs/minitest/` holds the report of the mainnet test that was run right after deployment.

## Deployment (Elysium, chain 99901)

| Contract | Address |
| --- | --- |
| LienDesk | `0x6D27d50992589056D98acEf39E403Aa09fD95606` |
| LienNote | `0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586` |
| LienNoteMarket | `0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC` |
| TimelockController (24 hour delay) | `0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9` |

The addresses are again the same as on the other two chains, for the same reason, and they are again separate contracts with separate state.

Deployed from block 15428072, with Elysium's USDC (`0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`) as the dollar token and wrapped HYPE (`0xbA876237B0F021A6c6D852d6c26E107997cC5E81`) as the wrapped native coin. All four are an exact match on Sourcify. `deployments/elysium.json` holds the same data, and `docs/minitest/` holds the report of the mainnet test that was run right after deployment.

## Known limits

- The deadline is exact. A borrower who is one second late loses the collateral, and there is no grace period.
- The fee waiver looks at the balance at the moment of funding. Someone can hold the token only for that moment. The waiver is a discount, not a security boundary.
- A lender's signed offer can only be filled while the lender's wallet holds the asset and has approved the desk. A fill that cannot be paid simply reverts.
- Prices, loan-to-value and safe sizes shown by any front end are that front end's opinion. The contracts enforce only the terms the two sides agreed.
