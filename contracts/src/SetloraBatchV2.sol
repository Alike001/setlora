// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

interface ISetloraTokenV2 {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title SetloraBatchV2
/// @notice Atomic, invoice-aware batches paid by the caller in native POT or an ERC-20 asset.
/// @dev Not audited. No custody, administrator, fee or upgrade path.
/// @dev An invoice ID is (series, number), e.g. "ACME-2026-" and 7, unique per payer across ALL
/// tokens. IDs share a bitmap word per 256 numbers because each new storage slot needs a large
/// deposit on Portaldot. Clients must canonicalize IDs; the contract compares raw series bytes.
/// @dev The token is chosen per batch and is NOT vetted here. A verifier must check the event's
/// token against a trusted address: anyone can settle using a worthless token they created.
contract SetloraBatchV2 {
    uint256 public constant MAX_INVOICES = 50;
    uint256 public constant VERSION = 2;
    address public constant NATIVE = address(0);
    /// @dev Portaldot POT has 14 native decimals while EVM values use 18. Finer amounts cannot be
    /// represented exactly by the native ledger, so they are refused instead of being rounded.
    uint256 public constant NATIVE_UNIT = 10_000;

    struct Payment {
        bytes32 series;
        uint256 number;
        address recipient;
        uint256 amount;
    }

    mapping(address payer => mapping(bytes32 series => mapping(uint256 word => uint256 flags)))
        private settledWords;
    bool private entered;

    error InvalidBatch();
    error InvalidInvoice(uint256 index);
    error AlreadySettled(uint256 index);
    error TransferFailed(uint256 index);
    error WrongValue(uint256 expected, uint256 received);
    error Reentered();

    event InvoiceSettled(
        address indexed payer,
        address indexed recipient,
        address indexed token,
        bytes32 series,
        uint256 number,
        uint256 amount
    );
    event BatchSettled(address indexed payer, address indexed token, uint256 count, uint256 total);

    function isSettled(address payer, bytes32 series, uint256 number) external view returns (bool) {
        return (settledWords[payer][series][number >> 8] & (uint256(1) << (number & 255))) != 0;
    }

    /// @notice Pays every invoice, or none of them.
    /// @param token NATIVE for POT (send the exact total as value), otherwise an approved ERC-20.
    function settle(address token, Payment[] calldata payments) external payable {
        if (entered) revert Reentered();
        uint256 count = payments.length;
        if (count == 0 || count > MAX_INVOICES) revert InvalidBatch();
        entered = true;

        // Phase 1: validate and mark everything before any external call.
        uint256 total = 0;
        for (uint256 i = 0; i < count; ++i) {
            Payment calldata p = payments[i];
            if (
                p.number == 0 || p.amount == 0 || p.recipient == address(0)
                    || p.recipient == address(this) || p.recipient == msg.sender
                    || p.recipient == token || (token == NATIVE && p.amount % NATIVE_UNIT != 0)
            ) revert InvalidInvoice(i);
            uint256 flag = uint256(1) << (p.number & 255);
            uint256 existing = settledWords[msg.sender][p.series][p.number >> 8];
            if ((existing & flag) != 0) revert AlreadySettled(i);
            settledWords[msg.sender][p.series][p.number >> 8] = existing | flag;
            total += p.amount;
        }
        uint256 expectedValue = token == NATIVE ? total : 0;
        if (msg.value != expectedValue) revert WrongValue(expectedValue, msg.value);

        // Phase 2: pay. Any failure reverts every payment and flag in the batch.
        for (uint256 i = 0; i < count; ++i) {
            Payment calldata p = payments[i];
            bool ok;
            if (token == NATIVE) {
                (ok,) = p.recipient.call{value: p.amount}("");
            } else {
                ok = ISetloraTokenV2(token).transferFrom(msg.sender, p.recipient, p.amount);
            }
            if (!ok) revert TransferFailed(i);
            emit InvoiceSettled(msg.sender, p.recipient, token, p.series, p.number, p.amount);
        }

        entered = false;
        emit BatchSettled(msg.sender, token, count, total);
    }
}
