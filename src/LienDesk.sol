// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

interface IWrappedNative is IERC20 {
    function deposit() external payable;
    function withdraw(uint256 amount) external;
}

interface ILienNote {
    function desk() external view returns (address);
    function ownerOf(uint256 id) external view returns (address);
    function mint(address to, uint256 id) external;
    function burn(uint256 id) external;
}

/// @title Lien Desk
/// @notice Fixed-term pawn loans against any standard ERC-20. A borrower locks tokens and names
///         a buyback price and a term. A lender funds the loan in USDC or HYPE. The borrower
///         repays the buyback by the deadline and takes the tokens back, or the holder of the
///         loan note keeps the tokens.
/// @dev    There is no oracle, no margin call and no liquidation. There is no upgrade path and
///         no function through which the admin, the guardian or anyone else can move escrowed
///         collateral or loan funds. The admin (a timelock) can set the fee wallet, the fee
///         waiver token and the guardian. The guardian can pause new loans. Repay, claim,
///         refinance and cancel never check the pause flag.
contract LienDesk is EIP712, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    enum Status {
        None,
        Active, // funded, not repaid. Past the deadline it can only be claimed.
        Repaid, // buyback is held for the note holder
        Settled, // repaid and the buyback was collected
        Seized // not repaid in time, the note holder took the collateral
    }

    struct Request {
        address borrower;
        uint40 duration;
        uint40 expiry; // 0 = open until cancelled
        bool open;
        bool nativeOut; // pay the borrower in native HYPE when the asset is wrapped HYPE
        address collateral;
        address asset;
        uint256 collateralAmount;
        uint256 principal;
        uint256 buyback;
    }

    struct Loan {
        address borrower;
        uint40 start;
        uint40 deadline;
        Status status;
        address collateral;
        address asset;
        uint256 collateralAmount;
        uint256 principal;
        uint256 buyback;
    }

    /// @notice A lender's signed standing offer. It never touches the chain until a borrower
    ///         accepts it. It can be filled in parts: every fill uses the same ratio of
    ///         collateral, principal and buyback as the full offer.
    struct Offer {
        address lender;
        address taker; // zero = any borrower, otherwise only this borrower
        address collateral;
        address asset;
        uint256 collateralAmount; // collateral for the full principal
        uint256 principal; // most the lender will lend through this offer
        uint256 buyback; // repayment for the full principal
        uint256 minPrincipal; // smallest single fill
        uint40 duration; // loan term in seconds, counted from the fill
        uint40 expiry; // the offer cannot be filled after this time
        uint256 epoch; // must equal the lender's current epoch
        uint256 salt;
    }

    // ------------------------------------------------------------------ constants

    /// @notice Fee on the principal when a loan is funded, in basis points. It cannot change.
    uint256 public constant FEE_BPS = 50;
    uint256 private constant BPS = 10_000;

    bytes32 public constant OFFER_TYPEHASH = keccak256(
        "Offer(address lender,address taker,address collateral,address asset,uint256 collateralAmount,uint256 principal,uint256 buyback,uint256 minPrincipal,uint40 duration,uint40 expiry,uint256 epoch,uint256 salt)"
    );

    /// @notice The timelock. It can never be replaced.
    address public immutable admin;
    address public immutable usdc;
    address public immutable whype;
    ILienNote public immutable note;
    uint40 public immutable minDuration;
    uint40 public immutable maxDuration;

    // ------------------------------------------------------------------ storage

    address public guardian;
    bool public paused;
    address public feeRecipient;
    /// @notice Borrowers holding at least `feeFreeHold` of this token pay no fee. Zero = off.
    address public feeToken;
    uint256 public feeFreeHold;

    uint256 public requestCount;
    uint256 public loanCount;
    mapping(uint256 => Request) public requests;
    mapping(uint256 => Loan) public loans;

    /// @notice Per token, everything the desk holds for users: collateral in open requests and
    ///         in loans, and buybacks waiting for the note holder.
    mapping(address => uint256) public escrowed;
    /// @notice Per token, fees waiting to be sent to the fee wallet.
    mapping(address => uint256) public feesAccrued;

    mapping(address => uint256) public epoch;
    mapping(bytes32 => uint256) public filled;
    mapping(address => mapping(bytes32 => bool)) public cancelled;

    // ------------------------------------------------------------------ events

    event RequestOpened(
        uint256 indexed requestId,
        address indexed borrower,
        address indexed collateral,
        address asset,
        uint256 collateralAmount,
        uint256 principal,
        uint256 buyback,
        uint40 duration,
        uint40 expiry
    );
    event RequestCancelled(uint256 indexed requestId);
    event LoanStarted(
        uint256 indexed loanId,
        address indexed borrower,
        address indexed lender,
        address collateral,
        address asset,
        uint256 collateralAmount,
        uint256 principal,
        uint256 buyback,
        uint40 deadline,
        uint256 fee,
        uint256 requestId,
        bytes32 offerHash
    );
    event Repaid(uint256 indexed loanId, address indexed payer);
    event Claimed(uint256 indexed loanId, address indexed holder, address to, bool seized);
    event Refinanced(uint256 indexed oldLoanId, uint256 indexed newLoanId);
    event OfferCancelled(address indexed lender, bytes32 indexed offerHash);
    event EpochBumped(address indexed lender, uint256 epoch);
    event PausedSet(bool paused);
    event GuardianSet(address guardian);
    event FeeRecipientSet(address feeRecipient);
    event FeeTokenSet(address token, uint256 feeFreeHold);
    event FeesSwept(address indexed asset, address indexed to, uint256 amount);

    // ------------------------------------------------------------------ errors

    error NotAdmin();
    error NotGuardian();
    error Paused();
    error BadAsset();
    error BadTerms();
    error BadDuration();
    error Expired();
    error NotOpen();
    error NotBorrower();
    error NotHolder();
    error NotActive();
    error PastDeadline();
    error NothingToClaim();
    error WrongTaker();
    error WrongEpoch();
    error OfferIsCancelled();
    error BadSignature();
    error FillTooSmall();
    error FillTooLarge();
    error WrongValue();
    error InexactTransfer();
    error ZeroAddress();

    // ------------------------------------------------------------------ setup

    constructor(
        address admin_,
        address guardian_,
        address feeRecipient_,
        address usdc_,
        address whype_,
        address note_,
        uint40 minDuration_,
        uint40 maxDuration_
    ) EIP712("Lien Desk", "1") {
        if (
            admin_ == address(0) || feeRecipient_ == address(0) || usdc_ == address(0) || whype_ == address(0)
                || note_ == address(0)
        ) revert ZeroAddress();
        if (minDuration_ == 0 || maxDuration_ < minDuration_) revert BadDuration();
        if (ILienNote(note_).desk() != address(this)) revert ZeroAddress();
        admin = admin_;
        guardian = guardian_;
        feeRecipient = feeRecipient_;
        usdc = usdc_;
        whype = whype_;
        note = ILienNote(note_);
        minDuration = minDuration_;
        maxDuration = maxDuration_;
        emit GuardianSet(guardian_);
        emit FeeRecipientSet(feeRecipient_);
    }

    /// @dev Native HYPE only arrives here when wrapped HYPE is unwrapped for a payout.
    receive() external payable {
        if (msg.sender != whype) revert WrongValue();
    }

    modifier whenNotPaused() {
        if (paused) revert Paused();
        _;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAdmin();
        _;
    }

    // ------------------------------------------------------------------ borrower requests

    /// @notice Lock collateral and ask for a loan. Any lender can fund it as it stands.
    /// @param duration Term in seconds, counted from the moment a lender funds.
    /// @param expiry   Last moment a lender may fund, or 0 for no limit.
    /// @param nativeOut Receive native HYPE instead of wrapped HYPE (HYPE loans only).
    function openRequest(
        address collateral,
        uint256 collateralAmount,
        address asset,
        uint256 principal,
        uint256 buyback,
        uint40 duration,
        uint40 expiry,
        bool nativeOut
    ) external nonReentrant whenNotPaused returns (uint256 requestId) {
        _checkTerms(collateral, asset, collateralAmount, principal, buyback, duration);
        if (expiry != 0 && expiry <= block.timestamp) revert Expired();

        requestId = ++requestCount;
        requests[requestId] = Request({
            borrower: msg.sender,
            duration: duration,
            expiry: expiry,
            open: true,
            nativeOut: nativeOut,
            collateral: collateral,
            asset: asset,
            collateralAmount: collateralAmount,
            principal: principal,
            buyback: buyback
        });
        escrowed[collateral] += collateralAmount;
        _pullExact(collateral, msg.sender, collateralAmount);

        emit RequestOpened(
            requestId, msg.sender, collateral, asset, collateralAmount, principal, buyback, duration, expiry
        );
    }

    /// @notice Take the collateral of an unfunded request back. Works while paused.
    function cancelRequest(uint256 requestId) external nonReentrant {
        Request storage r = requests[requestId];
        if (!r.open) revert NotOpen();
        if (r.borrower != msg.sender) revert NotBorrower();
        r.open = false;
        escrowed[r.collateral] -= r.collateralAmount;
        IERC20(r.collateral).safeTransfer(msg.sender, r.collateralAmount);
        emit RequestCancelled(requestId);
    }

    /// @notice Fund an open request. Send native HYPE as value for a HYPE loan, or approve the
    ///         asset first. The caller receives the loan note.
    function fund(uint256 requestId) external payable nonReentrant whenNotPaused returns (uint256 loanId) {
        Request storage r = requests[requestId];
        if (!r.open) revert NotOpen();
        if (r.expiry != 0 && block.timestamp > r.expiry) revert Expired();
        r.open = false;

        _pullAsset(r.asset, msg.sender, r.principal);
        uint256 fee = _takeFee(r.borrower, r.asset, r.principal);
        loanId = _startLoan(
            _newLoan(r.borrower, r.collateral, r.asset, r.collateralAmount, r.principal, r.buyback, r.duration),
            msg.sender,
            fee,
            requestId,
            bytes32(0)
        );
        _payOut(r.asset, r.borrower, r.principal - fee, r.nativeOut);
    }

    // ------------------------------------------------------------------ lender offers

    /// @notice Accept a lender's signed offer, in full or in part.
    /// @param principalOut How much to borrow. The collateral and the buyback follow from the
    ///        offer's ratio, rounded up.
    function accept(Offer calldata offer, bytes calldata signature, uint256 principalOut, bool nativeOut)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 loanId)
    {
        (bytes32 offerHash, uint256 collateralIn, uint256 buybackDue) =
            _useOffer(offer, signature, principalOut, msg.sender);

        escrowed[offer.collateral] += collateralIn;
        _pullExact(offer.collateral, msg.sender, collateralIn);
        IERC20(offer.asset).safeTransferFrom(offer.lender, address(this), principalOut);

        uint256 fee = _takeFee(msg.sender, offer.asset, principalOut);
        loanId = _startFromOffer(offer, msg.sender, collateralIn, principalOut, buybackDue, fee, offerHash);
        _payOut(offer.asset, msg.sender, principalOut - fee, nativeOut);
    }

    /// @notice Withdraw one signed offer. Only its hash is shown onchain.
    function cancelOffer(bytes32 offerHash) external {
        cancelled[msg.sender][offerHash] = true;
        emit OfferCancelled(msg.sender, offerHash);
    }

    /// @notice Withdraw every offer the caller has signed so far.
    function cancelAllOffers() external {
        uint256 e = ++epoch[msg.sender];
        emit EpochBumped(msg.sender, e);
    }

    // ------------------------------------------------------------------ repay, claim, refinance

    /// @notice Pay the buyback of a loan by its deadline. Anyone may pay. The collateral goes
    ///         to the borrower and the buyback waits for the note holder. Never paused.
    function repay(uint256 loanId) external payable nonReentrant {
        Loan storage l = loans[loanId];
        if (l.status != Status.Active) revert NotActive();
        if (block.timestamp > l.deadline) revert PastDeadline();
        l.status = Status.Repaid;

        _pullAsset(l.asset, msg.sender, l.buyback);
        escrowed[l.asset] += l.buyback;
        escrowed[l.collateral] -= l.collateralAmount;
        IERC20(l.collateral).safeTransfer(l.borrower, l.collateralAmount);
        emit Repaid(loanId, msg.sender);
    }

    /// @notice The note holder collects: the buyback if the loan was repaid, or the collateral
    ///         if the deadline passed without repayment. The note is burned. Never paused.
    function claim(uint256 loanId, address to, bool nativeOut) external nonReentrant {
        if (to == address(0)) revert ZeroAddress();
        Loan storage l = loans[loanId];
        Status s = l.status;
        if (s != Status.Active && s != Status.Repaid) revert NothingToClaim();
        if (note.ownerOf(loanId) != msg.sender) revert NotHolder();

        if (s == Status.Repaid) {
            l.status = Status.Settled;
            escrowed[l.asset] -= l.buyback;
            note.burn(loanId);
            _payOut(l.asset, to, l.buyback, nativeOut);
            emit Claimed(loanId, msg.sender, to, false);
        } else {
            if (block.timestamp <= l.deadline) revert NothingToClaim();
            l.status = Status.Seized;
            escrowed[l.collateral] -= l.collateralAmount;
            note.burn(loanId);
            IERC20(l.collateral).safeTransfer(to, l.collateralAmount);
            emit Claimed(loanId, msg.sender, to, true);
        }
    }

    /// @notice Roll an active loan into a new lender's signed offer before the deadline.
    ///         The old buyback is set aside for the old note holder, the collateral stays in
    ///         escrow and a new loan starts. The borrower pays any shortfall and receives any
    ///         surplus. Never paused.
    /// @dev    Send native HYPE as value only to cover a shortfall owed in HYPE.
    function refinance(
        uint256 loanId,
        Offer calldata offer,
        bytes calldata signature,
        uint256 principalOut,
        bool nativeOut
    ) external payable nonReentrant returns (uint256 newLoanId) {
        _checkRollable(loanId, offer.collateral);
        (bytes32 offerHash, uint256 collateralIn, uint256 buybackDue) =
            _useOffer(offer, signature, principalOut, msg.sender);
        uint256 fee = _roll(loanId, offer, collateralIn, principalOut, nativeOut);
        emit Repaid(loanId, msg.sender);
        newLoanId = _startFromOffer(offer, msg.sender, collateralIn, principalOut, buybackDue, fee, offerHash);
        emit Refinanced(loanId, newLoanId);
    }

    function _checkRollable(uint256 loanId, address collateral) private view {
        Loan storage old = loans[loanId];
        if (old.status != Status.Active) revert NotActive();
        if (old.borrower != msg.sender) revert NotBorrower();
        if (block.timestamp > old.deadline) revert PastDeadline();
        if (collateral != old.collateral) revert BadTerms();
    }

    /// @dev Closes the old loan and moves the money of a refinance. Returns the fee taken.
    function _roll(uint256 loanId, Offer calldata offer, uint256 collateralIn, uint256 principalOut, bool nativeOut)
        private
        returns (uint256 fee)
    {
        Loan storage old = loans[loanId];
        // close the old loan: its buyback now waits for the old note holder
        old.status = Status.Repaid;
        address oldAsset = old.asset;
        uint256 oldBuyback = old.buyback;
        escrowed[oldAsset] += oldBuyback;
        _rollCollateral(offer.collateral, old.collateralAmount, collateralIn);

        // money: the new lender funds, the fee is taken, the old buyback is covered
        IERC20(offer.asset).safeTransferFrom(offer.lender, address(this), principalOut);
        fee = _takeFee(msg.sender, offer.asset, principalOut);
        _rollMoney(oldAsset, oldBuyback, offer.asset, principalOut - fee, nativeOut);
    }

    function _startFromOffer(
        Offer calldata offer,
        address borrower,
        uint256 collateralIn,
        uint256 principalOut,
        uint256 buybackDue,
        uint256 fee,
        bytes32 offerHash
    ) private returns (uint256) {
        return _startLoan(
            _newLoan(borrower, offer.collateral, offer.asset, collateralIn, principalOut, buybackDue, offer.duration),
            offer.lender,
            fee,
            0,
            offerHash
        );
    }

    /// @dev The collateral stays in escrow. The borrower tops up or gets the difference back.
    function _rollCollateral(address collateral, uint256 held, uint256 needed) private {
        if (needed > held) {
            escrowed[collateral] += needed - held;
            _pullExact(collateral, msg.sender, needed - held);
        } else if (needed < held) {
            escrowed[collateral] -= held - needed;
            IERC20(collateral).safeTransfer(msg.sender, held - needed);
        }
    }

    /// @dev `net` of the new asset is in hand. It covers the old buyback when the assets match;
    ///      the borrower pays what is missing or receives what is left over.
    function _rollMoney(address oldAsset, uint256 oldBuyback, address newAsset, uint256 net, bool nativeOut)
        private
    {
        if (newAsset == oldAsset) {
            if (net >= oldBuyback) {
                if (msg.value != 0) revert WrongValue();
                _payOut(oldAsset, msg.sender, net - oldBuyback, nativeOut);
            } else {
                _pullAsset(oldAsset, msg.sender, oldBuyback - net);
            }
        } else {
            _pullAsset(oldAsset, msg.sender, oldBuyback);
            _payOut(newAsset, msg.sender, net, nativeOut);
        }
    }

    // ------------------------------------------------------------------ fees

    /// @notice Send the fees collected in one asset to the fee wallet. Anyone may call.
    function sweepFees(address asset) external nonReentrant returns (uint256 amount) {
        amount = feesAccrued[asset];
        if (amount == 0) return 0;
        feesAccrued[asset] = 0;
        address to = feeRecipient;
        IERC20(asset).safeTransfer(to, amount);
        emit FeesSwept(asset, to, amount);
    }

    /// @notice The fee a borrower would pay on a principal right now.
    function feeFor(address borrower, uint256 principal) public view returns (uint256) {
        address token = feeToken;
        if (token != address(0) && _balanceOrZero(token, borrower) >= feeFreeHold) return 0;
        return (principal * FEE_BPS) / BPS;
    }

    // ------------------------------------------------------------------ admin

    /// @notice Stop or resume new requests, new fundings and new offer fills. Nothing else.
    function setPaused(bool paused_) external {
        if (msg.sender != guardian && msg.sender != admin) revert NotGuardian();
        paused = paused_;
        emit PausedSet(paused_);
    }

    function setGuardian(address guardian_) external onlyAdmin {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function setFeeRecipient(address feeRecipient_) external onlyAdmin {
        if (feeRecipient_ == address(0)) revert ZeroAddress();
        feeRecipient = feeRecipient_;
        emit FeeRecipientSet(feeRecipient_);
    }

    /// @notice Set the token whose holders borrow without a fee, and the amount they must hold.
    function setFeeToken(address token, uint256 feeFreeHold_) external onlyAdmin {
        feeToken = token;
        feeFreeHold = feeFreeHold_;
        emit FeeTokenSet(token, feeFreeHold_);
    }

    // ------------------------------------------------------------------ views

    function hashOffer(Offer calldata offer) public view returns (bytes32) {
        return _hashTypedDataV4(_structHash(offer));
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /// @notice What a fill of `principalOut` from this offer takes and owes.
    function quote(Offer calldata offer, uint256 principalOut)
        public
        pure
        returns (uint256 collateralIn, uint256 buybackDue)
    {
        collateralIn = Math.mulDiv(principalOut, offer.collateralAmount, offer.principal, Math.Rounding.Ceil);
        buybackDue = Math.mulDiv(principalOut, offer.buyback, offer.principal, Math.Rounding.Ceil);
    }

    /// @notice Principal still open on an offer, or 0 when it can no longer be filled.
    ///         It does not check the lender's balance or allowance.
    function remaining(Offer calldata offer) external view returns (uint256) {
        bytes32 h = hashOffer(offer);
        if (
            cancelled[offer.lender][h] || offer.epoch != epoch[offer.lender] || block.timestamp > offer.expiry
                || filled[h] >= offer.principal
        ) return 0;
        return offer.principal - filled[h];
    }

    /// @notice True once the deadline has passed on a loan that was not repaid.
    function overdue(uint256 loanId) external view returns (bool) {
        Loan storage l = loans[loanId];
        return l.status == Status.Active && block.timestamp > l.deadline;
    }

    // ------------------------------------------------------------------ internals

    function _structHash(Offer calldata o) private pure returns (bytes32) {
        return keccak256(
            abi.encode(
                OFFER_TYPEHASH,
                o.lender,
                o.taker,
                o.collateral,
                o.asset,
                o.collateralAmount,
                o.principal,
                o.buyback,
                o.minPrincipal,
                o.duration,
                o.expiry,
                o.epoch,
                o.salt
            )
        );
    }

    function _checkTerms(
        address collateral,
        address asset,
        uint256 collateralAmount,
        uint256 principal,
        uint256 buyback,
        uint40 duration
    ) private view {
        if (asset != usdc && asset != whype) revert BadAsset();
        if (collateral == asset || collateral == address(0)) revert BadAsset();
        if (collateralAmount == 0 || principal == 0 || buyback < principal) revert BadTerms();
        if (duration < minDuration || duration > maxDuration) revert BadDuration();
    }

    function _useOffer(Offer calldata o, bytes calldata signature, uint256 principalOut, address borrower)
        private
        returns (bytes32 offerHash, uint256 collateralIn, uint256 buybackDue)
    {
        _checkTerms(o.collateral, o.asset, o.collateralAmount, o.principal, o.buyback, o.duration);
        if (o.taker != address(0) && o.taker != borrower) revert WrongTaker();
        if (block.timestamp > o.expiry) revert Expired();
        if (o.epoch != epoch[o.lender]) revert WrongEpoch();

        offerHash = _hashTypedDataV4(_structHash(o));
        if (cancelled[o.lender][offerHash]) revert OfferIsCancelled();

        uint256 used = filled[offerHash];
        if (principalOut == 0 || principalOut > o.principal - used) revert FillTooLarge();
        // a fill below the minimum is only allowed when it takes everything that is left
        if (principalOut < o.minPrincipal && principalOut != o.principal - used) revert FillTooSmall();
        filled[offerHash] = used + principalOut;

        if (!SignatureChecker.isValidSignatureNow(o.lender, offerHash, signature)) revert BadSignature();
        (collateralIn, buybackDue) = quote(o, principalOut);
    }

    function _newLoan(
        address borrower,
        address collateral,
        address asset,
        uint256 collateralAmount,
        uint256 principal,
        uint256 buyback,
        uint40 duration
    ) private view returns (Loan memory l) {
        l.borrower = borrower;
        l.start = uint40(block.timestamp);
        l.deadline = uint40(block.timestamp) + duration;
        l.status = Status.Active;
        l.collateral = collateral;
        l.asset = asset;
        l.collateralAmount = collateralAmount;
        l.principal = principal;
        l.buyback = buyback;
    }

    function _startLoan(Loan memory l, address lender, uint256 fee, uint256 requestId, bytes32 offerHash)
        private
        returns (uint256 loanId)
    {
        loanId = ++loanCount;
        loans[loanId] = l;
        note.mint(lender, loanId);
        emit LoanStarted(
            loanId,
            l.borrower,
            lender,
            l.collateral,
            l.asset,
            l.collateralAmount,
            l.principal,
            l.buyback,
            l.deadline,
            fee,
            requestId,
            offerHash
        );
    }

    function _takeFee(address borrower, address asset, uint256 principal) private returns (uint256 fee) {
        fee = feeFor(borrower, principal);
        if (fee != 0) feesAccrued[asset] += fee;
    }

    /// @dev Reads a balance from a token that may be anything. A failing or odd token counts
    ///      as zero so it can never block a loan.
    function _balanceOrZero(address token, address who) private view returns (uint256 bal) {
        bytes memory data = abi.encodeCall(IERC20.balanceOf, (who));
        bool ok;
        assembly ("memory-safe") {
            mstore(0x00, 0)
            ok := staticcall(100000, token, add(data, 0x20), mload(data), 0x00, 0x20)
            if and(ok, gt(returndatasize(), 0x1f)) { bal := mload(0x00) }
        }
    }

    /// @dev Collateral must arrive in full. Tokens that take a cut on transfer are refused.
    function _pullExact(address token, address from, uint256 amount) private {
        uint256 before = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(from, address(this), amount);
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert InexactTransfer();
    }

    /// @dev Takes a loan asset from the caller: native HYPE sent as value (wrapped here), or
    ///      an approved transfer.
    function _pullAsset(address asset, address from, uint256 amount) private {
        if (msg.value != 0) {
            if (asset != whype || msg.value != amount) revert WrongValue();
            IWrappedNative(whype).deposit{value: amount}();
        } else {
            IERC20(asset).safeTransferFrom(from, address(this), amount);
        }
    }

    /// @dev Pays a loan asset out. Native HYPE is tried when asked for; if the receiver does
    ///      not take it, wrapped HYPE is sent instead so a payout can never get stuck on that.
    function _payOut(address asset, address to, uint256 amount, bool nativeOut) private {
        if (amount == 0) return;
        if (nativeOut && asset == whype) {
            IWrappedNative(whype).withdraw(amount);
            (bool ok,) = to.call{value: amount, gas: 50_000}("");
            if (ok) return;
            IWrappedNative(whype).deposit{value: amount}();
        }
        IERC20(asset).safeTransfer(to, amount);
    }
}
