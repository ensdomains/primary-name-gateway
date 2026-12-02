// SPDX-License-Identifier: MIT
pragma solidity ^0.8.33;

import {IScrollChain} from "../../src/scroll/ScrollVerifier.sol";

/// @dev Finalized batches set by the test (real roots from fixtures, or a fake L2's).
contract MockScrollChain is IScrollChain {
    uint256 public lastFinalizedBatchIndex;
    mapping(uint256 => bytes32) public finalizedStateRoots;

    function finalize(uint256 batchIndex, bytes32 stateRoot) external {
        finalizedStateRoots[batchIndex] = stateRoot;
        lastFinalizedBatchIndex = batchIndex;
    }
}
