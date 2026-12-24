/**
 * The Sign In With Solana text behind the wallet-signature way in (passkey plan PR 9).
 *
 * The keyring's wallet envelope is sealed under a key from the wallet's signature over this text, so the text must be
 * exactly the same at every unlock of that keyring: it has no issued-at time, only the site's address, the wallet, the
 * program, the cluster and a Nonce derived from the keyring's salt. A rekey changes the salt, so it changes the text: a
 * signature made before opens nothing sealed after. The nonce is public and is no defence against a site that asks the
 * wallet to sign the current text. Because it is laid out as a SIWS message and names the site, a wallet that checks SIWS
 * domains (Phantom does) refuses to sign it for any other site, which is what makes this way in stronger than the old
 * wallet sign-in text, whose signature any page could ask for.
 *
 * Two things here are not yet checked against real wallets (the plan's open questions, to be answered by the PR 0 spike):
 * whether Phantom accepts a SIWS text with no issued-at time, and whether Backpack and Solflare check the
 * domain at all. On a wallet that doesn't check, this way in is as exposed to a look-alike site as the old sign-in,
 * which is why the page labels it as the weaker way in and offers to make the wallet passkey-only.
 *
 * Layout follows @solana/wallet-standard-util's createSignInMessageText, so a wallet parses it as SIWS.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { KEYRING_SALT_LEN, type KeyringContext } from "./keyring.js";

const enc = new TextEncoder();
const NONCE_TAG = "ringside-zk-v2/siws-nonce";

/** SIWS wants at least eight letters or digits: 16 bytes of SHA-256(tag || salt) in hex. */
function nonceOf(salt: Uint8Array): string {
  if (!(salt instanceof Uint8Array) || salt.length !== KEYRING_SALT_LEN) throw new Error("the sign-in message needs the keyring's salt");
  const tag = enc.encode(NONCE_TAG), data = new Uint8Array(tag.length + salt.length);
  data.set(tag); data.set(salt, tag.length);
  return Array.from(sha256(data).subarray(0, 16), (x) => x.toString(16).padStart(2, "0")).join("");
}

/** A host as the page sees it (`location.host`): lower-case labels, an optional port, nothing else. */
const HOST = /^(?=[^:]{1,253}(?::|$))[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*(?::[0-9]{1,5})?$/;

/** Whether `domain` can go in the text. Refuses anything with a scheme, path, upper case, spaces or line breaks. */
export function isSiwsDomain(domain: string): boolean {
  if (!HOST.test(domain)) return false;
  const port = domain.split(":")[1];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65535);
}

/**
 * The exact text the wallet signs for the wallet-signature way in. `domain` is the page's host, so moving the site to
 * another address changes the text, and an envelope sealed on the old address no longer opens (the passkey and the
 * recovery code still do).
 */
export function walletKeyText(ctx: KeyringContext, domain: string, salt: Uint8Array): string {
  if (!isSiwsDomain(domain)) throw new Error("the site's address can't go in a sign-in message");
  const program = ctx.program.toBase58();
  return (
    `${domain} wants you to sign in with your Solana account:\n` +
    `${ctx.owner.toBase58()}\n\n` +
    `Unlock your Ringside private positions (keyring v2, program ${program}). Only sign this on ${domain}.\n\n` +
    `URI: https://${domain}\n` +
    `Version: 1\n` +
    `Chain ID: ${ctx.cluster}\n` +
    `Nonce: ${nonceOf(salt)}`
  );
}

/** The bytes the wallet signs (UTF-8 of walletKeyText). */
export function walletKeyMessage(ctx: KeyringContext, domain: string, salt: Uint8Array): Uint8Array {
  return enc.encode(walletKeyText(ctx, domain, salt));
}
