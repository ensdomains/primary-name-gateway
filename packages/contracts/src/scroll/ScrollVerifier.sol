// SPDX-License-Identifier: MIT
pragma solidity ^0.8.33;

import {IL2StorageVerifier} from "../interfaces/IL2StorageVerifier.sol";
import {EthTrie} from "../lib/EthTrie.sol";

/// @dev Subset of Scroll's ScrollChain.
interface IScrollChain {
    function lastFinalizedBatchIndex() external view returns (uint256);
    /// @dev the post-state root of a finalized bundle's last batch; zero for other batches
    function finalizedStateRoots(uint256 batchIndex) external view returns (bytes32);
}

/// @notice IL2StorageVerifier for Scroll: storage proved under a finalized batch's state root, which
///         ScrollChain keeps on L1 once a validity proof is checked (docs/chains/scroll.md). Finalized
///         batches can't be reverted. Since the Euclid upgrade Scroll's state is a Merkle-Patricia trie,
///         so the account and storage proofs are eth_getProof's.
/// @dev `commitProof` = abi.encode(uint256 batchIndex): the root itself is read from L1.
contract ScrollVerifier is IL2StorageVerifier {
    error InvalidBatch(uint256 batchIndex);
    error StaleBatch(uint256 batchIndex, uint256 lastFinalizedBatchIndex);
    error InvalidStorageProof();

    IScrollChain public immutable scrollChain;
    /// @notice How many finalized batches a commit may be behind the newest one, i.e. how stale a proven
    ///         value may be. Must exceed the batches finalized between the indexer's commits plus the
    ///         gateway's serve delay.
    uint256 public immutable maxBatchLag;

    constructor(IScrollChain scrollChain_, uint256 maxBatchLag_) {
        scrollChain = scrollChain_;
        maxBatchLag = maxBatchLag_;
    }

    /// @inheritdoc IL2StorageVerifier
    /// @dev `accountProof` = abi.encode(bytes[]) (eth_getProof accountProof)
    function verifyStorageRoot(bytes calldata commitProof, address target, bytes calldata accountProof)
        external
        view
        returns (bytes32)
    {
        bytes32 stateRoot = verifyStateRoot(abi.decode(commitProof, (uint256)));
        return EthTrie.getStorageRoot(stateRoot, target, abi.decode(accountProof, (bytes[])));
    }

    /// @inheritdoc IL2StorageVerifier
    /// @dev `proof` = abi.encode(bytes[][]): the eth_getProof storageProof[].proof of each slot
    function verifyStorageValues(bytes32 storageRoot, uint256[] calldata slots, bytes calldata proof)
        external
        pure
        returns (bytes32[] memory values)
    {
        bytes[][] memory proofs = abi.decode(proof, (bytes[][]));
        if (proofs.length != slots.length) revert InvalidStorageProof();
        values = new bytes32[](slots.length);
        for (uint256 i; i < slots.length; ++i) {
            values[i] = EthTrie.getStorageValue(storageRoot, slots[i], proofs[i]);
        }
    }

    /// @notice The state root of finalized batch `batchIndex`, if it's at most `maxBatchLag` behind.
    function verifyStateRoot(uint256 batchIndex) public view returns (bytes32 stateRoot) {
        uint256 last = scrollChain.lastFinalizedBatchIndex();
        if (batchIndex > last) revert InvalidBatch(batchIndex);
        if (batchIndex + maxBatchLag < last) revert StaleBatch(batchIndex, last);
        stateRoot = scrollChain.finalizedStateRoots(batchIndex);
        if (stateRoot == bytes32(0)) revert InvalidBatch(batchIndex); // not the last batch of a bundle
    }
}
