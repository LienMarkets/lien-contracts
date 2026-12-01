// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {Base} from "./utils/Base.sol";
import {LienDesk} from "../src/LienDesk.sol";
import {LienNote} from "../src/LienNote.sol";
import {MockToken, MockWHYPE} from "./utils/Mocks.sol";

/// @dev Drives the desk with random actions from a small set of users and keeps its own books.
contract Handler is Test {
    LienDesk internal desk;
    LienNote internal note;
    MockToken internal usdc;
    MockWHYPE internal whype;
    MockToken internal pump;
    MockToken internal purr;
    address internal guardian;

    address[] internal users;
    uint256[] internal keys;

    uint256[] public openRequests;
    uint256[] public liveLoans; // Active or Repaid, note not yet burned

    // what should be inside the desk, kept independently of the desk's own counters
    mapping(address => uint256) public ghostEscrow;
    uint256 public calls;
    uint256 public seized;
    uint256 public settled;
    uint256 public refinanced;

    constructor(
        LienDesk desk_,
        LienNote note_,
        MockToken usdc_,
        MockWHYPE whype_,
        MockToken pump_,
        MockToken purr_,
        address guardian_
    ) {
        desk = desk_;
        note = note_;
        usdc = usdc_;
        whype = whype_;
        pump = pump_;
        purr = purr_;
        guardian = guardian_;
        for (uint256 i = 1; i <= 4; ++i) {
            uint256 k = 0x1000 + i;
            address u = vm.addr(k);
            keys.push(k);
            users.push(u);
            usdc.mint(u, 1e15);
            pump.mint(u, 1e18);
            purr.mint(u, 1e27);
            vm.deal(u, 1e24);
            vm.startPrank(u);
            whype.deposit{value: 5e23}();
            usdc.approve(address(desk), type(uint256).max);
            whype.approve(address(desk), type(uint256).max);
            pump.approve(address(desk), type(uint256).max);
            purr.approve(address(desk), type(uint256).max);
            vm.stopPrank();
        }
    }

    function _user(uint256 seed) internal view returns (address) {
        return users[seed % users.length];
    }

    function _collateral(uint256 seed) internal view returns (address) {
        return seed % 2 == 0 ? address(pump) : address(purr);
    }

    function _asset(uint256 seed) internal view returns (address) {
        return seed % 2 == 0 ? address(usdc) : address(whype);
    }

    function _removeLoan(uint256 idx) internal {
        liveLoans[idx] = liveLoans[liveLoans.length - 1];
        liveLoans.pop();
    }

    uint256 private _p;
    uint256 private _b;

    function openRequest(uint256 seed, uint256 cAmt, uint256 principal, uint256 premium) external {
        calls++;
        if (desk.paused()) return;
        address c = _collateral(seed >> 8);
        cAmt = bound(cAmt, 1, 1e12);
        _p = bound(principal, 1, 1e12);
        _b = _p + bound(premium, 0, _p);
        openRequests.push(_open(seed, c, cAmt));
        ghostEscrow[c] += cAmt;
    }

    function _open(uint256 seed, address c, uint256 cAmt) internal returns (uint256) {
        address a = _asset(seed >> 16);
        uint40 d = uint40(bound(seed >> 40, 1 days, 90 days));
        vm.prank(_user(seed));
        return desk.openRequest(c, cAmt, a, _p, _b, d, 0, seed % 3 == 0);
    }

    function cancelRequest(uint256 seed) external {
        calls++;
        if (openRequests.length == 0) return;
        uint256 idx = seed % openRequests.length;
        uint256 id = openRequests[idx];
        (address b,,,,, address c,, uint256 cAmt,,) = desk.requests(id);
        vm.prank(b);
        desk.cancelRequest(id);
        ghostEscrow[c] -= cAmt;
        openRequests[idx] = openRequests[openRequests.length - 1];
        openRequests.pop();
    }

    function fund(uint256 seed) external {
        calls++;
        if (openRequests.length == 0 || desk.paused()) return;
        uint256 idx = seed % openRequests.length;
        uint256 id = openRequests[idx];
        (,,,,,, address a,, uint256 principal,) = desk.requests(id);
        address l = _user(seed >> 8);
        vm.prank(l);
        uint256 loanId =
            (a == address(whype) && seed % 2 == 0) ? desk.fund{value: principal}(id) : desk.fund(id);
        liveLoans.push(loanId);
        openRequests[idx] = openRequests[openRequests.length - 1];
        openRequests.pop();
    }

    function _signedOffer(uint256 seed, address c, uint256 cAmt, uint256 principal, uint256 premium)
        internal
        view
        returns (LienDesk.Offer memory o, bytes memory sig)
    {
        uint256 li = (seed >> 24) % users.length;
        o = LienDesk.Offer({
            lender: users[li],
            taker: address(0),
            collateral: c,
            asset: _asset(seed >> 16),
            collateralAmount: cAmt,
            principal: principal,
            buyback: principal + premium,
            minPrincipal: 0,
            duration: uint40(bound(seed >> 32, 1 days, 90 days)),
            expiry: uint40(block.timestamp + 1 days),
            epoch: desk.epoch(users[li]),
            salt: seed
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[li], desk.hashOffer(o));
        sig = abi.encodePacked(r, s, v);
    }

    function accept(uint256 seed, uint256 cAmt, uint256 principal, uint256 premium, uint256 part) external {
        calls++;
        if (desk.paused()) return;
        principal = bound(principal, 1, 1e12);
        part = bound(part, 1, principal);
        address c = _collateral(seed >> 8);
        (LienDesk.Offer memory o, bytes memory sig) =
            _signedOffer(seed, c, bound(cAmt, 1, 1e12), principal, bound(premium, 0, principal));
        (uint256 cIn,) = desk.quote(o, part);
        vm.prank(_user(seed));
        liveLoans.push(desk.accept(o, sig, part, seed % 2 == 0));
        ghostEscrow[c] += cIn;
    }

    function repay(uint256 seed) external {
        calls++;
        if (liveLoans.length == 0) return;
        uint256 id = liveLoans[seed % liveLoans.length];
        L memory l = _loan(id);
        if (l.status != LienDesk.Status.Active || block.timestamp > l.deadline) return;
        vm.prank(seed % 4 == 0 ? _user(seed >> 8) : l.borrower);
        if (l.asset == address(whype) && seed % 2 == 0) desk.repay{value: l.buyback}(id);
        else desk.repay(id);
        ghostEscrow[l.collateral] -= l.collateralAmount;
        ghostEscrow[l.asset] += l.buyback;
    }

    function claim(uint256 seed) external {
        calls++;
        if (liveLoans.length == 0) return;
        uint256 idx = seed % liveLoans.length;
        uint256 id = liveLoans[idx];
        L memory l = _loan(id);
        address holder = note.ownerOf(id);
        if (l.status == LienDesk.Status.Repaid) {
            vm.prank(holder);
            desk.claim(id, holder, seed % 2 == 0);
            ghostEscrow[l.asset] -= l.buyback;
            settled++;
            _removeLoan(idx);
        } else if (l.status == LienDesk.Status.Active && block.timestamp > l.deadline) {
            vm.prank(holder);
            desk.claim(id, holder, false);
            ghostEscrow[l.collateral] -= l.collateralAmount;
            seized++;
            _removeLoan(idx);
        }
    }

    struct L {
        address borrower;
        uint40 deadline;
        LienDesk.Status status;
        address collateral;
        address asset;
        uint256 collateralAmount;
        uint256 buyback;
    }

    function _loan(uint256 id) internal view returns (L memory l) {
        (l.borrower,, l.deadline, l.status, l.collateral, l.asset, l.collateralAmount,, l.buyback) = desk.loans(id);
    }

    function refinance(uint256 seed, uint256 cAmt, uint256 principal, uint256 premium) external {
        calls++;
        if (liveLoans.length == 0) return;
        uint256 id = liveLoans[seed % liveLoans.length];
        L memory l = _loan(id);
        if (l.status != LienDesk.Status.Active || block.timestamp > l.deadline) return;
        principal = bound(principal, 1, 1e12);
        (LienDesk.Offer memory o, bytes memory sig) =
            _signedOffer(seed, l.collateral, bound(cAmt, 1, 1e12), principal, bound(premium, 0, principal));
        (uint256 cIn,) = desk.quote(o, principal);
        vm.prank(l.borrower);
        liveLoans.push(desk.refinance(id, o, sig, principal, false));
        ghostEscrow[l.asset] += l.buyback;
        ghostEscrow[l.collateral] = ghostEscrow[l.collateral] + cIn - l.collateralAmount;
        refinanced++;
    }

    function transferNote(uint256 seed) external {
        calls++;
        if (liveLoans.length == 0) return;
        uint256 id = liveLoans[seed % liveLoans.length];
        address holder = note.ownerOf(id);
        vm.prank(holder);
        note.transferFrom(holder, _user(seed >> 8), id);
    }

    function warp(uint256 secs) external {
        calls++;
        vm.warp(block.timestamp + bound(secs, 1, 20 days));
    }

    function togglePause(uint256 seed) external {
        calls++;
        vm.prank(guardian);
        desk.setPaused(seed % 3 == 0);
    }

    function sweep(uint256 seed) external {
        calls++;
        desk.sweepFees(_asset(seed));
    }

    function liveLoanCount() external view returns (uint256) {
        return liveLoans.length;
    }

    function openRequestCount() external view returns (uint256) {
        return openRequests.length;
    }
}

contract InvariantTest is Base {
    Handler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(desk, note, MockToken(address(usdc)), whype, pump, purr, guardian);
        targetContract(address(handler));
    }

    /// The desk always holds exactly what it owes users plus the fees not yet swept.
    function invariant_balancesMatchTheBooks() public view {
        address[4] memory tokens = [address(usdc), address(whype), address(pump), address(purr)];
        for (uint256 i; i < tokens.length; ++i) {
            assertEq(
                MockToken(tokens[i]).balanceOf(address(desk)),
                desk.escrowed(tokens[i]) + desk.feesAccrued(tokens[i]),
                "balance != escrow + fees"
            );
        }
        assertEq(address(desk).balance, 0, "no native HYPE is ever left in the desk");
    }

    /// The desk's escrow counters agree with books kept outside it.
    function invariant_escrowMatchesIndependentBooks() public view {
        address[4] memory tokens = [address(usdc), address(whype), address(pump), address(purr)];
        for (uint256 i; i < tokens.length; ++i) {
            assertEq(desk.escrowed(tokens[i]), handler.ghostEscrow(tokens[i]), "escrow != independent books");
        }
    }

    /// Escrow equals the sum of every open request and every live loan, one by one.
    function invariant_escrowIsTheSumOfPositions() public view {
        uint256 sumUsdc;
        uint256 sumWhype;
        uint256 sumPump;
        uint256 sumPurr;
        uint256 n = desk.requestCount();
        for (uint256 id = 1; id <= n; ++id) {
            (,,, bool open,, address c,, uint256 cAmt,,) = desk.requests(id);
            if (!open) continue;
            if (c == address(pump)) sumPump += cAmt;
            else sumPurr += cAmt;
        }
        n = desk.loanCount();
        for (uint256 id = 1; id <= n; ++id) {
            (,,, LienDesk.Status s, address c, address a, uint256 cAmt,, uint256 bb) = desk.loans(id);
            if (s == LienDesk.Status.Active) {
                if (c == address(pump)) sumPump += cAmt;
                else sumPurr += cAmt;
            } else if (s == LienDesk.Status.Repaid) {
                if (a == address(usdc)) sumUsdc += bb;
                else sumWhype += bb;
            }
        }
        assertEq(desk.escrowed(address(usdc)), sumUsdc);
        assertEq(desk.escrowed(address(whype)), sumWhype);
        assertEq(desk.escrowed(address(pump)), sumPump);
        assertEq(desk.escrowed(address(purr)), sumPurr);
    }

    /// A note exists exactly while its loan still has something to collect.
    function invariant_noteExistsWhileLoanIsLive() public view {
        uint256 n = desk.loanCount();
        for (uint256 id = 1; id <= n; ++id) {
            (,,, LienDesk.Status s,,,,,) = desk.loans(id);
            bool live = s == LienDesk.Status.Active || s == LienDesk.Status.Repaid;
            bool exists;
            try note.ownerOf(id) returns (address) {
                exists = true;
            } catch {}
            assertEq(exists, live, "note and loan out of step");
        }
    }

    function invariant_callSummary() public view {
        handler.calls();
    }
}
