// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {LienDesk} from "../../src/LienDesk.sol";
import {LienNote} from "../../src/LienNote.sol";
import {LienNoteMarket} from "../../src/LienNoteMarket.sol";
import {MockToken, MockWHYPE, BlockableToken} from "./Mocks.sol";

abstract contract Base is Test {
    uint40 internal constant DAY = 1 days;

    TimelockController internal timelock;
    LienDesk internal desk;
    LienNote internal note;
    LienNoteMarket internal market;

    BlockableToken internal usdc;
    MockWHYPE internal whype;
    MockToken internal pump; // 6 decimals
    MockToken internal purr; // 18 decimals
    MockToken internal lien; // fee waiver token

    address internal owner = makeAddr("owner");
    address internal guardian = makeAddr("guardian");
    address internal feeWallet = makeAddr("feeWallet");
    address internal borrower = makeAddr("borrower");
    address internal stranger = makeAddr("stranger");
    uint256 internal lenderKey = 0xA11CE;
    uint256 internal lender2Key = 0xB0B;
    address internal lender;
    address internal lender2;

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        lender = vm.addr(lenderKey);
        lender2 = vm.addr(lender2Key);

        usdc = new BlockableToken("USD Coin", "USDC", 6);
        whype = new MockWHYPE();
        pump = new MockToken("Pump", "UPUMP", 6);
        purr = new MockToken("Purr", "PURR", 18);
        lien = new MockToken("Lien", "LIEN", 18);

        address[] memory who = new address[](1);
        who[0] = owner;
        timelock = new TimelockController(1 days, who, who, address(0));

        (desk, note, market) = _deploy(address(usdc), DAY, 90 * DAY);

        address[4] memory users = [borrower, lender, lender2, stranger];
        for (uint256 i; i < users.length; ++i) {
            address u = users[i];
            usdc.mint(u, 1_000_000e6);
            pump.mint(u, 1_000_000_000e6);
            purr.mint(u, 1_000_000e18);
            vm.deal(u, 2_000 ether);
            vm.startPrank(u);
            whype.deposit{value: 1_000 ether}();
            usdc.approve(address(desk), type(uint256).max);
            whype.approve(address(desk), type(uint256).max);
            pump.approve(address(desk), type(uint256).max);
            purr.approve(address(desk), type(uint256).max);
            vm.stopPrank();
        }
    }

    function _deploy(address usdc_, uint40 minD, uint40 maxD)
        internal
        returns (LienDesk d, LienNote n, LienNoteMarket m)
    {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        n = new LienNote(predicted);
        d = new LienDesk(address(timelock), guardian, feeWallet, usdc_, address(whype), address(n), minD, maxD);
        require(address(d) == predicted, "desk address");
        m = new LienNoteMarket(address(n), usdc_, address(whype));
    }

    // ---------------------------------------------------------------- helpers

    function _offer(address lender_, address collateral, address asset, uint256 cAmt, uint256 principal, uint256 buyback)
        internal
        view
        returns (LienDesk.Offer memory o)
    {
        o = LienDesk.Offer({
            lender: lender_,
            taker: address(0),
            collateral: collateral,
            asset: asset,
            collateralAmount: cAmt,
            principal: principal,
            buyback: buyback,
            minPrincipal: 0,
            duration: 7 * DAY,
            expiry: uint40(block.timestamp + 30 days),
            epoch: desk.epoch(lender_),
            salt: 1
        });
    }

    function _sign(uint256 key, LienDesk.Offer memory o) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, desk.hashOffer(o));
        return abi.encodePacked(r, s, v);
    }

    /// @dev A funded USDC loan from a borrower request: 1,000,000 PUMP for 1,000 USDC, 1,050 back.
    function _requestLoan() internal returns (uint256 loanId) {
        vm.prank(borrower);
        uint256 rid = desk.openRequest(address(pump), 1_000_000e6, address(usdc), 1_000e6, 1_050e6, 7 * DAY, 0, false);
        vm.prank(lender);
        loanId = desk.fund(rid);
    }

    function _status(uint256 loanId) internal view returns (LienDesk.Status s) {
        (,,, s,,,,,) = desk.loans(loanId);
    }

    function _assertSolvent(address token) internal view {
        assertEq(
            MockToken(token).balanceOf(address(desk)),
            desk.escrowed(token) + desk.feesAccrued(token),
            "desk balance must equal escrow plus fees"
        );
    }
}
