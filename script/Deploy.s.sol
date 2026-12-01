// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {LienDesk} from "../src/LienDesk.sol";
import {LienNote} from "../src/LienNote.sol";
import {LienNoteMarket} from "../src/LienNoteMarket.sol";

/// @notice Deploys the timelock, the note, the desk and the note market, in that order.
///         The note is given the desk's address before the desk exists, so the two can point
///         at each other without any setter.
///
///   ADMIN_OWNER     wallet that proposes and executes through the timelock
///   GUARDIAN        wallet that can pause new loans (defaults to ADMIN_OWNER)
///   FEE_RECIPIENT   wallet that receives swept fees
///   USDC, WHYPE     loan assets
///   TIMELOCK_DELAY  seconds (default 86400)
///   MIN_DURATION    seconds (default 86400), MAX_DURATION seconds (default 7776000)
///   DEPLOY_TAG      file name under deployments/ (default "hyperevm")
contract Deploy is Script {
    struct Cfg {
        address owner;
        address guardian;
        address feeRecipient;
        address usdc;
        address whype;
        uint256 delay;
        uint40 minD;
        uint40 maxD;
    }

    struct Out {
        address timelock;
        address note;
        address desk;
        address market;
    }

    function run() external {
        Cfg memory c;
        c.owner = vm.envAddress("ADMIN_OWNER");
        c.guardian = vm.envOr("GUARDIAN", c.owner);
        c.feeRecipient = vm.envAddress("FEE_RECIPIENT");
        c.usdc = vm.envAddress("USDC");
        c.whype = vm.envAddress("WHYPE");
        c.delay = vm.envOr("TIMELOCK_DELAY", uint256(1 days));
        c.minD = uint40(vm.envOr("MIN_DURATION", uint256(1 days)));
        c.maxD = uint40(vm.envOr("MAX_DURATION", uint256(90 days)));

        Out memory o = _deploy(c);
        _write(c, o);

        console2.log("timelock", o.timelock);
        console2.log("note    ", o.note);
        console2.log("desk    ", o.desk);
        console2.log("market  ", o.market);
    }

    function _deploy(Cfg memory c) private returns (Out memory o) {
        address[] memory who = new address[](1);
        who[0] = c.owner;

        // The key comes from the environment so it never appears on a command line.
        uint256 pk = vm.envOr("DEPLOYER_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        o.timelock = address(new TimelockController(c.delay, who, who, address(0)));
        address predictedDesk = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 1);
        o.note = address(new LienNote(predictedDesk));
        o.desk = address(
            new LienDesk(o.timelock, c.guardian, c.feeRecipient, c.usdc, c.whype, o.note, c.minD, c.maxD)
        );
        require(o.desk == predictedDesk, "desk address mismatch");
        o.market = address(new LienNoteMarket(o.note, c.usdc, c.whype));
        vm.stopBroadcast();
    }

    function _write(Cfg memory c, Out memory o) private {
        string memory k = "deployment";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", block.number);
        vm.serializeAddress(k, "timelock", o.timelock);
        vm.serializeUint(k, "timelockDelay", c.delay);
        vm.serializeAddress(k, "adminOwner", c.owner);
        vm.serializeAddress(k, "guardian", c.guardian);
        vm.serializeAddress(k, "feeRecipient", c.feeRecipient);
        vm.serializeAddress(k, "usdc", c.usdc);
        vm.serializeAddress(k, "whype", c.whype);
        vm.serializeUint(k, "minDuration", c.minD);
        vm.serializeUint(k, "maxDuration", c.maxD);
        vm.serializeAddress(k, "note", o.note);
        vm.serializeAddress(k, "desk", o.desk);
        string memory json = vm.serializeAddress(k, "market", o.market);
        string memory tag = vm.envOr("DEPLOY_TAG", string("hyperevm"));
        vm.writeJson(json, string.concat("./deployments/", tag, ".json"));
    }
}
