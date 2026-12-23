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
- Exits are clamped inside the watchtower band, because beyond it the refresh ladder runs out first.

## Local storage and backup

Exit prices and salts are secrets, so they are stored only encrypted: AES-256-GCM over their JSON with
`exitsBackupKey(memoKey, account)` (`client/src/zk/keys.ts`), with the account also in the authenticated data.
The client's local copy under `ringside-exits-v1:<account hex>` and a backup have the same form. The key comes from the memo
key, not from the position secret, which a refresh delegate, a watchtower file or a reveal hands out. Signing in
or unlocking again gives the same memo key, so a backup can be opened on another device. It must be the key set
that opened the position: after a move to a passkey, older positions still use the wallet sign-in keys. Salts
cannot be worked out again without a backup.

## What leaks, and to whom

| Who | Learns | Does not learn |
| --- | --- | --- |
| Anyone reading the chain, before an exit fires | that the position has an exits account (every page position has one) | either price, which exit is the stop, side, size |
| Anyone, when an exit fires | the fired exit's direction and price, and the time | the other exit, ever; side and size until settle, as today |
| The watchtower holding the openings | both exit prices, plus the band bucket it already knows | side, size, the secret, which exit is the stop |
| The keeper filling the close | nothing new: the fill is the same as for `request_close` | anything about the exits |

One soft hint remains: when one exit sits much closer to the price than the other, the closer one is more often
the stop, which hints at the side. A later option splits holders so each learns a single price.
