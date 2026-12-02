# Lien

[![tests](https://github.com/LienMarkets/lien-contracts/actions/workflows/contracts.yml/badge.svg)](https://github.com/LienMarkets/lien-contracts/actions/workflows/contracts.yml)
[![Solana build](https://github.com/LienMarkets/lien-contracts/actions/workflows/solana.yml/badge.svg)](https://github.com/LienMarkets/lien-contracts/actions/workflows/solana.yml)
[![Sourcify: exact match](https://img.shields.io/badge/Sourcify-exact%20match-2ea44f)](https://repo.sourcify.dev/99901/0x6D27d50992589056D98acEf39E403Aa09fD95606)
[![Solana: verified build](https://img.shields.io/badge/Solana-verified%20build-2ea44f)](https://verify.osec.io/status/HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf)
[![License](https://img.shields.io/github/license/LienMarkets/lien-contracts)](LICENSE)

**Borrow against your memecoins without ever being liquidated.** Lien is a pawn desk: you lock your coins, a lender pays you dollars or the chain's native coin, and you buy the coins back at a fixed price by a fixed date. Nothing reads a price, so no wick, no oracle and no keeper can take your coins early. Miss the date and the lender keeps them. That is the whole deal.

Live on Elysium, HyperEVM, Solana and Robinhood Chain.

**[lienmarkets.xyz](https://lienmarkets.xyz)** | [Escrow, live balances](https://lienmarkets.xyz/escrow) | [Docs](https://lienmarkets.xyz/docs) | [Backup app on IPFS](https://bafybeihrkrtksfiuznjb2ubg65rof7mvb3lzurtoc77uqsdra73mj24eg4.ipfs.inbrowser.link/)

## The loan lifecycle

```mermaid
flowchart LR
    A["Borrower locks coins<br/>and names a buyback and a term"] --> B{"A lender funds it<br/>or the borrower accepts<br/>a signed offer"}
    A -. "cancel any time before funding" .-> R["Coins go back<br/>to the borrower"]
    B --> C["Loan runs<br/>borrower has the money<br/>lender holds the note"]
    C -- "repaid by the deadline" --> D["Coins back to the borrower<br/>note holder claims the buyback"]
    C -- "deadline passes unpaid" --> E["Note holder claims the coins"]
    C -- "refinance with a new offer" --> C
```

The note is a token. Whoever holds it collects, so a lender can sell a running loan at any time.

## Why you can trust it

- **No admin key on escrow.** There is no function that moves, lends out or withdraws collateral or repayments, so nobody can touch them, the owner and the guardian included. Everything the desk holds for users is counted in `escrowed[token]`, and the [escrow page](https://lienmarkets.xyz/escrow) shows those balances read live from each chain.
- **A 24 hour timelock on every admin change.** The desk's admin is OpenZeppelin's `TimelockController`, fixed at deployment. The only things it can change are the fee wallet, the fee waiver and the guardian, and each change waits a full day in public first. The fee rate, the terms and the loan assets are constants. On Solana every admin change waits the same 24 hours on chain.
- **Repayment can never be paused.** The guardian can pause new loans. `repay`, `claim`, `refinance`, cancelling and fee sweeps never check the pause flag.
- **No upgrades, ever.** No proxy and no self-destruct on the EVM contracts. The Solana program's upgrade authority was removed after its build was verified, so nobody can change it, the deployer included.
- **Verified source everywhere.** All twelve EVM contracts are an exact match on Sourcify. The Solana program is a reproducible build whose hash an [independent verifier](https://verify.osec.io/status/HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf) matched to the program on chain.
- **Works without the site.** A copy of the app with no server and no login service is [pinned on IPFS](https://bafybeihrkrtksfiuznjb2ubg65rof7mvb3lzurtoc77uqsdra73mj24eg4.ipfs.inbrowser.link/). It talks straight to the chains, so loans can be repaid and collected even if lienmarkets.xyz is gone.

## Deployed addresses

The EVM contracts have the same addresses on all three chains because the same deployer sent the same four deployments in the same order. They are separate contracts with separate state, and a signed offer names its chain, so it cannot be used on another one.

| Contract | Address | Elysium (99901) | HyperEVM (999) | Robinhood Chain (4663) |
| --- | --- | --- | --- | --- |
| LienDesk | `0x6D27d50992589056D98acEf39E403Aa09fD95606` | [explorer](https://elysium.kinetiq.xyz/address/0x6D27d50992589056D98acEf39E403Aa09fD95606) / [Sourcify](https://repo.sourcify.dev/99901/0x6D27d50992589056D98acEf39E403Aa09fD95606) | [explorer](https://hyperevmscan.io/address/0x6D27d50992589056D98acEf39E403Aa09fD95606) / [Sourcify](https://repo.sourcify.dev/999/0x6D27d50992589056D98acEf39E403Aa09fD95606) | [explorer](https://robinhoodchain.blockscout.com/address/0x6D27d50992589056D98acEf39E403Aa09fD95606) / [Sourcify](https://repo.sourcify.dev/4663/0x6D27d50992589056D98acEf39E403Aa09fD95606) |
| LienNote | `0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586` | [explorer](https://elysium.kinetiq.xyz/address/0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586) / [Sourcify](https://repo.sourcify.dev/99901/0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586) | [explorer](https://hyperevmscan.io/address/0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586) / [Sourcify](https://repo.sourcify.dev/999/0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586) | [explorer](https://robinhoodchain.blockscout.com/address/0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586) / [Sourcify](https://repo.sourcify.dev/4663/0xE8e47E9362AAF926eA384F88e34aC3F6281Eb586) |
| LienNoteMarket | `0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC` | [explorer](https://elysium.kinetiq.xyz/address/0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC) / [Sourcify](https://repo.sourcify.dev/99901/0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC) | [explorer](https://hyperevmscan.io/address/0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC) / [Sourcify](https://repo.sourcify.dev/999/0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC) | [explorer](https://robinhoodchain.blockscout.com/address/0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC) / [Sourcify](https://repo.sourcify.dev/4663/0x11F7369A98538D92bc9659B63D8AE24dC1bA18dC) |
| TimelockController | `0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9` | [explorer](https://elysium.kinetiq.xyz/address/0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9) / [Sourcify](https://repo.sourcify.dev/99901/0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9) | [explorer](https://hyperevmscan.io/address/0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9) / [Sourcify](https://repo.sourcify.dev/999/0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9) | [explorer](https://robinhoodchain.blockscout.com/address/0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9) / [Sourcify](https://repo.sourcify.dev/4663/0x1ebfE8774fc4B2fBeC8454101a8e5574dF825ae9) |

| Chain | Deployed from block | Dollar token | Wrapped native coin | Record |
| --- | --- | --- | --- | --- |
| Elysium | 15428072 | USDC `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` | WHYPE `0xbA876237B0F021A6c6D852d6c26E107997cC5E81` | [`deployments/elysium.json`](deployments/elysium.json) |
| HyperEVM | 52753583 | USDC `0xb88339CB7199b77E23DB6E890353E22632Ba630f` | WHYPE `0x5555555555555555555555555555555555555555` | [`deployments/hyperevm.json`](deployments/hyperevm.json) |
| Robinhood Chain | 127627636 | USDG `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` | WETH `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | [`deployments/robinhood.json`](deployments/robinhood.json) |

### Solana

| | Address | Links |
| --- | --- | --- |
| Program | `HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf` | [Solscan](https://solscan.io/account/HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf) / [verified build](https://verify.osec.io/status/HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf) |
| Upgrade authority | none, removed after verification | |

Source, tests and the full deployment record are in [`solana/`](solana/README.md).

Each chain was tested with real funds right after deployment. The reports are in [`docs/minitest/`](docs/minitest) and [`solana/docs/minitest/`](solana/docs/minitest).

## How it works

Lien is the same pawn desk on every chain. A borrower locks tokens and names a buyback price and a deadline. A lender funds the loan in the chain's dollar token or its native coin (USDC or HYPE on Elysium and on HyperEVM, USDG or ETH on Robinhood Chain, USDC or SOL on Solana). The borrower repays the buyback by the deadline and takes the tokens back, or the holder of the loan note keeps the tokens. There is no oracle, no margin call and no liquidation. The contracts never read a price.

### Contracts

| Contract | What it does |
| --- | --- |
| `LienDesk` | Holds collateral and repayments, starts loans, takes repayments, pays out. Not upgradeable. |
| `LienNote` | One ERC-721 token per loan, held by the lender. Whoever holds it collects. Its picture and data are built onchain from the loan. |
| `LienNoteMarket` | A fixed-price sale of a note. It never holds a note or any money, has no admin and takes no fee. |
| `TimelockController` | OpenZeppelin's timelock, unchanged. It is the desk's admin. |

### How a loan runs

1. **Borrower request.** `openRequest` locks the collateral and states the amount wanted, the buyback, the term (1 to 90 days, counted from funding) and an optional last moment for funding. `cancelRequest` returns the collateral any time before a lender funds.
2. **Funding.** `fund` pays the amount (USDC by approval, HYPE as value or as wrapped HYPE). The borrower receives it less the fee and the lender receives the note.
3. **Lender offer.** A lender can instead sign an `Offer` off chain (EIP-712). It states the collateral token, the most they will lend, the collateral and buyback for that full amount, the smallest fill, the term and an expiry. A borrower calls `accept` with the offer, the signature and how much to borrow. A fill takes the same ratio of collateral and buyback as the full offer, rounded up. An offer can name one `taker`, which makes it private to that borrower. Nothing about an offer is onchain until it is accepted. `cancelOffer(hash)` withdraws one offer and reveals only its hash. `cancelAllOffers` withdraws every offer signed so far.
4. **Repay.** Anyone may `repay` a loan up to and including its deadline. The collateral goes to the borrower. The buyback stays in the desk for the note holder, so a lender who cannot receive a transfer can never block a repayment.
5. **Collect.** The note holder calls `claim`. If the loan was repaid they receive the buyback. If the deadline passed without repayment they receive the collateral. The note is burned.
6. **Refinance.** Before the deadline the borrower can call `refinance` with a new lender's signed offer. The old buyback is set aside for the old note holder, the collateral stays in escrow and a new loan starts. The borrower pays any shortfall and receives any surplus, and tops up or gets back collateral if the new offer asks for a different amount.

### Fee

0.5% of the amount borrowed (`FEE_BPS = 50`, a constant), taken when a loan is funded or refinanced. Nothing is charged on repayment, on collecting or on a note sale. Fees are counted apart from escrow in `feesAccrued` and sent to the fee wallet by `sweepFees`, which anyone may call.

The admin can name a token whose holders borrow without the fee, and the amount they must hold. The desk reads the borrower's balance at the moment of funding. A token that fails, reverts or burns gas on that read simply counts as zero, so it can never block a loan.

### What the admin can and cannot do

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

### Accounting you can check

For every token the desk keeps `escrowed[token]`: everything it holds for users, which is collateral in open requests and active loans plus buybacks waiting for a note holder. The invariant, tested with random action sequences, is:

```
token.balanceOf(desk) == escrowed[token] + feesAccrued[token]
escrowed[token]      == sum over open requests and live loans
```

Tokens sent to the desk by mistake are not part of either number and cannot be withdrawn by anyone.

### Tokens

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


## Known limits

- The deadline is exact. A borrower who is one second late loses the collateral, and there is no grace period.
- The fee waiver looks at the balance at the moment of funding. Someone can hold the token only for that moment. The waiver is a discount, not a security boundary.
- A lender's signed offer can only be filled while the lender's wallet holds the asset and has approved the desk. A fill that cannot be paid simply reverts.
- Prices, loan-to-value and safe sizes shown by any front end are that front end's opinion. The contracts enforce only the terms the two sides agreed.
