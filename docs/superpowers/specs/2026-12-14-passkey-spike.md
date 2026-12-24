# Passkey spike (passkey plan PR 0): test page and results

Status: page built, **not yet run on real devices**. Every row in the results tables is waiting for a run.

The passkey-bound keys plan starts with a spike: a throwaway page on the chosen passkey domain, run on real phones, computers and wallets, with the results written here. The passkey's RP ID is **app.ringsideperps.com**, the host the app runs on (decided on 24 Dec 2026, before anyone had enrolled; the 14 Dec choice had been the root domain). A passkey made for it works on that host and hosts under it, not on ringsideperps.com or its other subdomains.

The private page now has passkeys and the wallet way in (`client/src/zk/passkey.ts`, `siws.ts`), off unless a build names the passkey domain. Tests with fakes cannot show how real passkey managers and wallets behave. That is what this page is for. It calls the same `createPasskey` and `getPasskeyPrf` as the private page, reads the same two build settings (`VITE_ZK_PASSKEY_RP_ID`, `VITE_RINGSIDE_DOMAIN`) under the same rule, and lays its wallet text out with `walletKeyText`.

## What the page answers

1. **PRF on each passkey manager.** Does a passkey made for app.ringsideperps.com give a 32-byte WebAuthn PRF output, with user verification? At registration, or only on a later unlock (Chrome and Edge on Windows before 147)?
2. **Stable and separate outputs.** Does the same input give the same output on every unlock, and on every device a synced passkey reaches? Do two inputs give two outputs?
3. **Wallets and Sign In With Solana** (the plan's open questions, noted in `siws.ts`):
   - Does Phantom sign a SIWS text with **a fixed nonce and no issued-at time**? (The nonce is derived from the keyring's salt; the check page derives its own from a constant that is no keyring's salt.) If not, the wallet way in needs the plain v1-style text and stays weaker.
   - Do **Backpack and Solflare** refuse a SIWS text naming another site, as Phantom does (error -32000)?
   - Does each wallet give the **same signature twice**? MPC wallets don't, so they get no wallet way in.

## How it stays harmless

- **PRF inputs.** Fixed, spike-only constants: SHA-256 of `ringside-spike/prf/a` and `ringside-spike/prf/b`. They are never a keyring salt, so no output can open any envelope.
- **Test messages.** The wallet is asked to sign the wallet way in's layout with its statement line replaced by one that says the signature unlocks nothing and names no program. It is never the text a key is derived from. The look-alike check asks for the same text naming another site (the host with its last label changed, e.g. `app.ringsideperps.co`). A wallet that signs it has no domain check, which is the finding.
- **No transaction.** The page only asks a wallet to connect and to sign that message.
- **Fingerprints only.** Every PRF output, signature and credential id is reduced to an 8-byte fingerprint before the page shows or reports it.
- **No network, no storage.** Its content security policy has `connect-src 'none'`, its own script only, with subresource integrity on that script. It keeps nothing on the device. You copy the report by hand.
- **Test passkeys.** Every tap of "Make a test passkey" leaves one more, named `ringside-test-<time>` under "Ringside passkey test", also when the provider then turns out to have no PRF. The page counts those made in the visit. Afterwards delete every passkey named `ringside-test-<time>` from the passkey manager: until then the private page's unlock prompt for this domain may list them (they open nothing there).
- **Separate build.** The page is built only with `VITE_PASSKEY_SPIKE=1`, alone, into `client/dist-spike`. No other build includes it.

## Build and put it on the server

On the computer:

```sh
cd client
VITE_PASSKEY_SPIKE=1 VITE_ZK_PASSKEY_RP_ID=app.ringsideperps.com VITE_RINGSIDE_DOMAIN=app.ringsideperps.com npx vite build
rsync -a dist-spike/ root@<droplet>:/opt/ringside/passkey-spike/
```

On the droplet, the first time only (the route is in `deploy/Caddyfile`, which is inside the image, and the mount in `deploy/docker-compose.yml`). `caddy validate` must pass before Caddy is restarted, so the commands are joined: a failed one stops the rest.

```sh
cd /opt/ringside/ringside/deploy && git pull --ff-only && \
docker compose build caddy && \
docker compose run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && \
docker compose up -d caddy
```

Then open **https://app.ringsideperps.com/passkey-spike**. Caddy serves it only while `/opt/ringside/passkey-spike/passkey-spike.html` exists; until then every path answers as before.

As soon as the runs are done, take the page down with `rm -rf /opt/ringside/passkey-spike/*`.

To try it on a laptop first, build with `VITE_ZK_PASSKEY_RP_ID=localhost` (leave `VITE_RINGSIDE_DOMAIN` unset) and serve the output under `/passkey-spike/` on http://localhost, or run `npm run test:e2e:tools`. Results from localhost don't count: the RP ID must be app.ringsideperps.com.

## How to run it on one device

1. Open the page on the device, in the browser you want to test.
2. Type which phone or computer it is (model and OS version) and which passkey manager you'll pick.
3. **Make a test passkey.** Pick the passkey manager you named. It asks for your face, fingerprint or PIN.
4. **Unlock with it**, twice, then **Unlock with the second input**, once.
5. On a second device signed in to the same passkey manager (synced passkeys), press **Unlock with any passkey** and pick the same test passkey. Its fingerprint should match the first device's.
6. Optional: **Check** each wallet the browser has. It asks for three signatures.
7. **Copy report** and paste its device row (and wallet rows) into the tables below. Keep the full JSON if a result looks odd.
8. Delete every passkey named `ringside-test-<time>` from the passkey manager, including any from earlier visits (on each manager you tried).

### Reading the verdict

| Verdict | Meaning | What the real set-up does |
|---|---|---|
| `works` | A 32-byte output at set-up and unlock, stable, user verified | Offer this provider |
| `works-after-get` | Works, but no output at registration | Already handled: `createPasskey` asks once more with get() |
| `no-prf` | No output, or the wrong length | Treat as no PRF; point to another provider |
| `no-uv` | No face, fingerprint or PIN | Refuse |
| `unstable` | Output changed for one input, or matched for two | Never trust this provider; tell the team |
| `incomplete` | Not enough runs | Make a passkey, unlock twice, then unlock with the second input |
| `failed` | No passkey call finished | Note the error names |

The `synced` column comes from the backup flags (BE and BS). The fingerprint column lets you match synced devices: same passkey and same input should give the same fingerprint everywhere.

## Results: passkey managers

The device list is the plan's manual test matrix.

| Date | Device | Passkey manager | Verdict | Synced | Input A fingerprint | Notes |
|---|---|---|---|---|---|---|
| | iPhone, iOS 18.4 or later, Safari | Apple Passwords | waiting for a run | | | |
| | Mac, Safari | Apple Passwords | waiting for a run | | | |
| | Mac, Chrome | Apple Passwords or Google Password Manager | waiting for a run | | | |
| | Android, Chrome | Google Password Manager | waiting for a run | | | |
| | Windows 11 (Feb 2026 update), Chrome 147+ | Windows Hello | waiting for a run | | | |
| | Windows 11 (Feb 2026 update), Firefox 148+ | Windows Hello | waiting for a run | | | |
| | Any desktop browser | 1Password extension | waiting for a run | | | |
| | Any desktop browser | Bitwarden extension | waiting for a run | | | Expected: no PRF or partial |
| | Desktop browser, phone over QR | Phone's passkey | waiting for a run | | | iOS 18.0 to 18.3 is flagged by the page |
| | Mac or PC, Safari | Security key | waiting for a run | | | Plan says avoid: two WebKit bugs |

## Results: wallets

| Date | Wallet | Device | Signs the fixed-nonce SIWS | Same signature twice | Refuses another site's text | Notes |
|---|---|---|---|---|---|---|
| | Phantom | | waiting for a run | | | |
| | Backpack | | waiting for a run | | | |
| | Solflare | | waiting for a run | | | |
| | An MPC or embedded wallet | | waiting for a run | | | Expected: different signature each time |

## What the results change

- **Phantom refuses the text without an issued-at time.** The wallet way in can't use SIWS. It falls back to the plain text and is labelled weaker still, or is dropped.
- **Backpack or Solflare signs another site's text.** On those wallets the wallet way in is as exposed as the old sign-in. The page already marks it weaker and offers passkey-only; its copy should name the wallets.
- **A provider is `unstable`.** Refuse it by name in the set-up flow, as missing PRF is already refused.
- **Windows shows `works-after-get`.** Expected; `createPasskey`'s extra get() covers it.

## Files

- `client/src/zk/passkey-spike.ts`: the passkey steps, verdicts, wallet text and report rows (tested in `client/test/zk-passkey-spike.test.mjs`).
- `client/app/passkey-spike.html` and `client/app/passkey-spike/main.ts`: the page.
- `client/test/e2e/passkey-spike.e2e.mjs`: the page in headless Chromium, with a virtual authenticator (PRF on and off) and two fake wallets.
- `client/vite.config.ts`: the spike-only build.
- `deploy/Caddyfile` and `deploy/docker-compose.yml`: the `/passkey-spike` route and its read-only mount.
