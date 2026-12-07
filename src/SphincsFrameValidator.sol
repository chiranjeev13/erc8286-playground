// SPDX-License-Identifier: CC0-1.0
pragma solidity ^0.8.27;

import {IERC7913SignatureVerifier} from "./interfaces/IERC7913SignatureVerifier.sol";
import {IFrameValidator} from "./interfaces/IFrameValidator.sol";
import {IPreverifyingValidator} from "./interfaces/IPreverifyingValidator.sol";
import {LibERC8286} from "./lib/LibERC8286.sol";
import {LibFrameTxDigest} from "./lib/LibFrameTxDigest.sol";
import {LibCloneConfig} from "./lib/LibCloneConfig.sol";

/// @notice A hash-based (post-quantum) frame validator. The account approves a frame
/// transaction when it carries a SPHINCS signature, by the account's key, over `sig_hash`:
/// the canonical EIP-8141 signing hash, which commits the whole transaction. Nothing on this
/// path depends on an elliptic curve: forging an approval means breaking keccak256.
///
/// This is the kind of signer EIP-8141 was designed to make possible. The protocol checks
/// no signature of its own for a frame transaction; the account does, in a VERIFY frame,
/// with whatever scheme it installs. Swapping the validator is the whole migration.
///
/// The verifier is leanSPHINCS (src/pq/LeanSphincsVerifier.sol, from slice-so/wallet): the
/// parameter set ethereum/EthLib specifies and EIP-8141 and EIP-8504 name -- keccak256, a 32-byte
/// public key `PK.seed(16) || PK.root(16)`, 7,740-byte signatures -- behind ERC-7913. Test funds only.
///
/// Two ways to present the signature. Inline, in an `ARBITRARY` entry the VERIFY frame names:
/// one transaction, but the check (about 140k gas) must fit the validation prefix. Or ahead of
/// time, through `preverify` (IPreverifyingValidator), which records `sig_hash` in the account's
/// storage; the VERIFY frame, with empty data, then only reads the record. That is what fits
/// EIP-8141's public mempool, whose validation prefix is capped at 100k gas.
contract SphincsFrameValidator is IFrameValidator, IPreverifyingValidator {
    /// @custom:storage-location erc7201:erc8286.module.sphincs-frame-validator
    struct Module_Layout {
        bytes32 pkSeed;
        bytes32 pkRoot;
        /// sig_hashes the owner's signature was checked for ahead of the transaction.
        mapping(bytes32 => bool) preverified;
    }

    /// @dev keccak256(abi.encode(uint256(keccak256("erc8286.module.sphincs-frame-validator")) - 1)) & ~0xff
    bytes32 private constant MODULE_SLOT =
        0x13be87145d8918acf8bd0fe085758eda945ae7d6045ca14ce964e4eef4fbcf00;

    uint256 private constant LOW_128 = type(uint128).max;
    /// @dev A leanSPHINCS signature's length. The verifier refuses any other, so checking it here
    /// only saves the call.
    uint256 private constant LEAN_SPHINCS_SIG_LEN = 7740;

    /// @dev Immutables live in code, so they survive the DELEGATECALL into this module.
    IERC7913SignatureVerifier public immutable VERIFIER;
    address private immutable SELF = address(this);

    error InvalidPublicKey();
    error InvalidSignature();

    event Preverified(bytes32 indexed digest);

    constructor(IERC7913SignatureVerifier verifier) {
        VERIFIER = verifier;
    }

    /// @dev The key: storage if `onInstall` ever ran, else the 32 bytes the account was cloned
    /// with -- pkSeed's 16 bytes then pkRoot's 16 bytes, packed -- if that configuration
    /// names this validator.
    function _key() private view returns (bytes32 pkSeed, bytes32 pkRoot) {
        Module_Layout storage l = _layout();
        if (l.pkRoot != bytes32(0)) return (l.pkSeed, l.pkRoot);
        bytes memory a = LibCloneConfig.args();
        if (LibCloneConfig.validator(a) != SELF) return (0, 0);
        bytes memory init = LibCloneConfig.initData(a);
        if (init.length < 32) return (0, 0);
        bytes32 packed = bytes32(init);
        return (packed & bytes32(~LOW_128), packed << 128);
    }

    function _layout() private pure returns (Module_Layout storage l) {
        bytes32 slot = MODULE_SLOT;
        assembly {
            l.slot := slot
        }
    }

    /// @dev Rejects a key that is not two 16-byte values in the top half of each word,
    /// which is also what the verifier insists on.
    modifier wellFormedKey(bytes32 pkSeed, bytes32 pkRoot) {
        if (pkRoot == bytes32(0) || uint256(pkSeed) & LOW_128 != 0 || uint256(pkRoot) & LOW_128 != 0) {
            revert InvalidPublicKey();
        }
        _;
    }

    /// @dev `data` is abi.encode(bytes32 pkSeed, bytes32 pkRoot). Writes to the account's storage.
    function onInstall(bytes calldata data) external override {
        require(data.length == 64, "public key required");
        (bytes32 pkSeed, bytes32 pkRoot) = abi.decode(data, (bytes32, bytes32));
        _setKey(pkSeed, pkRoot);
    }

    function onUninstall(bytes calldata) external override {
        delete _layout().pkSeed;
        delete _layout().pkRoot;
    }

    /// @dev Only `address(this)` is meaningful under DELEGATECALL.
    function publicKeyOf(address account) external view returns (bytes32 pkSeed, bytes32 pkRoot) {
        require(account == address(this), "not this account");
        return _key();
    }

    function isModuleType(uint256 moduleTypeId) external pure override returns (bool) {
        return moduleTypeId == LibERC8286.MODULE_TYPE_FRAME_VALIDATOR;
    }

    /// @dev The frame a validator reads must target this account. Skipping the body leaves
    /// the named return at zero, i.e. APPROVE_NONE -- a failure, not a revert.
    modifier onlyTargetedFrame() {
        if (!LibERC8286.isTargetedFrame()) return;
        _;
    }

    /// @dev Empty `data`: approves if `sig_hash` was preverified for this account. Otherwise
    /// `data` names an `ARBITRARY` signature entry (see `LibFrameTxDigest.witness`) holding the
    /// 7,740-byte leanSPHINCS signature over `sig_hash`. No typed data: there is no wallet to
    /// show it to, and `sig_hash` already commits everything typed data would.
    function validateFrame(bytes calldata data)
        external
        view
        onlyTargetedFrame
        returns (uint8 approvalMode)
    {
        uint8 allowedScope = LibERC8286.allowedScope(LibERC8286.currentFrameIndex());
        if (data.length == 0) {
            return _layout().preverified[LibERC8286.sigHash()] ? allowedScope : LibERC8286.APPROVE_NONE;
        }
        bytes memory sig = LibFrameTxDigest.witness(data);
        return _signedByOwner(LibERC8286.sigHash(), sig) ? allowedScope : LibERC8286.APPROVE_NONE; // the account masks this
    }

    /// @dev Checks the owner's signature of a coming transaction's `sig_hash` and records it.
    /// Callable through the account by anyone holding the signature: it approves nothing else.
    function preverify(bytes32 digest, bytes calldata proof) external {
        if (!_signedByOwner(digest, proof)) revert InvalidSignature();
        _layout().preverified[digest] = true;
        emit Preverified(digest);
    }

    function isPreverified(bytes32 digest) external view returns (bool) {
        return _layout().preverified[digest];
    }

    /// @dev ERC-7913: the key is PK.seed(16) || PK.root(16), and only the selector means valid.
    /// A revert is a failed check, not a bug.
    function _signedByOwner(bytes32 digest, bytes memory sig) private view returns (bool) {
        (bytes32 pkSeed, bytes32 pkRoot) = _key();
        if (pkRoot == bytes32(0) || sig.length != LEAN_SPHINCS_SIG_LEN) return false;
        bytes memory key = abi.encodePacked(bytes16(pkSeed), bytes16(pkRoot));
        try VERIFIER.verify(key, digest, sig) returns (bytes4 answer) {
            return answer == IERC7913SignatureVerifier.verify.selector;
        } catch {
            return false;
        }
    }

    function domainSeparator(address account) public view returns (bytes32) {
        return LibFrameTxDigest.domainSeparator(account);
    }

    function _setKey(bytes32 pkSeed, bytes32 pkRoot) private wellFormedKey(pkSeed, pkRoot) {
        Module_Layout storage l = _layout();
        l.pkSeed = pkSeed;
        l.pkRoot = pkRoot;
    }
}
