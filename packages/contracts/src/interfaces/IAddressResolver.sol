// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice ENSIP-9 (subset)
interface IAddressResolver {
    function addr(bytes32 node, uint256 coinType) external view returns (bytes memory);
}
