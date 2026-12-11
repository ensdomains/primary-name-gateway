# Signed names and the `abi.encodePacked` ambiguity

ENS's L2 reverse registrar (`0x0000000000D8e504002cC26E3Ec46D81971C1664`, [ens-contracts](https://github.com/ensdomains/ens-contracts/blob/staging/contracts/reverseRegistrar/L2ReverseRegistrar.sol)) lets anyone set a name for an address with that address's signature:

```solidity
setNameForAddrWithSignature(addr, signatureExpiry, name, coinTypes, signature)
setNameForOwnableWithSignature(contractAddr, owner, signatureExpiry, name, coinTypes, signature)
```

Both verify a signature (ERC-191) over

```solidity
keccak256(abi.encodePacked(address(this), selector, addr [, owner], signatureExpiry, name, coinTypes))
```

`name` is a string and `coinTypes` a `uint256[]`, packed back to back with no lengths, so the signature covers the bytes `name ‖ coinTypes[0] ‖ coinTypes[1] ‖ …`, not where they split. Any other split of those bytes verifies too:

- **Coin types into the name.** Signed `("x.eth", [A, B])` also verifies as `("x.eth" ‖ A, [B])`: the name with 32 bytes of coin type appended (mostly zero bytes: `0x…80000089` for Polygon).
- **Name into the coin types.** Signed `(N, [A])`, with `N` at least 32 bytes long, also verifies as `(N minus its last 32 bytes, [last 32 bytes of N as a number, A])`: a truncated name.

What limits it:

- The registrar's own coin type must still be in `coinTypes` (`CoinTypeNotFound`), so the bytes moved into the name can only be coin types listed before it, and a truncated name's extra "coin type" is text read as a number, never a real one.
- The signature expires within an hour (`SignatureExpiryTooHigh`), so a variant has to be submitted within the hour, by whoever sees the signature: the relayer, or anyone watching the mempool or another chain. `address(this)` is the same on every chain, so a signature listing several coin types is valid on each of those chains, as intended, and so are its variants.
- The result is a garbled name for the signer's own address: a name the signer didn't choose, not someone else's name. A truncated name could still read as a different, valid name if the signed one was long.

## Finding them

[`scripts/signed-names.ts`](../scripts/signed-names.ts) checks every name set on the five chains with ENS's registrar (Optimism, Base, Arbitrum, Linea, Scroll; Celo, Robinhood Chain and Ink have none yet):

```sh
bun scripts/signed-names.ts                  # all five; or name some: optimism base ...
bun scripts/signed-names.ts base --decode    # decode and report what's fetched so far (no RPC)
bun scripts/signed-names.ts --report         # only rebuild all.sqlite and the summary
```

`SIGNED_NAMES_WORKERS` (default 4) sets how many batches of 50 transactions are fetched at once: on Base, 4 sustained about 150 a second until the keys' rate limits took over, and more only spent the time backing off.

Per chain, resumable, into `data/signed-names/<chain>.sqlite` (RPC keys as for the indexer, [rpc.md](rpc.md)):

1. **`changes`**: every `NameForAddrChanged` event, with its transaction and the name's raw bytes (an exploited name needn't be UTF-8).
2. **`txs`**: each of those transactions: sender, target, selector, and the input when it contains either signature function's selector.
3. **`calls`**: every signature call in those inputs. A call can be direct or inside another contract's call (a Safe, a multicall, a smart account's `execute`, an ERC-4337 bundle): the calldata of the inner call appears whole in the transaction's input, so each occurrence of a selector is decoded in place (`offset`: its byte position). Each row has the decoded arguments, the message it signs, `signer_ok` (the 65-byte signature recovers to the signer; null for contract signatures, ERC-1271 / ERC-6492), `emitted` (the call's event is in the transaction, so it took effect), and flags: `name_utf8`, `name_nul`, `name_normalized` (ENSIP-15), `coin_types_ok` (every coin type is 60 or `0x80000000 | chainId`, and the registrar's own is there).

A call made by another contract with calldata it builds itself (not passed through from the transaction) wouldn't show in the input. The `txs` table keeps every transaction's target and selector, so those can be listed and traced if any look like it.

Then `data/signed-names/all.sqlite` holds every chain's `calls` (with a `chain` column), a `chains` summary, and two views:

- **`conflicts`**: signed messages (`message`) used with more than one `(name, coinTypes)`: the ambiguity exploited, whatever the bytes look like.
- **`suspicious`**: calls that took effect with a NUL byte or invalid UTF-8 in the name (coin types moved into it), an implausible coin type (name bytes moved out), a signer mismatch, or a conflicting message; `why` says which.

```sh
sqlite3 data/signed-names/all.sqlite "SELECT chain, tx, addr, CAST(name AS TEXT), coin_types, why FROM suspicious"
```

## Results

Checked 2026-12-11, every name event up to each chain's finalized L2 block then:

| chain | events | transactions checked | through L2 block | signed name sets | suspicious |
|---|---|---|---|---|---|
| Optimism | 175 | all 175 | 160,689,477 | 0 | 0 |
| Arbitrum | 273 | all 273 | 532,301,227 | 0 | 0 |
| Linea | 111 | all 111 | 32,869,531 | 0 | 0 |
| Scroll | 67 | all 67 | 36,571,899 | 0 | 0 |
| Base | 3,778,859 | all 2,576,838 | 68,936,731 | 528 | 0 |

**No signed message was exploited.** No call took effect with coin types in its name or name bytes in its coin types, every signature recovers to its signer, and no signed message was used with more than one split (`conflicts` is empty).

- **Optimism, Arbitrum, Linea, Scroll: no signature calls at all.** Every name was set with `setName` / `setNameForAddr`, directly or from a wallet (a Safe, an ERC-4337 bundle, `multiSend`).
- **Base:** 528 signed sets for 523 addresses, between L2 blocks 38,153,012 and 55,882,886, all `setNameForAddrWithSignature` sent straight to the registrar by four relayers (`0x37fb…15f9`: 522, `0x926a…5a3e`: 4, `0xdc62…f457` and `0xf5b1…8736`: 1 each). Every one:
  - signs `coinTypes = [0x80002105]`, Base's own coin type and nothing else, so no coin type could have been moved into the name: the registrar's coin type has to stay in the array;
  - is a 65-byte signature that recovers to the address it names (no ERC-1271 or ERC-6492 signatures);
  - sets a valid, ENSIP-15-normalized name of at most 32 bytes. The other split, the name's last 32 bytes read as a coin type, would show as an implausible coin type; for the one 32-byte name it would have cleared the name.
- Five more Base transactions contain a signature selector's 4 bytes by chance, inside other data (ERC-4337 bundles among them). None decodes as a call, and their names were set another way.

Getting there: Base's 2.58M transactions took about a day of RPC at 4 batches of 50 in flight, against our three keys' rate limits (drpc "Too Many Requests", Alchemy's compute units per second, Infura's malformed rate-limit replies) and one stretch of network errors; the patient retries rode them out. Etherscan's free API doesn't cover Base or Optimism. A later run (`bun scripts/signed-names.ts`) only scans what's new since these blocks.
