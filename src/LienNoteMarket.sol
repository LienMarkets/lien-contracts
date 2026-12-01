// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Lien Note Market
/// @notice A plain place to sell a loan note at a fixed price. It never holds a note or any
///         money: the note stays in the seller's wallet until the sale, and the buyer pays the
///         seller directly in the same transaction. It has no admin and takes no fee.
contract LienNoteMarket is ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct Listing {
        address seller;
        address asset;
        uint256 price;
    }

    IERC721 public immutable note;
    address public immutable usdc;
    address public immutable whype;

    mapping(uint256 => Listing) public listings;

    event Listed(uint256 indexed noteId, address indexed seller, address asset, uint256 price);
    event Unlisted(uint256 indexed noteId);
    event Sold(uint256 indexed noteId, address indexed seller, address indexed buyer, address asset, uint256 price);

    error NotHolder();
    error BadAsset();
    error BadPrice();
    error NotListed();
    error ListingChanged();

    constructor(address note_, address usdc_, address whype_) {
        note = IERC721(note_);
        usdc = usdc_;
        whype = whype_;
    }

    /// @notice List a note you hold. Approve this contract for the note first.
    function list(uint256 noteId, address asset, uint256 price) external {
        if (note.ownerOf(noteId) != msg.sender) revert NotHolder();
        if (asset != usdc && asset != whype) revert BadAsset();
        if (price == 0) revert BadPrice();
        listings[noteId] = Listing(msg.sender, asset, price);
        emit Listed(noteId, msg.sender, asset, price);
    }

    function unlist(uint256 noteId) external {
        if (listings[noteId].seller != msg.sender) revert NotHolder();
        delete listings[noteId];
        emit Unlisted(noteId);
    }

    /// @notice Buy a listed note. `asset` and `price` must match the listing, so the terms
    ///         cannot change under the buyer.
    function buy(uint256 noteId, address asset, uint256 price) external nonReentrant {
        Listing memory l = listings[noteId];
        if (l.seller == address(0)) revert NotListed();
        if (l.asset != asset || l.price != price) revert ListingChanged();
        if (note.ownerOf(noteId) != l.seller) revert NotListed();
        delete listings[noteId];
        IERC20(asset).safeTransferFrom(msg.sender, l.seller, price);
        note.transferFrom(l.seller, msg.sender, noteId);
        emit Sold(noteId, l.seller, msg.sender, asset, price);
    }

    /// @notice True when the listing can be bought right now.
    function live(uint256 noteId) external view returns (bool) {
        Listing memory l = listings[noteId];
        if (l.seller == address(0)) return false;
        try note.ownerOf(noteId) returns (address holder) {
            return holder == l.seller
                && (note.getApproved(noteId) == address(this) || note.isApprovedForAll(l.seller, address(this)));
        } catch {
            return false;
        }
    }
}
