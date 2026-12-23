# Sealed exits (stops and take-profits)

A private position can carry two exit prices that stay hidden on chain until one fires. This is the spec for
sealed stops PR 0. The client half is `client/src/zk/exits.ts` (PR 2). The program half (`ZkExits`,
`set_exits`, `clear_exits`, `fire_exit`) is PR 1 and lands with devnet upgrade 2, after the outside audit.

## Two exits

Each position has a down exit D, which fires when the mark is at or below D, and an up exit U, which fires at or
above U. For a long, D is the stop and U the take-profit; for a short it is the other way round. The program never
needs the side. D must be below U.

Prices are the program's mark format: Q64.64 fixed point, `u128`.

## Leaf hashing

```
leaf_down   = sha256("ringside/zk/exitleaf/v1" || account || 0x00 || D as u128 LE || salt_down)
leaf_up     = sha256("ringside/zk/exitleaf/v1" || account || 0x01 || U as u128 LE || salt_up)
exit_commit = sha256("ringside/zk/exitcommit/v1" || leaf_down || leaf_up)
```

- The two tags are registered in `zk/spec/domains.json` (marked `"hash": "sha256"`): their ASCII bytes, with no
  length prefix or terminator. SHA-256 and not Poseidon, because the program checks it with a syscall.
- `account` is the 32-byte position account address.
- Each salt is 32 random bytes, fresh every time exits change, so nobody can guess a price from the hash and old
  openings stop working after a change.

Test vectors shared by TypeScript and Rust are in `docs/exits-vectors.json`. PR 1's program tests must check
the same file.

## On chain (PR 1)

Not built yet: the instructions here, the watchtower upload and the page behaviour below. Today there is no
program change and nothing on the page; `client/src/zk/exits.ts` is used only by its tests.

- `set_exits(exit_commit)`, signed by the owner, creates or updates `ZkExits` at `["zkexits", account]`, holding
  the account, owner, the position's commitment and `exit_commit`. `clear_exits` closes it and returns the rent.
- `fire_exit(dir, price, salt, other_leaf)` can be sent by anyone holding an opening. It checks the position is
  Open and the `ZkExits` commitment matches the position, rebuilds `exit_commit` (the fired leaf goes first for
  down and second for up), reads a fresh mark and checks it has crossed: at or below `price` for down, at or above
  for up. It then does what `request_close` does and emits `ExitFired(dir, price)`. `fill_close` is unchanged and
  fills at a newer mark.

## Upload format (to a watchtower)

An opening is everything `fire_exit` takes, one per direction:

```json
{ "v": 1, "account": "<hex32>", "dir": 0, "price_q64": "<decimal u128>", "salt": "<hex32>", "other_leaf": "<hex32>" }
```

A watchtower stores an opening only after it rebuilds the on-chain `exit_commit` from it. A wrong opening is
never stored. The position secret, side and size are never part of an upload.

## Defaults and clamping (page)

- The page creates an exits account for every position it opens, so having one says nothing.
- Watched positions default to exits at the watchtower band edges. A trader who sets only a stop keeps the other
  exit at the band edge, which hides the side.
- Unwatched positions get exits that never fire (D = 0, U = 2^128 - 1).
- Exits are clamped inside the watchtower band, because beyond it the refresh ladder runs out first. If both lie
  on the same side of the band, clamping would make them equal, and `clampExits` refuses with an error that says so.

## Local storage and backup

Exit prices and salts are secrets, so they are stored only encrypted: AES-256-GCM under
`exitsBackupKey(memoKey, account)` (`client/src/zk/keys.ts`), with the account also in the authenticated data.
The client's local copy under `ringside-exits-v1:<account hex>` and a backup have the same form. The key comes from the memo
key, not from the position secret, which a refresh delegate, a watchtower file or a reveal hands out. Signing in
or unlocking again gives the same memo key, so a backup can be opened on another device. It must be the key set
that opened the position: after a move to a passkey, older positions still use the wallet sign-in keys. Salts
cannot be worked out again without a backup.

The encrypted record always has the same length, 137 bytes, so a backup's length says nothing about the prices:

```
format 0x01 || account (32) || version u64 LE || D u128 LE || U u128 LE || salt_down (32) || salt_up (32)
```

There are always two exits; "no exit" on a side is 0 (down) or 2^128 - 1 (up). `version` starts at 1 and goes up by
one each time the exits change. It is not part of `exit_commit`.

### Telling an old copy from the current one

A backup host, a second device or a stale local copy can hand back an earlier backup, which still decrypts.
`openExitsBackup` (and `loadExits`) therefore take what the caller already knows, the highest version it has seen
and the on-chain `exit_commit`, and answer one of: `ok` (with the exits), `none` (nothing saved), `cannot-open`
(wrong key, wrong position or damaged), `older` (below the known version) or `mismatch` (not what the chain holds).
Only `ok` carries exits. Before using exits, a page must pass the `exit_commit` it reads from the chain, and it must
not treat `cannot-open` as "no exits". `saveExits` refuses to replace newer exits or an entry it cannot open.

A client with no local memory of the position, on a new device or after its storage was cleared, cannot tell by
itself that a backup is the current one: it has no version to compare with. Only the chain's `exit_commit` can tell
it, and that exists from PR 1 on. It also cannot tell "nothing was ever saved" from "the saved copy was removed".

The local storage key holds the position account address in clear, so anyone who can read this browser's storage
learns that the device holds exits for that position. This is accepted: a key derived from the memo key would make
a wrong key look the same as nothing saved.

## What leaks, and to whom

| Who | Learns | Does not learn |
| --- | --- | --- |
| Anyone reading the chain, before an exit fires | that the position has an exits account (every page position has one) | either price, which exit is the stop, side, size |
| Anyone, when an exit fires | the fired exit's direction and price, and the time | the other exit, ever; side and size until settle, as today |
| Anyone, when a `fire_exit` transaction fails | the same direction, price and salt, although that exit is still live | the other exit |
| Anyone, when exits are changed | that the owner changed them, and when (a transaction signed by the owner) | the new or old prices |
| The watchtower holding the openings | both exit prices, plus the band bucket it already knows | side, size, the secret, which exit is the stop |
| The keeper filling the close | nothing new: the fill is the same as for `request_close` | anything about the exits |

A failed `fire_exit` (for example because the mark moved back before it landed) is still on the chain with its
arguments. So a watchtower must simulate the transaction first and send it only when the simulation succeeds, and
after a fire that fails anyway the owner should replace the exits (new salts, and new prices if wanted).

One soft hint remains: when one exit sits much closer to the price than the other, the closer one is more often
the stop, which hints at the side. A later option splits holders so each learns a single price.
