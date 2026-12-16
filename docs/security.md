# Security: transport, secrets, backups and post-quantum posture

This is about the paper app's server (`deploy/`) and its secrets. The on-chain programs' review fixes are in [security-fixes.md](security-fixes.md), and the privacy rules are in [privacy.md](privacy.md).

## Post-quantum posture (the honest claim)

**Ringside is post-quantum encrypted by default and ready for Solana's post-quantum migration. It is not "quantum proof", and no Solana app can be today.**

A large quantum computer would break public-key cryptography based on elliptic curves or RSA (Shor's algorithm). It would only weaken symmetric cryptography and hashes (Grover's algorithm), and at 256 bits those stay safe. The risk that matters most today is *harvest now, decrypt later*: recording encrypted traffic or ciphertext now and decrypting it once the hardware exists.

What Ringside controls, and its status:

| Area | Status |
|---|---|
| HTTPS to the app | TLS 1.3 only, with the post-quantum hybrid key exchange **X25519MLKEM768** (ML-KEM-768, FIPS 203, combined with X25519). Caddy is pinned by version and digest in `deploy/Dockerfile`. `scripts/check-pq-tls.sh` and the `pq-tls` workflow check it on every PR and daily against the live site. |
| SSH to the server | Keys only (no passwords). Key exchange is restricted to the post-quantum hybrid `sntrup761x25519-sha512@openssh.com`. Add `mlkem768x25519-sha256` once the server runs OpenSSH 9.9 or later. |
| Server secrets | Session tokens, pseudonyms and IP hashes are HMAC-SHA256 with keys of at least 32 bytes (256 bits): `SESSION_SECRET`, `SOCIAL_INTERNAL_SECRET` and `PAPER_PSEUDONYM_SECRET`. Generate each with `openssl rand -hex 32`. |
| Backups | Encrypted with `age` to a post-quantum hybrid recipient (ML-KEM-768 + X25519). The private key never lives on the server. |
| Program admin and upgrade authority | Ed25519 keys today. The two-step `propose_authority`/`accept_authority` handover lets authority move to a multisig. Since `propose_authority` has a separate rent `payer`, an admin that can sign through CPI but can't pay rent (a post-quantum Winternitz vault such as Blueshift's Winterwallet, a PDA owned by another program) can also hand authority on; before that change it was a one-way door. See [ADMIN-MULTISIG-RUNBOOK.md](ADMIN-MULTISIG-RUNBOOK.md). |

What depends on Solana itself, and is still classical:

- **User wallets and every transaction signature** use Ed25519, including sign-in with Solana. Solana's core developers target 31 Mar 2027 for post-quantum asset protection (pre-registered recovery keys under Falcon, ML-DSA and SLH-DSA, plus Ed25519-PoKoS proofs for seed-phrase wallets) and end-2027 for post-quantum consensus. Ringside will accept those recovery keys and proofs for sign-in once wallets support them.
- **Pyth price signatures** are classical, and are upstream of Ringside.
- **The TLS certificate** is ECDSA. Browsers and Let's Encrypt don't issue post-quantum certificates yet. It only matters for live impersonation once a quantum computer exists, not for recorded traffic.
- **Encrypted positions (future, Arcium)**: Arcium's client encryption uses an X25519 key exchange, and its ciphertexts are on-chain and permanent. Encrypted positions need a post-quantum client key exchange, or the mitigations in the privacy plan, before they ship.

## TLS

- `deploy/Caddyfile` sets `tls { protocols tls1.3 }`. TLS 1.2 can't carry the hybrid key exchange, so it's refused. Every current browser speaks TLS 1.3; only very old clients (e.g. Android 4.x, IE11) can't connect. HTTP/3 (QUIC) is always TLS 1.3.
- Caddy 2.10 and later (built with Go 1.24 or later) offer X25519MLKEM768 by default. There's no explicit `curves` setting, so Caddy's default order (X25519MLKEM768, X25519, P-256) still serves clients without ML-KEM.
- To bump Caddy, change the tag *and* the digest in `deploy/Dockerfile`; the `pq-tls` workflow then tests the new image. You can also check by hand: `scripts/check-pq-tls.sh app.ringsideperps.com`. It needs OpenSSL 3.5 or later, or Docker.

## Backups

`deploy/backup.sh` (nightly from cron, see `deploy/README.md`) encrypts whenever `/opt/ringside/backup-age.pub` exists (`BACKUP_AGE_RECIPIENTS` overrides the path):

- Output is `/opt/ringside/backups/social-YYYYmmdd-HHMMSS.db.gz.age`, mode 600, kept for 14 days. Plaintext only exists in a private temporary directory that is deleted on exit.
- The recipients file holds **public** keys only. Use a post-quantum one, made with `age-keygen -pq` (it starts with `age1pq1`); it needs age 1.3 or later on the server. Don't add a classical `age1…` recipient to the same file: that would let someone with a quantum computer decrypt the backup through the classical recipient.
- Without a recipients file, the script refuses to write a backup and exits non-zero (`BACKUP_REQUIRE_ENCRYPTION` defaults to 1). A plaintext `.db.gz` is written, with a warning, only when you set `BACKUP_REQUIRE_ENCRYPTION=0` explicitly.
- Keep the identity (private key) off the server, in at least two places. Without it the backups can't be restored.
- Off-site copies: pull the `.age` files to the operator's machine (rsync over SSH). An object-storage bucket (DigitalOcean Spaces or S3) with versioning or object lock is the better long-term target.

To restore, decrypt on a machine that holds the identity, then copy the plain database up:

```bash
age -d -i backup-age.key social-YYYYMMDD-HHMMSS.db.gz.age | gunzip > restore.db
```

## SSH (droplet)

`/etc/ssh/sshd_config.d/00-ringside-hardening.conf` sorts before cloud-init's `50-cloud-init.conf`. sshd takes the first value it reads, so this file wins:

```
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PubkeyAuthentication yes
KexAlgorithms sntrup761x25519-sha512@openssh.com
```

Clients need OpenSSH 9.0 or later (or another client with sntrup761 or ML-KEM hybrid key exchange). Run `sshd -t` after any change, `systemctl reload ssh`, and test a new login before closing the current session.
