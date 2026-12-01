// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

contract MockToken is ERC20 {
    uint8 private immutable _dec;

    constructor(string memory n, string memory s, uint8 d) ERC20(n, s) {
        _dec = d;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Takes 1% of every transfer.
contract TaxToken is MockToken {
    constructor() MockToken("Tax", "TAX", 18) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 cut = value / 100;
            super._update(from, address(0xdead), cut);
            super._update(from, to, value - cut);
        } else {
            super._update(from, to, value);
        }
    }
}

/// @dev A token that can refuse transfers to chosen addresses, like a stablecoin blocklist.
contract BlockableToken is MockToken {
    mapping(address => bool) public blocked;

    constructor(string memory n, string memory s, uint8 d) MockToken(n, s, d) {}

    function setBlocked(address who, bool b) external {
        blocked[who] = b;
    }

    function _update(address from, address to, uint256 value) internal override {
        require(!blocked[to] && !blocked[from], "blocked");
        super._update(from, to, value);
    }
}

/// @dev WETH9-style wrapped native token.
contract MockWHYPE is ERC20 {
    constructor() ERC20("Wrapped HYPE", "WHYPE") {}

    receive() external payable {
        deposit();
    }

    function deposit() public payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok,) = msg.sender.call{value: amount}("");
        require(ok, "send failed");
    }
}

/// @dev A token whose transfers call back into a target, to probe reentrancy.
contract ReentrantToken is MockToken {
    address public target;
    bytes public payload;
    bool public armed;
    bool public lastCallOk;

    constructor() MockToken("Reenter", "RE", 18) {}

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
        armed = true;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (armed) {
            armed = false;
            (lastCallOk,) = target.call(payload);
        }
    }
}

/// @dev A token whose balanceOf burns gas, reverts or returns junk.
contract HostileBalanceToken {
    uint8 public mode; // 0 revert, 1 burn gas, 2 empty return, 3 huge balance

    function setMode(uint8 m) external {
        mode = m;
    }

    function balanceOf(address) external view returns (uint256) {
        if (mode == 0) revert("no");
        if (mode == 1) {
            uint256 x;
            while (true) x++;
        }
        if (mode == 2) {
            assembly {
                return(0, 0)
            }
        }
        return type(uint256).max;
    }
}

/// @dev A contract wallet that signs through ERC-1271 with one owner key.
contract Wallet1271 is IERC1271 {
    address public immutable owner;

    constructor(address owner_) {
        owner = owner_;
    }

    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == owner ? IERC1271.isValidSignature.selector : bytes4(0);
    }

    function approve(address token, address spender, uint256 amount) external {
        ERC20(token).approve(spender, amount);
    }
}

/// @dev Refuses native HYPE.
contract NoReceive {
    function run(address target, bytes calldata data) external payable returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 0x20), mload(ret))
            }
        }
        return ret;
    }
}
