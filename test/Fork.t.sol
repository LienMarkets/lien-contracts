// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {LienDesk} from "../src/LienDesk.sol";
import {LienNote} from "../src/LienNote.sol";

interface IWHYPE is IERC20 {
    function deposit() external payable;
}

/// @notice Runs the desk against the real tokens on a HyperEVM fork.
///         Skipped unless HYPEREVM_RPC_URL is set.
contract ForkTest is Test {
    address internal constant USDC = 0xb88339CB7199b77E23DB6E890353E22632Ba630f;
    address internal constant WHYPE = 0x5555555555555555555555555555555555555555;
    address internal constant UPUMP = 0x27eC642013bcB3D80CA3706599D3cdA04F6f4452;
    address internal constant UFART = 0x3B4575E689DEd21CAAD31d64C4df1f10F3B2CedF;
    address internal constant PENGU = 0xFa44C2634fF17CBE26dc3007D36BD61c79068c14;
    address internal constant PURR = 0x9b498C3c8A0b8CD8BA1D9851d40D186F1872b44E;

    LienDesk internal desk;
    LienNote internal note;
    address internal borrower = makeAddr("borrower");
    uint256 internal lenderKey = 0xA11CE;
    address internal lender;
    bool internal live;

    function setUp() public {
        string memory url = vm.envOr("HYPEREVM_RPC_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url);
        live = true;
        lender = vm.addr(lenderKey);

        address[] memory who = new address[](1);
        who[0] = address(this);
        TimelockController timelock = new TimelockController(1 days, who, who, address(0));
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        note = new LienNote(predicted);
        desk = new LienDesk(address(timelock), address(this), address(0xFEE), USDC, WHYPE, address(note), 1 days, 90 days);

        deal(USDC, lender, 10_000e6);
        deal(USDC, borrower, 10_000e6);
        vm.deal(lender, 100 ether);
        vm.deal(borrower, 100 ether);
        vm.startPrank(lender);
        IWHYPE(WHYPE).deposit{value: 50 ether}();
        IERC20(USDC).approve(address(desk), type(uint256).max);
        IERC20(WHYPE).approve(address(desk), type(uint256).max);
        vm.stopPrank();
        vm.prank(borrower);
        IERC20(USDC).approve(address(desk), type(uint256).max);
    }

    function _solvent(address token) internal view {
        assertEq(IERC20(token).balanceOf(address(desk)), desk.escrowed(token) + desk.feesAccrued(token));
    }

    /// Every launch coin goes through a full loan: lock, fund, repay, collect.
    function test_fork_everyLaunchCoin_requestRepayClaim() public {
        if (!live) return;
        address[4] memory coins = [UPUMP, UFART, PENGU, PURR];
        for (uint256 i; i < coins.length; ++i) {
            address coin = coins[i];
            uint256 amount = 1_000 * 10 ** IERC20Metadata(coin).decimals();
            deal(coin, borrower, amount);
            vm.startPrank(borrower);
            IERC20(coin).approve(address(desk), amount);
            uint256 rid = desk.openRequest(coin, amount, USDC, 50e6, 52e6, 7 days, 0, false);
            vm.stopPrank();
            assertEq(IERC20(coin).balanceOf(address(desk)), amount, "collateral arrived in full");

            uint256 before = IERC20(USDC).balanceOf(borrower);
            vm.prank(lender);
            uint256 id = desk.fund(rid);
            assertEq(IERC20(USDC).balanceOf(borrower), before + 49.75e6);

            assertGt(bytes(note.tokenURI(id)).length, 200, "note renders with the real token");

            vm.prank(borrower);
            desk.repay(id);
            assertEq(IERC20(coin).balanceOf(borrower), amount, "collateral returned in full");

            uint256 lBefore = IERC20(USDC).balanceOf(lender);
            vm.prank(lender);
            desk.claim(id, lender, false);
            assertEq(IERC20(USDC).balanceOf(lender), lBefore + 52e6);
            _solvent(coin);
        }
        _solvent(USDC);
    }

    /// A signed HYPE offer, native payout, a refinance into USDC and a seizure.
    function test_fork_offerRefinanceSeize() public {
        if (!live) return;
        deal(UPUMP, borrower, 5_000_000e6);
        vm.prank(borrower);
        IERC20(UPUMP).approve(address(desk), type(uint256).max);

        LienDesk.Offer memory o = LienDesk.Offer({
            lender: lender,
            taker: address(0),
            collateral: UPUMP,
            asset: WHYPE,
            collateralAmount: 2_000_000e6,
            principal: 10 ether,
            buyback: 10.4 ether,
            minPrincipal: 1 ether,
            duration: 14 days,
            expiry: uint40(block.timestamp + 1 days),
            epoch: 0,
            salt: 7
        });
        bytes memory sig = _sign(o);

        uint256 nativeBefore = borrower.balance;
        vm.prank(borrower);
        uint256 id = desk.accept(o, sig, 5 ether, true);
        assertEq(borrower.balance, nativeBefore + 4.975 ether, "native HYPE paid out");
        assertEq(IERC20(UPUMP).balanceOf(address(desk)), 1_000_000e6);

        // roll into a USDC offer from the same lender
        LienDesk.Offer memory o2 = o;
        o2.asset = USDC;
        o2.collateralAmount = 1_000_000e6;
        o2.principal = 400e6;
        o2.buyback = 412e6;
        o2.minPrincipal = 0;
        o2.salt = 8;
        bytes memory sig2 = _sign(o2);
        vm.prank(borrower);
        uint256 id2 = desk.refinance{value: 5.2 ether}(id, o2, sig2, 400e6, false);

        uint256 lenderNative = lender.balance;
        vm.prank(lender);
        desk.claim(id, lender, true);
        assertEq(lender.balance, lenderNative + 5.2 ether, "old loan paid in HYPE");

        // nobody repays the second loan
        vm.warp(block.timestamp + 14 days + 1);
        vm.prank(lender);
        desk.claim(id2, lender, false);
        assertEq(IERC20(UPUMP).balanceOf(lender), 1_000_000e6, "lender keeps the collateral");
        _solvent(UPUMP);
        _solvent(USDC);
        _solvent(WHYPE);
        assertEq(address(desk).balance, 0);
    }

    function _sign(LienDesk.Offer memory o) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(lenderKey, desk.hashOffer(o));
        return abi.encodePacked(r, s, v);
    }
}

interface IERC20Metadata {
    function decimals() external view returns (uint8);
}
