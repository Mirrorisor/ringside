# Passkey spike (passkey plan PR 0): test page and results

Status: page built, **not yet run on real devices**. The results tables below are empty until someone runs the page on each device and wallet.

The passkey-bound keys plan starts with a spike: a throwaway page on the chosen passkey domain, run on real phones, computers and wallets, with the results written here before the passkey set-up ships to anyone. The domain was decided on 14 Dec 2026: the passkey's RP ID is **ringsideperps.com**, and the app runs on **app.ringsideperps.com**. A passkey made for the root domain works on every subdomain.

The library drafts (#28 keys, #37 WebAuthn PRF calls, #47 to #54 set-up, unlock, ways in, wallet way in) already use that RP ID. They cannot answer, from CI, how real passkey managers and wallets behave. That is what this page is for.

## What the page answers

1. **PRF on each passkey manager.** Does a passkey made for ringsideperps.com give a 32-byte WebAuthn PRF output, with user verification? At registration, or only on a later unlock (Chrome and Edge on Windows before 147)?
2. **Stable and separate outputs.** Does the same input give the same output on every unlock, and on every device a synced passkey reaches? Do two inputs give two outputs?
3. **Wallets and Sign In With Solana** (the plan's open questions, and the two "not checked yet" items in #54):
   - Does Phantom sign a SIWS text with **no nonce and no issued-at time**? If not, the wallet way in needs the plain v1-style text and stays weaker.
   - Do **Backpack and Solflare** refuse a SIWS text naming another site, as Phantom does (error -32000)?
   - Does each wallet give the **same signature twice**? MPC wallets don't, so they get no wallet way in.

## How it stays harmless

- **PRF inputs.** They are fixed, spike-only constants: SHA-256 of `ringside-spike/prf/a` and `ringside-spike/prf/b`. They are never a keyring salt, so no output can open any envelope.
- **Fingerprints only.** Every PRF output, signature and credential id is reduced to an 8-byte fingerprint before the page shows or reports it. Two runs can be compared; nothing secret is shown.
- **No network.** The page sends nothing anywhere. Its content security policy has `connect-src 'none'`, its own script only, with subresource integrity on that script. You copy the report by hand.
- **Test passkeys.** The passkey it makes is named `ringside-test-<time>`, under "Ringside passkey test". Delete it from the passkey manager afterwards.
- **Test messages.** The wallet message says that it unlocks nothing, and it is signed for the page's own host. The look-alike check asks the wallet to sign the same text naming another site (the host with its last label changed, e.g. `app.ringsideperps.co`). A wallet that signs it has no domain check, which is the finding. The signature is still worth nothing.
- **Separate build.** The page is built only with `VITE_PASSKEY_SPIKE=1`, and that build holds the spike page alone. No other build includes it.

## Build and put it on the server

```sh
cd client
VITE_PASSKEY_SPIKE=1 npx vite build --outDir ../dist-spike --emptyOutDir
rsync -a ../dist-spike/ root@<droplet>:/opt/ringside/passkey-spike/
```

On the droplet, the first time only, recreate Caddy so it picks up the new read-only mount from `deploy/docker-compose.yml`:

```sh
cd /opt/ringside/app/deploy && docker compose up -d caddy
```

Then open **https://app.ringsideperps.com/passkey-spike**. Caddy serves it only while `/opt/ringside/passkey-spike/passkey-spike.html` exists; until then every path answers exactly as before. Its files live under `/passkey-spike/`, apart from the app's `/assets`.

When the results are in, remove the page with `rm -rf /opt/ringside/passkey-spike/*`. `/passkey-spike` goes back to the paper app's fallback at once.

To try it on a laptop first, build with `VITE_PASSKEY_SPIKE_RP_ID=localhost` and serve the output on http://localhost. Results from localhost don't count: the RP ID must be ringsideperps.com.

## How to run it on one device

1. Open the page on the device, in the browser you want to test.
2. Type which phone or computer it is (model and OS version) and which passkey manager you'll pick.
3. **Make a test passkey.** Pick the passkey manager you named. It asks for your face, fingerprint or PIN.
4. **Unlock with it**, twice.
5. On a second device signed in to the same passkey manager (synced passkeys), press **Unlock with any passkey** and pick the same test passkey. Its fingerprint should match the first device's.
6. Optional: **Check** each wallet the browser has. It asks for three signatures.
7. **Copy report** and paste its device row (and wallet rows) into the tables below. Keep the full JSON in the PR thread if a result looks odd.
8. Delete the test passkey from the passkey manager.

### Reading the verdict

| Verdict | Meaning | What the real set-up does |
|---|---|---|
| `works` | A 32-byte output at set-up and unlock, stable, user verified | Offer this provider |
| `works-after-get` | Works, but no output at registration | Already handled: plan PR 5 asks once more with get() |
| `no-prf` | No output, or the wrong length | Treat as no PRF; point to another provider |
| `no-uv` | No face, fingerprint or PIN | Refuse |
| `unstable` | Output changed for one input, or matched for two | Never trust this provider; tell the team |
| `incomplete` | Not enough runs | Make a passkey, then unlock twice |
| `failed` | The browser refused every call | Note the error names |

The `synced` column comes from the backup flags (BE and BS). The fingerprint column lets you match synced devices: same passkey and same input should give the same fingerprint everywhere.

## Results: passkey managers

The device list is the plan's manual test matrix.

| Date | Device | Passkey manager | Verdict | Synced | Input A fingerprint | Notes |
|---|---|---|---|---|---|---|
| | iPhone, iOS 18.4 or later, Safari | Apple Passwords | not run yet | | | |
| | Mac, Safari | Apple Passwords | not run yet | | | |
| | Mac, Chrome | Apple Passwords or Google Password Manager | not run yet | | | |
| | Android, Chrome | Google Password Manager | not run yet | | | |
| | Windows 11 (Feb 2026 update), Chrome 147+ | Windows Hello | not run yet | | | |
| | Windows 11 (Feb 2026 update), Firefox 148+ | Windows Hello | not run yet | | | |
| | Any desktop browser | 1Password extension | not run yet | | | |
| | Any desktop browser | Bitwarden extension | not run yet | | | Expected: no PRF or partial |
| | Desktop browser, phone over QR | Phone's passkey | not run yet | | | iOS 18.0 to 18.3 is flagged by the page |
| | Mac or PC, Safari | Security key | not run yet | | | Plan says avoid: two WebKit bugs |

## Results: wallets

| Date | Wallet | Device | Signs nonce-free SIWS | Same signature twice | Refuses another site's text | Notes |
|---|---|---|---|---|---|---|
| | Phantom | | not run yet | | | |
| | Backpack | | not run yet | | | |
| | Solflare | | not run yet | | | |
| | An MPC or embedded wallet | | not run yet | | | Expected: different signature each time |

## What the results change

- **Phantom refuses the nonce-free text.** The wallet way in (#54) can't use SIWS. It falls back to the plain text and is labelled weaker still, or is dropped.
- **Backpack or Solflare signs another site's text.** On those wallets the wallet way in is as exposed as today's sign-in. #54 already marks it weaker and offers passkey-only; the page copy should name the wallets.
- **A provider is `unstable`.** Refuse it by name in the set-up flow (#47), the way #37 already refuses missing PRF.
- **Windows shows `works-after-get`.** This is expected; #37's extra get() covers it.

## Files

- `client/src/zk/passkey-spike.ts`: options, readers, verdicts, SIWS text and report rows (tested in `client/test/zk-passkey-spike.test.mjs`).
- `client/app/passkey-spike.html` and `client/app/passkey-spike/main.ts`: the page.
- `client/test/e2e/passkey-spike.e2e.mjs`: the page in headless Chromium. A virtual authenticator with PRF on and off, plus two fake wallets: one refuses another site's text, one signs anything.
- `client/vite.config.ts`: the spike-only build (`VITE_PASSKEY_SPIKE`), its `/passkey-spike/` base and script integrity.
- `deploy/Caddyfile` and `deploy/docker-compose.yml`: the `/passkey-spike` route and its read-only mount.
