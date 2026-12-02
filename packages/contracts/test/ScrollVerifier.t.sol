// SPDX-License-Identifier: MIT
pragma solidity ^0.8.33;

import {Test} from "forge-std/Test.sol";
import {L2ReverseResolver, NameProof} from "../src/L2ReverseResolver.sol";
import {ScrollVerifier} from "../src/scroll/ScrollVerifier.sol";
import {MockScrollChain} from "./mocks/MockScroll.sol";

/// @dev Real Scroll mainnet data (scripts/scroll-fixture.ts): a finalized batch's state root, with the
///      registrar's account proof and two storage proofs at its L2 block; ScrollChain is a mock holding it.
contract ScrollVerifierTest is Test {
    uint256 constant SCROLL_COIN_TYPE = 0x80082750;
    uint256 constant MAX_LAG = 100;

    string json;
    MockScrollChain chain;
    ScrollVerifier v;
    address registrar;
    uint256 batch;

    function setUp() public {
        json = vm.readFile("test/fixtures/scroll.json");
        registrar = vm.parseJsonAddress(json, ".registrar");
        batch = vm.parseJsonUint(json, ".batchIndex");
        chain = new MockScrollChain();
        chain.finalize(batch, vm.parseJsonBytes32(json, ".stateRoot"));
        v = new ScrollVerifier(chain, MAX_LAG);
    }

    function _account() internal view returns (bytes memory) {
        return abi.encode(vm.parseJsonBytesArray(json, ".accountProof"));
    }

    function test_storageRoot() public view {
        assertEq(
            v.verifyStorageRoot(abi.encode(batch), registrar, _account()), vm.parseJsonBytes32(json, ".storageHash")
        );
    }

    function test_realName_andUnset() public {
        string[] memory urls = new string[](0);
        L2ReverseResolver resolver = new L2ReverseResolver(v, registrar, 0, SCROLL_COIN_TYPE, urls);
        address[2] memory addrs = [vm.parseJsonAddress(json, ".addr"), vm.parseJsonAddress(json, ".unset")];
        for (uint256 i; i < 2; ++i) {
            bytes[][] memory slots = new bytes[][](1);
            slots[0] = vm.parseJsonBytesArray(json, string.concat(".storage[", vm.toString(i), "].proof"));
            NameProof memory np = NameProof(abi.encode(batch), _account(), 0, abi.encode(slots));
            assertEq(resolver.verifyName(addrs[i], abi.encode(np)), i == 0 ? vm.parseJsonString(json, ".name") : "");
        }
    }

    function test_unfinalizedBatch() public {
        vm.expectRevert(abi.encodeWithSelector(ScrollVerifier.InvalidBatch.selector, batch + 1));
        v.verifyStorageRoot(abi.encode(batch + 1), registrar, _account());
    }

    function test_notTheLastBatchOfABundle() public {
        chain.finalize(batch + 2, keccak256("newer bundle")); // batch + 1 was in it: no root of its own
        vm.expectRevert(abi.encodeWithSelector(ScrollVerifier.InvalidBatch.selector, batch + 1));
        v.verifyStorageRoot(abi.encode(batch + 1), registrar, _account());
    }

    function test_staleBatch() public {
        chain.finalize(batch + MAX_LAG, keccak256("newer"));
        v.verifyStorageRoot(abi.encode(batch), registrar, _account()); // exactly maxBatchLag behind: fine
        chain.finalize(batch + MAX_LAG + 1, keccak256("newer still"));
        vm.expectRevert(abi.encodeWithSelector(ScrollVerifier.StaleBatch.selector, batch, batch + MAX_LAG + 1));
        v.verifyStorageRoot(abi.encode(batch), registrar, _account());
    }

    function test_otherAccount() public {
        vm.expectRevert();
        v.verifyStorageRoot(abi.encode(batch), address(0xbeef), _account());
    }
}
