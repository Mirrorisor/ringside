# Privacy in the paper app

Ringside's paper app is private by default. This page says what is hidden, what is shown, what you can change and how existing profiles were migrated. It covers the paper app and its social backend (`client/src/social`, `client/src/paper`, `client/src/copy`). It does **not** change the on-chain programs: positions in `ringside_perps` are still public on chain (see the privacy section of the README).

## What others can see

| Thing | Default (private) | After you opt in |
| --- | --- | --- |
| Profile page, display name, bio, avatar | Not found (404) | Visible |
| Wallet address on the leaderboard | Never shown. You appear as a pseudonym | Shown with your display name |
| Followers and following lists and counts | You are left out of other people's lists and counts | Included |
| Daily challenge and invite boards | Left out | Listed |
| PnL cards you share | Named with your pseudonym (or a name you type). Never a wallet | Your display name |
| Copy trading | Nobody can copy you | Only if you also turn on "Let others copy my trades" |

The owner always sees their own data: `GET /paper/account`, your own leaderboard row (`me`, marked `mine`) and your own profile.

## Pseudonyms

A private trader is ranked as "Adjective Animal #1234". The name is an HMAC of the season number and the wallet under a server-side key (`PAPER_PSEUDONYM_SECRET`, or derived from `SESSION_SECRET`):

- stable inside a season, so you can find your row and follow a rank;
- different every season, so seasons cannot be linked by name;
- nobody without the key can test a wallet against a name (a plain hash of a public address could be brute-forced).

Collisions are possible but rare (about 41 million names). A name is a label, not an identifier. Changing the key renames everyone.

## Settings (per wallet, `PUT /me`)

| Field | Meaning |
| --- | --- |
| `public` | Opt in to a public profile (name, wallet, follower counts). Default `false` |
| `allowCopy` | Let followers copy this wallet. Needs `public`. Going private switches it off |
| `hideFromLeaderboard` | Leave the paper leaderboard entirely, even as a pseudonym. You still see your own rank. Default `false` |

In the app these are on the Privacy card of the Leaders screen.

## Delays

| Setting | Default | Effect |
| --- | --- | --- |
| `PAPER_LEADERBOARD_DELAY_SEC` | 3600 | The leaderboard counts trades closed at least this long ago, so a row cannot be matched to a trade as it happens. 0 = live, at most 604800. Your own row is always live |
| `COPY_LEADER_DELAY_SEC` | 60 | A leader's trade becomes visible and buildable for followers this long after it was processed (at most 3600; 0 = at once). A restart during the delay drops the push notification; the intent still appears when it is released |

Both are documented in `deploy/.env.example`. The library defaults are 0 so tests and tools see live data; the services set the defaults above.

## Migration of existing profiles

The old default was public, and the table could not tell a deliberate "public" from the default one. So, once per database (marked in `social_meta` as `privacy_v1_private_by_default`), when the social service starts:

1. the columns `allow_copy` and `hide_board` are added;
2. **every existing profile is set to private and not copyable**. Names, bios and avatars are kept, only visibility changes;
3. the service logs how many profiles changed.

Nobody is public or copyable until they opt in again. Existing follows are kept but a private profile drops out of other people's lists, and copy trading of a leader stops until they turn `allowCopy` on. The migration is one transaction and is safe to re-run after a crash. Opt-ins made later are never reset. Before deploying, take the usual backup (`deploy/backup.sh`); to undo it, restore the backup (profiles that turned private cannot be told apart afterwards).

## What this does not hide

- The server sees everything (it is a paper app). This is about what other users see.
- The leaderboard shows trade counts, PnL and ROI per pseudonym. Someone who knows your results can still recognise your row.
- Wallets that trade very little may be recognisable from timing, even with the delay. A small market or board gives less cover.
- On-chain positions, orders and events are public (README, privacy section). A real private-perps design is out of scope here.
