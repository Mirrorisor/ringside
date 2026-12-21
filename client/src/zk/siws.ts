/**
 * The Sign In With Solana text behind the wallet-signature way in (passkey plan PR 9).
 *
 * The keyring's wallet envelope is sealed under a key from the wallet's signature over this text, so the text must be
 * exactly the same at every unlock: it has no nonce and no issued-at time, only the site's address, the wallet, the
 * program and the cluster. Because it is laid out as a SIWS message and names the site, a wallet that checks SIWS
 * domains (Phantom does) refuses to sign it for any other site, which is what makes this way in stronger than the v1
 * unlock text (no site named, signed only from the page's recover button), whose signature any page could ask for.
 *
 * Two things here are not yet checked against real wallets (the plan's open questions, to be answered by the PR 0 spike):
 * whether Phantom accepts a SIWS text with no nonce or issued-at time, and whether Backpack and Solflare check the
 * domain at all. On a wallet that doesn't check, this way in is as exposed to a look-alike site as the v1 text,
 * which is why the page labels it as the weaker way in and offers to make the wallet passkey-only.
 *
 * Layout follows @solana/wallet-standard-util's createSignInMessageText, so a wallet parses it as SIWS.
 */
import type { KeyringContext } from "./keyring.js";

const enc = new TextEncoder();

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
export function walletKeyText(ctx: KeyringContext, domain: string): string {
  if (!isSiwsDomain(domain)) throw new Error("the site's address can't go in a sign-in message");
  const program = ctx.program.toBase58();
  return (
    `${domain} wants you to sign in with your Solana account:\n` +
    `${ctx.owner.toBase58()}\n\n` +
    `Unlock your Ringside private positions (keyring v2, program ${program}). Only sign this on ${domain}.\n\n` +
    `URI: https://${domain}\n` +
    `Version: 1\n` +
    `Chain ID: ${ctx.cluster}`
  );
}

/** The bytes the wallet signs (UTF-8 of walletKeyText). */
export function walletKeyMessage(ctx: KeyringContext, domain: string): Uint8Array {
  return enc.encode(walletKeyText(ctx, domain));
}
