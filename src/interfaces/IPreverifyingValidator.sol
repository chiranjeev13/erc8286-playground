// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.21;

/// @notice A frame validator that can check its owner's signature ahead of the transaction.
/// @dev EIP-8141's public mempool caps the validation prefix at MAX_VERIFY_GAS (100,000 on
/// bogota-devnet-2), which a hash-based signature check does not fit in. The account's owner
/// signs the coming transaction's `sig_hash` all the same; anyone then submits that signature in
/// an ordinary transaction, which checks it once and records the hash in the account's storage.
/// The VERIFY frame only reads that record. `sig_hash` commits the whole transaction, nonce
/// included, so a record approves exactly one transaction.
///
/// Like `validateFrame`, `preverify` is DELEGATECALLed by the account and writes the account's
/// storage. It MUST revert unless `proof` is the owner's signature of `digest`.
interface IPreverifyingValidator {
    function preverify(bytes32 digest, bytes calldata proof) external;

    /// @dev Under DELEGATECALL only: whether this account's owner approved `digest`.
    function isPreverified(bytes32 digest) external view returns (bool);
}
