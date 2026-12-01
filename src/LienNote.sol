// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Base64} from "@openzeppelin/contracts/utils/Base64.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

interface ILienDeskLoans {
    function loans(uint256 id)
        external
        view
        returns (
            address borrower,
            uint40 start,
            uint40 deadline,
            uint8 status,
            address collateral,
            address asset,
            uint256 collateralAmount,
            uint256 principal,
            uint256 buyback
        );
}

/// @title Lien Note
/// @notice One token per loan, held by the lender. Whoever holds it collects the buyback when
///         the borrower repays, or the collateral when they do not. Only the desk can mint and
///         burn. The picture and the data are built onchain from the loan itself.
contract LienNote is ERC721 {
    using Strings for uint256;

    address public immutable desk;

    error NotDesk();

    constructor(address desk_) ERC721("Lien Note", "LIEN-NOTE") {
        desk = desk_;
    }

    modifier onlyDesk() {
        if (msg.sender != desk) revert NotDesk();
        _;
    }

    function mint(address to, uint256 id) external onlyDesk {
        _mint(to, id);
    }

    function burn(uint256 id) external onlyDesk {
        _burn(id);
    }

    function tokenURI(uint256 id) public view override returns (string memory) {
        _requireOwned(id);
        (,, uint40 deadline, uint8 status, address collateral, address asset, uint256 amount,, uint256 buyback) =
            ILienDeskLoans(desk).loans(id);

        string memory cSym = _symbol(collateral);
        string memory aSym = _symbol(asset);
        string memory cAmt = _format(amount, _decimals(collateral));
        string memory bAmt = _format(buyback, _decimals(asset));
        string memory state = status == 2 ? "Repaid" : (block.timestamp > deadline ? "Past deadline" : "Active");

        string memory svg = string.concat(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 300" font-family="monospace">',
            '<rect width="480" height="300" fill="#0d0c0a"/>',
            '<rect x="12" y="12" width="456" height="276" fill="none" stroke="#c9a56a" stroke-width="1"/>',
            '<text x="32" y="56" fill="#c9a56a" font-size="20">LIEN NOTE ',
            id.toString(),
            '</text><text x="32" y="112" fill="#8d877b" font-size="12">HOLDS</text>',
            '<text x="32" y="136" fill="#f1ece2" font-size="18">',
            cAmt,
            " ",
            cSym,
            '</text><text x="32" y="184" fill="#8d877b" font-size="12">BUYBACK</text>',
            '<text x="32" y="208" fill="#f1ece2" font-size="18">',
            bAmt,
            " ",
            aSym
        );
        svg = string.concat(
            svg,
            '</text><text x="32" y="262" fill="#8d877b" font-size="12">',
            state,
            ", deadline ",
            uint256(deadline).toString(),
            "</text></svg>"
        );

        string memory json = string.concat(
            '{"name":"Lien Note ',
            id.toString(),
            '","description":"The holder of this note collects the buyback if the borrower repays by the deadline, or the collateral if they do not.",',
            '"attributes":[{"trait_type":"Collateral","value":"',
            cSym,
            '"},{"trait_type":"Collateral amount","value":"',
            cAmt,
            '"},{"trait_type":"Buyback","value":"',
            bAmt,
            " ",
            aSym
        );
        json = string.concat(
            json,
            '"},{"trait_type":"Status","value":"',
            state,
            '"},{"display_type":"date","trait_type":"Deadline","value":',
            uint256(deadline).toString(),
            '}],"image":"data:image/svg+xml;base64,',
            Base64.encode(bytes(svg)),
            '"}'
        );
        return string.concat("data:application/json;base64,", Base64.encode(bytes(json)));
    }

    /// @dev Token symbols come from contracts nobody vetted, so only plain characters are kept.
    function _symbol(address token) private view returns (string memory) {
        (bool ok, bytes memory ret) = token.staticcall{gas: 60_000}(abi.encodeWithSignature("symbol()"));
        if (!ok || ret.length < 96) return "TOKEN";
        bytes memory raw = bytes(abi.decode(ret, (string)));
        uint256 n = raw.length > 12 ? 12 : raw.length;
        if (n == 0) return "TOKEN";
        bytes memory out = new bytes(n);
        for (uint256 i; i < n; ++i) {
            bytes1 c = raw[i];
            bool plain = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
            out[i] = plain ? c : bytes1("-");
        }
        return string(out);
    }

    function _decimals(address token) private view returns (uint8) {
        (bool ok, bytes memory ret) = token.staticcall{gas: 60_000}(abi.encodeWithSignature("decimals()"));
        if (!ok || ret.length != 32) return 18;
        uint256 d = abi.decode(ret, (uint256));
        return d > 36 ? 18 : uint8(d);
    }

    /// @dev Whole part plus up to four decimals, cut off rather than rounded.
    function _format(uint256 value, uint8 decimals_) private pure returns (string memory) {
        uint256 unit = 10 ** decimals_;
        uint256 whole = value / unit;
        uint256 frac = decimals_ >= 4 ? (value % unit) / (10 ** (decimals_ - 4)) : (value % unit) * (10 ** (4 - decimals_));
        if (frac == 0) return whole.toString();
        bytes memory f = bytes((10_000 + frac).toString());
        uint256 end = 5;
        while (end > 1 && f[end - 1] == "0") --end;
        bytes memory out = new bytes(end - 1);
        for (uint256 i = 1; i < end; ++i) {
            out[i - 1] = f[i];
        }
        return string.concat(whole.toString(), ".", string(out));
    }
}
