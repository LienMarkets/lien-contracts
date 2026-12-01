// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {LienDesk} from "../src/LienDesk.sol";
import {LienNote} from "../src/LienNote.sol";

interface IMeta {
    function decimals() external view returns (uint8);
    function symbol() external view returns (string memory);
}

/// @notice Vets candidate collateral tokens on a fork of any chain: each one goes through a
///         full loan against the chain's stable asset, both the repaid and the forfeited way.
///         Set VET_RPC_URL, VET_STABLE, VET_WRAPPED and VET_TOKENS (comma separated addresses).
///         VET_HOLDERS may name, in the same order, a holder to take each token from.
///         A token that cannot be dealt, or fails any step, is reported and does not stop the rest.
contract ForkVetTest is Test {
    LienDesk internal desk;
    LienNote internal note;
    address internal stable;
    address internal borrower = makeAddr("borrower");
    address internal lender = makeAddr("lender");
    bool internal live;

    function setUp() public {
        string memory url = vm.envOr("VET_RPC_URL", string(""));
        if (bytes(url).length == 0) return;
        vm.createSelectFork(url);
        live = true;
        stable = vm.envAddress("VET_STABLE");
        address[] memory who = new address[](1);
        who[0] = address(this);
        TimelockController timelock = new TimelockController(1 days, who, who, address(0));
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 1);
        note = new LienNote(predicted);
        desk = new LienDesk(address(timelock), address(this), address(0xFEE), stable, vm.envAddress("VET_WRAPPED"), address(note), 1 days, 90 days);
    }

    function cycle(address token, uint256 amount, uint256 principal, address holder) external {
        // Tokens whose balances cannot be written directly are taken from a known holder instead.
        if (holder != address(0)) {
            vm.prank(holder);
            IERC20(token).transfer(borrower, amount * 2);
        } else {
            deal(token, borrower, amount * 2);
        }
        require(IERC20(token).balanceOf(borrower) == amount * 2, "deal did not stick");
        deal(stable, lender, principal * 4);
        deal(stable, borrower, principal * 4);
        vm.startPrank(lender);
        IERC20(stable).approve(address(desk), type(uint256).max);
        vm.stopPrank();
        vm.startPrank(borrower);
        IERC20(stable).approve(address(desk), type(uint256).max);
        IERC20(token).approve(address(desk), type(uint256).max);
        uint256 r1 = desk.openRequest(token, amount, stable, principal, principal + 1, 7 days, 0, false);
        uint256 r2 = desk.openRequest(token, amount, stable, principal, principal + 1, 1 days, 0, false);
        vm.stopPrank();
        require(IERC20(token).balanceOf(address(desk)) == amount * 2, "escrow balance is not exact");

        vm.startPrank(lender);
        uint256 a = desk.fund(r1);
        uint256 b = desk.fund(r2);
        vm.stopPrank();

        vm.prank(borrower);
        desk.repay(a);
        require(IERC20(token).balanceOf(borrower) == amount, "repaid collateral is not exact");
        vm.prank(lender);
        desk.claim(a, lender, false);

        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(lender);
        desk.claim(b, lender, false);
        require(IERC20(token).balanceOf(lender) == amount, "forfeited collateral is not exact");
        require(IERC20(token).balanceOf(address(desk)) == 0, "desk is not empty");
    }

    function test_vet() public {
        if (!live) return;
        address[] memory tokens = vm.envAddress("VET_TOKENS", ",");
        address[] memory holders = vm.envOr("VET_HOLDERS", ",", new address[](0));
        uint256 principal = 50 * 10 ** IMeta(stable).decimals();
        for (uint256 i; i < tokens.length; ++i) {
            address t = tokens[i];
            string memory sym = "?";
            uint8 dec = 18;
            try IMeta(t).symbol() returns (string memory s) {
                sym = s;
            } catch {}
            try IMeta(t).decimals() returns (uint8 d) {
                dec = d;
            } catch {}
            uint256 snap = vm.snapshotState();
            try this.cycle(t, 3 * 10 ** dec, principal, i < holders.length ? holders[i] : address(0)) {
                console2.log("CLEAN ", sym, dec, t);
            } catch Error(string memory reason) {
                console2.log(string.concat("FAIL  ", sym, ": ", reason), t);
            } catch (bytes memory) {
                console2.log(string.concat("FAIL  ", sym, ": reverted"), t);
            }
            vm.revertToState(snap);
        }
    }
}
