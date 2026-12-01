// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Base} from "./utils/Base.sol";
import {LienDesk} from "../src/LienDesk.sol";
import {LienNote} from "../src/LienNote.sol";
import {LienNoteMarket} from "../src/LienNoteMarket.sol";
import {MockToken, TaxToken, ReentrantToken, HostileBalanceToken, Wallet1271, NoReceive} from "./utils/Mocks.sol";
import {IERC721Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";

contract RequestTest is Base {
    function test_openRequest_locksCollateral() public {
        uint256 before = pump.balanceOf(borrower);
        vm.prank(borrower);
        uint256 id = desk.openRequest(address(pump), 500e6, address(usdc), 100e6, 104e6, 3 * DAY, 0, false);
        assertEq(id, 1);
        assertEq(pump.balanceOf(borrower), before - 500e6);
        assertEq(desk.escrowed(address(pump)), 500e6);
        (address b, uint40 dur,, bool open,, address c, address a, uint256 cAmt, uint256 p, uint256 bb) =
            desk.requests(id);
        assertEq(b, borrower);
        assertEq(dur, 3 * DAY);
        assertTrue(open);
        assertEq(c, address(pump));
        assertEq(a, address(usdc));
        assertEq(cAmt, 500e6);
        assertEq(p, 100e6);
        assertEq(bb, 104e6);
        _assertSolvent(address(pump));
    }

    function test_openRequest_rejectsBadTerms() public {
        vm.startPrank(borrower);
        vm.expectRevert(LienDesk.BadAsset.selector);
        desk.openRequest(address(pump), 1, address(purr), 1, 1, DAY, 0, false);
        vm.expectRevert(LienDesk.BadAsset.selector);
        desk.openRequest(address(usdc), 1, address(usdc), 1, 1, DAY, 0, false);
        vm.expectRevert(LienDesk.BadAsset.selector);
        desk.openRequest(address(0), 1, address(usdc), 1, 1, DAY, 0, false);
        vm.expectRevert(LienDesk.BadTerms.selector);
        desk.openRequest(address(pump), 0, address(usdc), 1, 1, DAY, 0, false);
        vm.expectRevert(LienDesk.BadTerms.selector);
        desk.openRequest(address(pump), 1, address(usdc), 0, 0, DAY, 0, false);
        vm.expectRevert(LienDesk.BadTerms.selector);
        desk.openRequest(address(pump), 1, address(usdc), 10, 9, DAY, 0, false);
        vm.expectRevert(LienDesk.BadDuration.selector);
        desk.openRequest(address(pump), 1, address(usdc), 1, 1, DAY - 1, 0, false);
        vm.expectRevert(LienDesk.BadDuration.selector);
        desk.openRequest(address(pump), 1, address(usdc), 1, 1, 90 * DAY + 1, 0, false);
        vm.expectRevert(LienDesk.Expired.selector);
        desk.openRequest(address(pump), 1, address(usdc), 1, 1, DAY, uint40(block.timestamp), false);
        vm.stopPrank();
    }

    function test_openRequest_durationBoundsInclusive() public {
        vm.startPrank(borrower);
        desk.openRequest(address(pump), 1, address(usdc), 1, 1, DAY, 0, false);
        desk.openRequest(address(pump), 1, address(usdc), 1, 1, 90 * DAY, 0, false);
        vm.stopPrank();
    }

    function test_openRequest_refusesTaxToken() public {
        TaxToken tax = new TaxToken();
        tax.mint(borrower, 100e18);
        vm.startPrank(borrower);
        tax.approve(address(desk), type(uint256).max);
        vm.expectRevert(LienDesk.InexactTransfer.selector);
        desk.openRequest(address(tax), 10e18, address(usdc), 1e6, 1e6, DAY, 0, false);
        vm.stopPrank();
    }

    function test_cancelRequest_returnsCollateral() public {
        vm.startPrank(borrower);
        uint256 before = pump.balanceOf(borrower);
        uint256 id = desk.openRequest(address(pump), 500e6, address(usdc), 100e6, 104e6, DAY, 0, false);
        desk.cancelRequest(id);
        assertEq(pump.balanceOf(borrower), before);
        assertEq(desk.escrowed(address(pump)), 0);
        vm.expectRevert(LienDesk.NotOpen.selector);
        desk.cancelRequest(id);
        vm.stopPrank();
    }

    function test_cancelRequest_onlyBorrower() public {
        vm.prank(borrower);
        uint256 id = desk.openRequest(address(pump), 500e6, address(usdc), 100e6, 104e6, DAY, 0, false);
        vm.prank(stranger);
        vm.expectRevert(LienDesk.NotBorrower.selector);
        desk.cancelRequest(id);
    }

    function test_fund_startsLoan() public {
        uint256 bBefore = usdc.balanceOf(borrower);
        uint256 lBefore = usdc.balanceOf(lender);
        uint256 loanId = _requestLoan();

        assertEq(loanId, 1);
        assertEq(note.ownerOf(loanId), lender);
        assertEq(usdc.balanceOf(lender), lBefore - 1_000e6);
        assertEq(usdc.balanceOf(borrower), bBefore + 995e6, "borrower gets principal less 0.5%");
        assertEq(desk.feesAccrued(address(usdc)), 5e6);
        (address b, uint40 start, uint40 deadline, LienDesk.Status s, address c, address a, uint256 cAmt, uint256 p, uint256 bb)
        = desk.loans(loanId);
        assertEq(b, borrower);
        assertEq(start, block.timestamp);
        assertEq(deadline, block.timestamp + 7 * DAY);
        assertEq(uint8(s), uint8(LienDesk.Status.Active));
        assertEq(c, address(pump));
        assertEq(a, address(usdc));
        assertEq(cAmt, 1_000_000e6);
        assertEq(p, 1_000e6);
        assertEq(bb, 1_050e6);
        _assertSolvent(address(usdc));
        _assertSolvent(address(pump));
    }

    function test_fund_onlyOnce_andNotAfterCancel() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(pump), 10e6, address(usdc), 10e6, 11e6, DAY, 0, false);
        vm.prank(lender);
        desk.fund(rid);
        vm.prank(lender2);
        vm.expectRevert(LienDesk.NotOpen.selector);
        desk.fund(rid);

        vm.startPrank(borrower);
        uint256 rid2 = desk.openRequest(address(pump), 10e6, address(usdc), 10e6, 11e6, DAY, 0, false);
        desk.cancelRequest(rid2);
        vm.stopPrank();
        vm.prank(lender);
        vm.expectRevert(LienDesk.NotOpen.selector);
        desk.fund(rid2);
    }

    function test_fund_respectsExpiry() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(
            address(pump), 10e6, address(usdc), 10e6, 11e6, DAY, uint40(block.timestamp + 100), false
        );
        vm.warp(block.timestamp + 101);
        vm.prank(lender);
        vm.expectRevert(LienDesk.Expired.selector);
        desk.fund(rid);
        // the borrower can still take the collateral back
        vm.prank(borrower);
        desk.cancelRequest(rid);
    }

    function test_fund_withNativeHype() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(purr), 1_000e18, address(whype), 2 ether, 2.1 ether, DAY, 0, false);
        uint256 wBefore = whype.balanceOf(borrower);
        uint256 nativeBefore = lender.balance;
        vm.prank(lender);
        desk.fund{value: 2 ether}(rid);
        assertEq(lender.balance, nativeBefore - 2 ether);
        assertEq(whype.balanceOf(borrower), wBefore + 1.99 ether);
        assertEq(desk.feesAccrued(address(whype)), 0.01 ether);
        _assertSolvent(address(whype));
    }

    function test_fund_wrongValueReverts() public {
        vm.startPrank(borrower);
        uint256 hypeReq = desk.openRequest(address(purr), 1e18, address(whype), 2 ether, 2 ether, DAY, 0, false);
        uint256 usdcReq = desk.openRequest(address(purr), 1e18, address(usdc), 2e6, 2e6, DAY, 0, false);
        vm.stopPrank();
        vm.startPrank(lender);
        vm.expectRevert(LienDesk.WrongValue.selector);
        desk.fund{value: 1 ether}(hypeReq);
        vm.expectRevert(LienDesk.WrongValue.selector);
        desk.fund{value: 2e6}(usdcReq);
        vm.stopPrank();
    }

    function test_fund_nativePayoutToBorrower() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(purr), 1e18, address(whype), 2 ether, 2 ether, DAY, 0, true);
        uint256 nativeBefore = borrower.balance;
        vm.prank(lender);
        desk.fund(rid); // lender pays in wrapped HYPE
        assertEq(borrower.balance, nativeBefore + 1.99 ether);
        assertEq(address(desk).balance, 0);
    }

    function test_fund_nativePayoutFallsBackToWrapped() public {
        NoReceive c = new NoReceive();
        purr.mint(address(c), 10e18);
        c.run(address(purr), abi.encodeCall(purr.approve, (address(desk), type(uint256).max)));
        bytes memory ret = c.run(
            address(desk),
            abi.encodeCall(desk.openRequest, (address(purr), 1e18, address(whype), 2 ether, 2 ether, DAY, 0, true))
        );
        uint256 rid = abi.decode(ret, (uint256));
        vm.prank(lender);
        desk.fund(rid);
        assertEq(whype.balanceOf(address(c)), 1.99 ether, "wrapped HYPE sent when native is refused");
        assertEq(address(desk).balance, 0);
        _assertSolvent(address(whype));
    }

    function test_desk_refusesStrayNative() public {
        vm.prank(stranger);
        (bool ok,) = address(desk).call{value: 1 ether}("");
        assertFalse(ok);
    }
}

contract OfferTest is Base {
    function test_accept_full() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 2_000_000e6, 1_000e6, 1_030e6);
        bytes memory sig = _sign(lenderKey, o);
        uint256 bUsdc = usdc.balanceOf(borrower);
        uint256 bPump = pump.balanceOf(borrower);

        vm.prank(borrower);
        uint256 loanId = desk.accept(o, sig, 1_000e6, false);

        assertEq(note.ownerOf(loanId), lender);
        assertEq(usdc.balanceOf(borrower), bUsdc + 995e6);
        assertEq(pump.balanceOf(borrower), bPump - 2_000_000e6);
        (,, uint40 deadline,,,, uint256 cAmt, uint256 p, uint256 bb) = desk.loans(loanId);
        assertEq(deadline, block.timestamp + 7 * DAY);
        assertEq(cAmt, 2_000_000e6);
        assertEq(p, 1_000e6);
        assertEq(bb, 1_030e6);
        assertEq(desk.remaining(o), 0);
        _assertSolvent(address(usdc));
        _assertSolvent(address(pump));
    }

    function test_accept_partialFillsKeepTheRatio() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 3_000_000e6, 900e6, 930e6);
        o.minPrincipal = 100e6;
        bytes memory sig = _sign(lenderKey, o);

        vm.startPrank(borrower);
        uint256 a = desk.accept(o, sig, 300e6, false);
        (,,,,,, uint256 cAmt,, uint256 bb) = desk.loans(a);
        assertEq(cAmt, 1_000_000e6);
        assertEq(bb, 310e6);
        assertEq(desk.remaining(o), 600e6);

        vm.expectRevert(LienDesk.FillTooSmall.selector);
        desk.accept(o, sig, 99e6, false);
        vm.expectRevert(LienDesk.FillTooLarge.selector);
        desk.accept(o, sig, 601e6, false);
        vm.expectRevert(LienDesk.FillTooLarge.selector);
        desk.accept(o, sig, 0, false);

        desk.accept(o, sig, 550e6, false);
        // 50 is left, below the minimum, and may be taken as the last fill
        desk.accept(o, sig, 50e6, false);
        vm.expectRevert(LienDesk.FillTooLarge.selector);
        desk.accept(o, sig, 1, false);
        vm.stopPrank();
        assertEq(desk.remaining(o), 0);
    }

    function test_accept_roundsUpForTheLender() public {
        // 7 collateral units per 3 principal, 10 back per 3
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 7, 3, 10);
        bytes memory sig = _sign(lenderKey, o);
        (uint256 cIn, uint256 due) = desk.quote(o, 1);
        assertEq(cIn, 3); // ceil(7/3)
        assertEq(due, 4); // ceil(10/3)
        vm.prank(borrower);
        uint256 id = desk.accept(o, sig, 1, false);
        (,,,,,, uint256 cAmt,, uint256 bb) = desk.loans(id);
        assertEq(cAmt, 3);
        assertEq(bb, 4);
    }

    function test_accept_rejectsBadSignatures() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        bytes memory wrongKey = _sign(lender2Key, o);
        bytes memory good = _sign(lenderKey, o);

        vm.startPrank(borrower);
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, wrongKey, 1e6, false);

        // any changed field breaks the signature
        o.buyback = 2e6;
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, good, 1e6, false);
        o.buyback = 1e6;
        o.collateralAmount = 2e6;
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, good, 1e6, false);
        o.collateralAmount = 1e6;
        o.duration = 8 * DAY;
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, good, 1e6, false);
        o.duration = 7 * DAY;
        o.lender = lender2;
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, good, 1e6, false);
        vm.stopPrank();
    }

    function test_accept_signatureFromAnotherDeskFails() public {
        (LienDesk other,,) = _deploy(address(usdc), DAY, 90 * DAY);
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lenderKey, other.hashOffer(o));
        vm.prank(borrower);
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, abi.encodePacked(r, s, v), 1e6, false);
    }

    function test_accept_expiry() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        bytes memory sig = _sign(lenderKey, o);
        vm.warp(o.expiry);
        vm.prank(borrower);
        desk.accept(o, sig, 0.5e6, false);
        vm.warp(uint256(o.expiry) + 1);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.Expired.selector);
        desk.accept(o, sig, 0.5e6, false);
        assertEq(desk.remaining(o), 0);
    }

    function test_accept_privateOfferOnlyForItsTaker() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        o.taker = borrower;
        bytes memory sig = _sign(lenderKey, o);
        vm.prank(stranger);
        vm.expectRevert(LienDesk.WrongTaker.selector);
        desk.accept(o, sig, 1e6, false);
        vm.prank(borrower);
        desk.accept(o, sig, 1e6, false);
    }

    function test_cancelOffer() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        bytes memory sig = _sign(lenderKey, o);
        bytes32 h = desk.hashOffer(o);

        // someone else cancelling the same hash changes nothing
        vm.prank(stranger);
        desk.cancelOffer(h);
        assertEq(desk.remaining(o), 1e6);

        vm.prank(lender);
        desk.cancelOffer(h);
        assertEq(desk.remaining(o), 0);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.OfferIsCancelled.selector);
        desk.accept(o, sig, 1e6, false);
    }

    function test_cancelAllOffers() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        bytes memory sig = _sign(lenderKey, o);
        vm.prank(lender);
        desk.cancelAllOffers();
        vm.prank(borrower);
        vm.expectRevert(LienDesk.WrongEpoch.selector);
        desk.accept(o, sig, 1e6, false);

        // an offer signed for the new epoch works
        LienDesk.Offer memory o2 = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        assertEq(o2.epoch, 1);
        bytes memory sig2 = _sign(lenderKey, o2);
        vm.prank(borrower);
        desk.accept(o2, sig2, 1e6, false);
    }

    function test_accept_failsWithoutLenderFunds() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        bytes memory sig = _sign(lenderKey, o);
        vm.prank(lender);
        usdc.approve(address(desk), 0);
        vm.prank(borrower);
        vm.expectRevert();
        desk.accept(o, sig, 1e6, false);
        // nothing was consumed by the failed attempt
        assertEq(desk.remaining(o), 1e6);
        assertEq(desk.escrowed(address(pump)), 0);
    }

    function test_accept_contractWalletLender() public {
        Wallet1271 w = new Wallet1271(lender);
        usdc.mint(address(w), 100e6);
        w.approve(address(usdc), address(desk), type(uint256).max);
        LienDesk.Offer memory o = _offer(address(w), address(pump), address(usdc), 1e6, 10e6, 11e6);
        bytes memory sig = _sign(lenderKey, o);
        vm.prank(borrower);
        uint256 id = desk.accept(o, sig, 10e6, false);
        assertEq(note.ownerOf(id), address(w));

        bytes memory bad = _sign(lender2Key, o);
        o.salt = 2;
        vm.prank(borrower);
        vm.expectRevert(LienDesk.BadSignature.selector);
        desk.accept(o, bad, 10e6, false);
    }

    function test_accept_hypeOfferWithNativePayout() public {
        LienDesk.Offer memory o = _offer(lender, address(purr), address(whype), 1_000e18, 4 ether, 4.2 ether);
        bytes memory sig = _sign(lenderKey, o);
        uint256 nativeBefore = borrower.balance;
        vm.prank(borrower);
        desk.accept(o, sig, 4 ether, true);
        assertEq(borrower.balance, nativeBefore + 3.98 ether);
        _assertSolvent(address(whype));
    }

    function test_accept_rejectsBadOfferTerms() public {
        LienDesk.Offer memory o = _offer(lender, address(pump), address(purr), 1e6, 1e6, 1e6);
        bytes memory sig = _sign(lenderKey, o);
        vm.startPrank(borrower);
        vm.expectRevert(LienDesk.BadAsset.selector);
        desk.accept(o, sig, 1e6, false);

        o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 0.9e6);
        sig = _sign(lenderKey, o);
        vm.expectRevert(LienDesk.BadTerms.selector);
        desk.accept(o, sig, 1e6, false);

        o = _offer(lender, address(pump), address(usdc), 1e6, 1e6, 1e6);
        o.duration = 91 * DAY;
        sig = _sign(lenderKey, o);
        vm.expectRevert(LienDesk.BadDuration.selector);
        desk.accept(o, sig, 1e6, false);
        vm.stopPrank();
    }

    function testFuzz_partialFills(uint96 cAmt, uint96 principal, uint96 premium, uint96 a, uint96 b) public {
        principal = uint96(bound(principal, 2, 500_000e6));
        cAmt = uint96(bound(cAmt, 1, 500_000_000e6));
        premium = uint96(bound(premium, 0, principal));
        a = uint96(bound(a, 1, principal - 1));
        b = uint96(bound(b, 1, principal - a));

        LienDesk.Offer memory o =
            _offer(lender, address(pump), address(usdc), cAmt, principal, uint256(principal) + premium);
        bytes memory sig = _sign(lenderKey, o);

        vm.startPrank(borrower);
        uint256 l1 = desk.accept(o, sig, a, false);
        uint256 l2 = desk.accept(o, sig, b, false);
        vm.stopPrank();

        _checkFill(l1, o, a);
        _checkFill(l2, o, b);
        assertLe(desk.filled(desk.hashOffer(o)), principal);
        _assertSolvent(address(usdc));
        _assertSolvent(address(pump));
    }

    /// @dev Rounding never favours the borrower, and never costs more than one unit.
    function _checkFill(uint256 loanId, LienDesk.Offer memory o, uint256 part) private view {
        (,,,,,, uint256 c, uint256 p, uint256 due) = desk.loans(loanId);
        assertEq(p, part);
        assertGe(c * o.principal, part * o.collateralAmount);
        assertGe(due * o.principal, part * o.buyback);
        assertGe(due, p);
        assertLe(c, (part * o.collateralAmount) / o.principal + 1);
        assertLe(due, (part * o.buyback) / o.principal + 1);
    }
}

contract RepayClaimTest is Base {
    function test_repay_returnsCollateral() public {
        uint256 id = _requestLoan();
        uint256 pumpBefore = pump.balanceOf(borrower);
        uint256 usdcBefore = usdc.balanceOf(borrower);
        vm.prank(borrower);
        desk.repay(id);
        assertEq(pump.balanceOf(borrower), pumpBefore + 1_000_000e6);
        assertEq(usdc.balanceOf(borrower), usdcBefore - 1_050e6);
        assertEq(uint8(_status(id)), uint8(LienDesk.Status.Repaid));
        assertEq(desk.escrowed(address(usdc)), 1_050e6);
        assertEq(desk.escrowed(address(pump)), 0);
        assertEq(note.ownerOf(id), lender, "note lives until the lender collects");
        _assertSolvent(address(usdc));
    }

    function test_repay_byAnyone_collateralStillGoesToBorrower() public {
        uint256 id = _requestLoan();
        uint256 pumpBefore = pump.balanceOf(borrower);
        vm.prank(stranger);
        desk.repay(id);
        assertEq(pump.balanceOf(borrower), pumpBefore + 1_000_000e6);
    }

    function test_repay_deadlineIsInclusive() public {
        uint256 id = _requestLoan();
        (,, uint40 deadline,,,,,,) = desk.loans(id);
        vm.warp(deadline);
        assertFalse(desk.overdue(id));
        vm.prank(borrower);
        desk.repay(id);
    }

    function test_repay_afterDeadlineReverts() public {
        uint256 id = _requestLoan();
        (,, uint40 deadline,,,,,,) = desk.loans(id);
        vm.warp(uint256(deadline) + 1);
        assertTrue(desk.overdue(id));
        vm.prank(borrower);
        vm.expectRevert(LienDesk.PastDeadline.selector);
        desk.repay(id);
    }

    function test_repay_twiceReverts() public {
        uint256 id = _requestLoan();
        vm.startPrank(borrower);
        desk.repay(id);
        vm.expectRevert(LienDesk.NotActive.selector);
        desk.repay(id);
        vm.expectRevert(LienDesk.NotActive.selector);
        desk.repay(999);
        vm.stopPrank();
    }

    function test_repay_withNativeHype() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(purr), 1_000e18, address(whype), 2 ether, 2.1 ether, DAY, 0, false);
        vm.prank(lender);
        uint256 id = desk.fund(rid);
        uint256 nativeBefore = borrower.balance;
        vm.prank(borrower);
        desk.repay{value: 2.1 ether}(id);
        assertEq(borrower.balance, nativeBefore - 2.1 ether);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.NotActive.selector);
        desk.repay{value: 2.1 ether}(id);

        uint256 lenderNative = lender.balance;
        vm.prank(lender);
        desk.claim(id, lender, true);
        assertEq(lender.balance, lenderNative + 2.1 ether);
        _assertSolvent(address(whype));
    }

    function test_repay_wrongNativeValueReverts() public {
        uint256 id = _requestLoan();
        vm.prank(borrower);
        vm.expectRevert(LienDesk.WrongValue.selector);
        desk.repay{value: 1}(id);
    }

    function test_repay_cannotBeBlockedByTheLender() public {
        uint256 id = _requestLoan();
        // the lender lands on the stablecoin's blocklist
        usdc.setBlocked(lender, true);
        vm.prank(borrower);
        desk.repay(id);
        assertEq(uint8(_status(id)), uint8(LienDesk.Status.Repaid));
        // the lender can still collect to another address
        vm.prank(lender);
        desk.claim(id, lender2, false);
        assertEq(uint8(_status(id)), uint8(LienDesk.Status.Settled));
    }

    function test_claim_afterRepay() public {
        uint256 id = _requestLoan();
        vm.prank(borrower);
        desk.repay(id);
        uint256 before = usdc.balanceOf(lender);
        vm.prank(lender);
        desk.claim(id, lender, false);
        assertEq(usdc.balanceOf(lender), before + 1_050e6);
        assertEq(uint8(_status(id)), uint8(LienDesk.Status.Settled));
        assertEq(desk.escrowed(address(usdc)), 0);
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, id));
        note.ownerOf(id);
        vm.prank(lender);
        vm.expectRevert(LienDesk.NothingToClaim.selector);
        desk.claim(id, lender, false);
        _assertSolvent(address(usdc));
    }

    function test_claim_seizesAfterDeadline() public {
        uint256 id = _requestLoan();
        vm.prank(lender);
        vm.expectRevert(LienDesk.NothingToClaim.selector);
        desk.claim(id, lender, false);

        (,, uint40 deadline,,,,,,) = desk.loans(id);
        vm.warp(deadline);
        vm.prank(lender);
        vm.expectRevert(LienDesk.NothingToClaim.selector);
        desk.claim(id, lender, false);

        vm.warp(uint256(deadline) + 1);
        uint256 before = pump.balanceOf(lender);
        vm.prank(lender);
        desk.claim(id, lender, false);
        assertEq(pump.balanceOf(lender), before + 1_000_000e6);
        assertEq(uint8(_status(id)), uint8(LienDesk.Status.Seized));
        assertEq(desk.escrowed(address(pump)), 0);
        _assertSolvent(address(pump));
    }

    function test_claim_onlyTheHolder() public {
        uint256 id = _requestLoan();
        vm.prank(borrower);
        desk.repay(id);
        vm.prank(stranger);
        vm.expectRevert(LienDesk.NotHolder.selector);
        desk.claim(id, stranger, false);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.NotHolder.selector);
        desk.claim(id, borrower, false);
        vm.prank(lender);
        vm.expectRevert(LienDesk.ZeroAddress.selector);
        desk.claim(id, address(0), false);
    }

    function test_claim_followsTheNote() public {
        uint256 id = _requestLoan();
        vm.prank(lender);
        note.transferFrom(lender, lender2, id);
        vm.prank(borrower);
        desk.repay(id);
        vm.prank(lender);
        vm.expectRevert(LienDesk.NotHolder.selector);
        desk.claim(id, lender, false);
        uint256 before = usdc.balanceOf(lender2);
        vm.prank(lender2);
        desk.claim(id, lender2, false);
        assertEq(usdc.balanceOf(lender2), before + 1_050e6);
    }

    function test_claim_toAnotherAddress() public {
        uint256 id = _requestLoan();
        (,, uint40 deadline,,,,,,) = desk.loans(id);
        vm.warp(uint256(deadline) + 1);
        vm.prank(lender);
        desk.claim(id, stranger, false);
        assertEq(pump.balanceOf(stranger), 1_000_000_000e6 + 1_000_000e6);
    }

    function test_reentrancy_isBlocked() public {
        ReentrantToken re = new ReentrantToken();
        re.mint(borrower, 100e18);
        vm.startPrank(borrower);
        re.approve(address(desk), type(uint256).max);
        uint256 rid = desk.openRequest(address(re), 10e18, address(usdc), 10e6, 11e6, DAY, 0, false);
        vm.stopPrank();
        vm.prank(lender);
        uint256 id = desk.fund(rid);

        // during the collateral transfer inside repay, the token calls back into the desk
        re.arm(address(desk), abi.encodeCall(desk.repay, (id)));
        vm.prank(borrower);
        desk.repay(id);
        assertFalse(re.lastCallOk(), "reentrant repay must fail");

        vm.prank(borrower);
        uint256 rid2 = desk.openRequest(address(re), 10e18, address(usdc), 10e6, 11e6, DAY, 0, false);
        re.arm(address(desk), abi.encodeCall(desk.cancelRequest, (rid2)));
        vm.prank(borrower);
        desk.cancelRequest(rid2);
        assertFalse(re.lastCallOk(), "reentrant cancel must fail");
        assertEq(re.balanceOf(address(desk)), desk.escrowed(address(re)));
    }
}

contract RefinanceTest is Base {
    function test_refinance_sameAssetWithSurplus() public {
        uint256 id = _requestLoan(); // owes 1,050 USDC, holds 1,000,000 PUMP
        LienDesk.Offer memory o = _offer(lender2, address(pump), address(usdc), 1_000_000e6, 1_200e6, 1_260e6);
        bytes memory sig = _sign(lender2Key, o);

        uint256 before = usdc.balanceOf(borrower);
        uint256 pumpBefore = pump.balanceOf(borrower);
        vm.prank(borrower);
        uint256 newId = desk.refinance(id, o, sig, 1_200e6, false);

        // 1,200 less 6 fee is 1,194, less the old 1,050 leaves 144
        assertEq(usdc.balanceOf(borrower), before + 144e6);
        assertEq(pump.balanceOf(borrower), pumpBefore, "collateral stays in escrow");
        assertEq(uint8(_status(id)), uint8(LienDesk.Status.Repaid));
        assertEq(uint8(_status(newId)), uint8(LienDesk.Status.Active));
        assertEq(note.ownerOf(newId), lender2);
        assertEq(desk.escrowed(address(pump)), 1_000_000e6);
        assertEq(desk.escrowed(address(usdc)), 1_050e6);
        assertEq(desk.feesAccrued(address(usdc)), 5e6 + 6e6);

        // the old lender collects in full
        uint256 lBefore = usdc.balanceOf(lender);
        vm.prank(lender);
        desk.claim(id, lender, false);
        assertEq(usdc.balanceOf(lender), lBefore + 1_050e6);
        _assertSolvent(address(usdc));
        _assertSolvent(address(pump));
    }

    function test_refinance_sameAssetWithShortfall() public {
        uint256 id = _requestLoan();
        LienDesk.Offer memory o = _offer(lender2, address(pump), address(usdc), 1_000_000e6, 800e6, 830e6);
        bytes memory sig = _sign(lender2Key, o);
        uint256 before = usdc.balanceOf(borrower);
        vm.prank(borrower);
        desk.refinance(id, o, sig, 800e6, false);
        // 800 less 4 fee is 796, the borrower adds 254 to reach 1,050
        assertEq(usdc.balanceOf(borrower), before - 254e6);
        assertEq(desk.escrowed(address(usdc)), 1_050e6);
        _assertSolvent(address(usdc));
    }

    function test_refinance_collateralTopUpAndRelease() public {
        uint256 id = _requestLoan();
        // new lender wants more collateral for the same money
        LienDesk.Offer memory more = _offer(lender2, address(pump), address(usdc), 1_500_000e6, 1_100e6, 1_150e6);
        bytes memory sig = _sign(lender2Key, more);
        uint256 pumpBefore = pump.balanceOf(borrower);
        vm.prank(borrower);
        uint256 id2 = desk.refinance(id, more, sig, 1_100e6, false);
        assertEq(pump.balanceOf(borrower), pumpBefore - 500_000e6);
        assertEq(desk.escrowed(address(pump)), 1_500_000e6);

        // then a lender who asks for less: the difference comes back
        LienDesk.Offer memory less = _offer(lender, address(pump), address(usdc), 600_000e6, 1_200e6, 1_230e6);
        bytes memory sig2 = _sign(lenderKey, less);
        vm.prank(borrower);
        desk.refinance(id2, less, sig2, 1_200e6, false);
        assertEq(pump.balanceOf(borrower), pumpBefore - 500_000e6 + 900_000e6);
        assertEq(desk.escrowed(address(pump)), 600_000e6);
        _assertSolvent(address(pump));
        _assertSolvent(address(usdc));
    }

    function test_refinance_toAnotherAsset() public {
        uint256 id = _requestLoan(); // owes 1,050 USDC
        LienDesk.Offer memory o = _offer(lender2, address(pump), address(whype), 1_000_000e6, 20 ether, 21 ether);
        bytes memory sig = _sign(lender2Key, o);
        uint256 usdcBefore = usdc.balanceOf(borrower);
        uint256 nativeBefore = borrower.balance;
        vm.prank(borrower);
        uint256 newId = desk.refinance(id, o, sig, 20 ether, true);
        assertEq(usdc.balanceOf(borrower), usdcBefore - 1_050e6, "old loan is paid in its own asset");
        assertEq(borrower.balance, nativeBefore + 19.9 ether);
        (,,,,, address asset,,,) = desk.loans(newId);
        assertEq(asset, address(whype));
        _assertSolvent(address(usdc));
        _assertSolvent(address(whype));
    }

    function test_refinance_hypeShortfallPaidWithValue() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(purr), 1_000e18, address(whype), 10 ether, 11 ether, DAY, 0, false);
        vm.prank(lender);
        uint256 id = desk.fund(rid);
        LienDesk.Offer memory o = _offer(lender2, address(purr), address(whype), 1_000e18, 10 ether, 10.5 ether);
        bytes memory sig = _sign(lender2Key, o);
        // net 9.95, owes 11, shortfall 1.05
        vm.prank(borrower);
        vm.expectRevert(LienDesk.WrongValue.selector);
        desk.refinance{value: 1 ether}(id, o, sig, 10 ether, false);
        uint256 nativeBefore = borrower.balance;
        vm.prank(borrower);
        desk.refinance{value: 1.05 ether}(id, o, sig, 10 ether, false);
        assertEq(borrower.balance, nativeBefore - 1.05 ether);
        _assertSolvent(address(whype));
    }

    function test_refinance_valueWithSurplusReverts() public {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(purr), 1_000e18, address(whype), 1 ether, 1 ether, DAY, 0, false);
        vm.prank(lender);
        uint256 id = desk.fund(rid);
        LienDesk.Offer memory o = _offer(lender2, address(purr), address(whype), 1_000e18, 10 ether, 10.5 ether);
        bytes memory sig = _sign(lender2Key, o);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.WrongValue.selector);
        desk.refinance{value: 1}(id, o, sig, 10 ether, false);
    }

    function test_refinance_guards() public {
        uint256 id = _requestLoan();
        LienDesk.Offer memory o = _offer(lender2, address(pump), address(usdc), 1_000_000e6, 1_200e6, 1_260e6);
        bytes memory sig = _sign(lender2Key, o);

        vm.prank(stranger);
        vm.expectRevert(LienDesk.NotBorrower.selector);
        desk.refinance(id, o, sig, 1_200e6, false);

        LienDesk.Offer memory other = _offer(lender2, address(purr), address(usdc), 1e18, 1_200e6, 1_260e6);
        bytes memory otherSig = _sign(lender2Key, other);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.BadTerms.selector);
        desk.refinance(id, other, otherSig, 1_200e6, false);

        (,, uint40 deadline,,,,,,) = desk.loans(id);
        vm.warp(uint256(deadline) + 1);
        vm.prank(borrower);
        vm.expectRevert(LienDesk.PastDeadline.selector);
        desk.refinance(id, o, sig, 1_200e6, false);
    }

    function test_refinance_cannotReuseAClosedLoan() public {
        uint256 id = _requestLoan();
        LienDesk.Offer memory o = _offer(lender2, address(pump), address(usdc), 1_000_000e6, 3_000e6, 3_100e6);
        bytes memory sig = _sign(lender2Key, o);
        vm.startPrank(borrower);
        desk.refinance(id, o, sig, 1_200e6, false);
        vm.expectRevert(LienDesk.NotActive.selector);
        desk.refinance(id, o, sig, 1_200e6, false);
        vm.stopPrank();
    }
}

contract FeeAdminTest is Base {
    function _setFeeToken(address token, uint256 hold) internal {
        vm.prank(address(timelock));
        desk.setFeeToken(token, hold);
    }

    function test_fee_isHalfAPercent() public view {
        assertEq(desk.FEE_BPS(), 50);
        assertEq(desk.feeFor(borrower, 1_000e6), 5e6);
        assertEq(desk.feeFor(borrower, 199), 0); // rounds down
        assertEq(desk.feeFor(borrower, 200), 1);
    }

    function test_fee_waivedForHolders() public {
        _setFeeToken(address(lien), 10_000e18);
        assertEq(desk.feeFor(borrower, 1_000e6), 5e6);
        lien.mint(borrower, 9_999e18);
        assertEq(desk.feeFor(borrower, 1_000e6), 5e6);
        lien.mint(borrower, 1e18);
        assertEq(desk.feeFor(borrower, 1_000e6), 0);

        uint256 before = usdc.balanceOf(borrower);
        _requestLoan();
        assertEq(usdc.balanceOf(borrower), before + 1_000e6, "holder borrows without a fee");
        assertEq(desk.feesAccrued(address(usdc)), 0);
    }

    function test_fee_hostileTokenNeverBlocksALoan() public {
        HostileBalanceToken bad = new HostileBalanceToken();
        _setFeeToken(address(bad), 1);
        for (uint8 mode; mode < 3; ++mode) {
            bad.setMode(mode);
            assertEq(desk.feeFor(borrower, 1_000e6), 5e6);
            uint256 id = _requestLoan();
            vm.prank(borrower);
            desk.repay(id);
        }
        bad.setMode(3);
        assertEq(desk.feeFor(borrower, 1_000e6), 0);
        // an address with no code at all
        _setFeeToken(address(0xBEEF), 1);
        assertEq(desk.feeFor(borrower, 1_000e6), 5e6);
        _requestLoan();
    }

    function test_sweepFees_sendsOnlyFees() public {
        uint256 id = _requestLoan();
        vm.prank(borrower);
        desk.repay(id); // 1,050 USDC now waits for the lender
        assertEq(usdc.balanceOf(address(desk)), 1_055e6);

        vm.prank(stranger);
        uint256 swept = desk.sweepFees(address(usdc));
        assertEq(swept, 5e6);
        assertEq(usdc.balanceOf(feeWallet), 5e6);
        assertEq(usdc.balanceOf(address(desk)), 1_050e6, "escrow is untouched");
        assertEq(desk.sweepFees(address(usdc)), 0);
        assertEq(desk.sweepFees(address(pump)), 0, "collateral can never be swept");
        _assertSolvent(address(usdc));
    }

    function test_admin_onlyTimelock() public {
        address[3] memory callers = [owner, guardian, stranger];
        for (uint256 i; i < callers.length; ++i) {
            vm.startPrank(callers[i]);
            vm.expectRevert(LienDesk.NotAdmin.selector);
            desk.setFeeToken(address(lien), 1);
            vm.expectRevert(LienDesk.NotAdmin.selector);
            desk.setFeeRecipient(stranger);
            vm.expectRevert(LienDesk.NotAdmin.selector);
            desk.setGuardian(stranger);
            vm.stopPrank();
        }
        vm.prank(address(timelock));
        vm.expectRevert(LienDesk.ZeroAddress.selector);
        desk.setFeeRecipient(address(0));
    }

    function test_admin_changesGoThroughTheTimelock() public {
        bytes memory data = abi.encodeCall(desk.setFeeToken, (address(lien), 5e18));
        vm.prank(owner);
        timelock.schedule(address(desk), 0, data, bytes32(0), bytes32(0), 1 days);
        vm.prank(owner);
        vm.expectRevert();
        timelock.execute(address(desk), 0, data, bytes32(0), bytes32(0));
        vm.warp(block.timestamp + 1 days);
        vm.prank(owner);
        timelock.execute(address(desk), 0, data, bytes32(0), bytes32(0));
        assertEq(desk.feeToken(), address(lien));
        assertEq(desk.feeFreeHold(), 5e18);
    }

    function test_pause_blocksOnlyNewLoans() public {
        // state made before the pause
        uint256 active = _requestLoan();
        uint256 toRefi = _requestLoan();
        uint256 toSeize = _requestLoan();
        vm.prank(borrower);
        uint256 openReq = desk.openRequest(address(pump), 1e6, address(usdc), 1e6, 1e6, DAY, 0, false);
        LienDesk.Offer memory o = _offer(lender2, address(pump), address(usdc), 1_000_000e6, 5_000e6, 5_200e6);
        bytes memory sig = _sign(lender2Key, o);

        vm.prank(stranger);
        vm.expectRevert(LienDesk.NotGuardian.selector);
        desk.setPaused(true);
        vm.prank(guardian);
        desk.setPaused(true);
        assertTrue(desk.paused());

        // new business stops
        vm.startPrank(borrower);
        vm.expectRevert(LienDesk.Paused.selector);
        desk.openRequest(address(pump), 1e6, address(usdc), 1e6, 1e6, DAY, 0, false);
        vm.expectRevert(LienDesk.Paused.selector);
        desk.accept(o, sig, 1_000e6, false);
        vm.stopPrank();
        vm.prank(lender);
        vm.expectRevert(LienDesk.Paused.selector);
        desk.fund(openReq);

        // everything about existing positions keeps working
        vm.startPrank(borrower);
        desk.cancelRequest(openReq);
        desk.repay(active);
        desk.refinance(toRefi, o, sig, 1_200e6, false);
        vm.stopPrank();
        vm.startPrank(lender);
        desk.claim(active, lender, false);
        desk.claim(toRefi, lender, false);
        (,, uint40 deadline,,,,,,) = desk.loans(toSeize);
        vm.warp(uint256(deadline) + 1);
        desk.claim(toSeize, lender, false);
        desk.cancelAllOffers();
        vm.stopPrank();
        desk.sweepFees(address(usdc));

        // the timelock can lift the pause as well
        vm.prank(address(timelock));
        desk.setPaused(false);
        assertFalse(desk.paused());
        _assertSolvent(address(usdc));
        _assertSolvent(address(pump));
    }

    function test_constructor_guards() public {
        vm.expectRevert(LienDesk.ZeroAddress.selector);
        new LienDesk(address(0), guardian, feeWallet, address(usdc), address(whype), address(note), DAY, 90 * DAY);
        vm.expectRevert(LienDesk.BadDuration.selector);
        new LienDesk(address(timelock), guardian, feeWallet, address(usdc), address(whype), address(note), 0, DAY);
        // a note that belongs to another desk is refused
        vm.expectRevert(LienDesk.ZeroAddress.selector);
        new LienDesk(
            address(timelock), guardian, feeWallet, address(usdc), address(whype), address(note), DAY, 90 * DAY
        );
    }
}

contract NoteMarketTest is Base {
    function test_note_onlyDeskMints() public {
        vm.prank(stranger);
        vm.expectRevert(LienNote.NotDesk.selector);
        note.mint(stranger, 77);
        uint256 id = _requestLoan();
        vm.prank(lender);
        vm.expectRevert(LienNote.NotDesk.selector);
        note.burn(id);
        assertEq(note.desk(), address(desk));
        assertEq(note.name(), "Lien Note");
    }

    function test_note_tokenURI() public {
        uint256 id = _requestLoan();
        string memory uri = note.tokenURI(id);
        bytes memory b = bytes(uri);
        bytes memory prefix = bytes("data:application/json;base64,");
        assertGt(b.length, prefix.length + 200);
        for (uint256 i; i < prefix.length; ++i) {
            assertEq(b[i], prefix[i]);
        }
        vm.expectRevert(abi.encodeWithSelector(IERC721Errors.ERC721NonexistentToken.selector, 999));
        note.tokenURI(999);
    }

    function test_note_tokenURI_survivesOddTokens() public {
        MockToken odd = new MockToken("x", '<script>"&', 0);
        odd.mint(borrower, 100);
        vm.startPrank(borrower);
        odd.approve(address(desk), 100);
        uint256 rid = desk.openRequest(address(odd), 100, address(usdc), 1e6, 1e6, DAY, 0, false);
        vm.stopPrank();
        vm.prank(lender);
        uint256 id = desk.fund(rid);
        string memory uri = note.tokenURI(id);
        assertGt(bytes(uri).length, 100);
    }

    function test_market_listAndBuy() public {
        uint256 id = _requestLoan();
        vm.startPrank(lender);
        note.approve(address(market), id);
        market.list(id, address(usdc), 1_020e6);
        vm.stopPrank();
        assertTrue(market.live(id));

        vm.startPrank(lender2);
        usdc.approve(address(market), type(uint256).max);
        vm.expectRevert(LienNoteMarket.ListingChanged.selector);
        market.buy(id, address(usdc), 1_000e6);
        uint256 sellerBefore = usdc.balanceOf(lender);
        market.buy(id, address(usdc), 1_020e6);
        vm.stopPrank();

        assertEq(note.ownerOf(id), lender2);
        assertEq(usdc.balanceOf(lender), sellerBefore + 1_020e6);
        assertEq(usdc.balanceOf(address(market)), 0, "the market holds nothing");
        assertFalse(market.live(id));

        // the buyer now collects the repayment
        vm.prank(borrower);
        desk.repay(id);
        vm.prank(lender2);
        desk.claim(id, lender2, false);
    }

    function test_market_guards() public {
        uint256 id = _requestLoan();
        vm.prank(stranger);
        vm.expectRevert(LienNoteMarket.NotHolder.selector);
        market.list(id, address(usdc), 1);
        vm.startPrank(lender);
        vm.expectRevert(LienNoteMarket.BadAsset.selector);
        market.list(id, address(pump), 1);
        vm.expectRevert(LienNoteMarket.BadPrice.selector);
        market.list(id, address(usdc), 0);
        note.approve(address(market), id);
        market.list(id, address(usdc), 10e6);
        vm.stopPrank();

        vm.prank(stranger);
        vm.expectRevert(LienNoteMarket.NotHolder.selector);
        market.unlist(id);

        // the seller moves the note away: the listing is dead
        vm.prank(lender);
        note.transferFrom(lender, stranger, id);
        assertFalse(market.live(id));
        vm.startPrank(lender2);
        usdc.approve(address(market), type(uint256).max);
        vm.expectRevert(LienNoteMarket.NotListed.selector);
        market.buy(id, address(usdc), 10e6);
        vm.expectRevert(LienNoteMarket.NotListed.selector);
        market.buy(999, address(usdc), 10e6);
        vm.stopPrank();

        vm.prank(lender);
        market.unlist(id);
    }
}
