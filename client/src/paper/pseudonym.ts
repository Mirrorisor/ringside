/**
 * Per-season pseudonyms for the PAPER leaderboard and PnL cards (docs/privacy.md).
 *
 * A wallet that has not opted in to a public profile is shown as "Adjective Animal #1234" instead of its address. The name is an HMAC of the
 * season index and the wallet under a server-side key (PAPER_PSEUDONYM_SECRET, or one derived from SESSION_SECRET), so:
 *   - it is stable for one season (a trader can recognise their own row, and a rank is followable within the season),
 *   - it changes every season (seasons cannot be linked by name), and
 *   - nobody without the key can test a guessed wallet against a name (a plain hash of a public address could be brute-forced).
 * 64 x 64 x 10,000 = about 41M names, so collisions on one board are possible but rare; the name is a label, never an identifier.
 */
import { createHmac, randomBytes } from "node:crypto";

const ADJECTIVES = [
  "Amber", "Arctic", "Bold", "Brave", "Bright", "Calm", "Clever", "Cosmic", "Crimson", "Crisp", "Daring", "Dusty", "Eager", "Electric", "Emerald", "Fierce",
  "Frosty", "Gentle", "Gilded", "Golden", "Grand", "Hidden", "Hollow", "Icy", "Jade", "Jolly", "Keen", "Lucky", "Lunar", "Mellow", "Mighty", "Misty",
  "Neon", "Nimble", "Noble", "Obsidian", "Onyx", "Quick", "Quiet", "Rapid", "Rogue", "Ruby", "Rusty", "Sage", "Scarlet", "Shadow", "Silent", "Silver",
  "Sly", "Solar", "Sonic", "Steady", "Stormy", "Sunny", "Swift", "Teal", "Thunder", "Tidal", "Velvet", "Violet", "Wild", "Wily", "Witty", "Zesty",
] as const;
const ANIMALS = [
  "Badger", "Bat", "Bear", "Beaver", "Bison", "Bobcat", "Buffalo", "Camel", "Cobra", "Condor", "Cougar", "Coyote", "Crane", "Crow", "Dingo", "Dolphin",
  "Eagle", "Elk", "Falcon", "Ferret", "Finch", "Fox", "Gecko", "Gibbon", "Goose", "Hawk", "Heron", "Hornet", "Ibis", "Jackal", "Jaguar", "Koala",
  "Lemur", "Leopard", "Lion", "Lynx", "Magpie", "Marlin", "Mink", "Moose", "Narwhal", "Newt", "Ocelot", "Orca", "Osprey", "Otter", "Owl", "Panda",
  "Panther", "Parrot", "Pelican", "Puma", "Quokka", "Raven", "Shark", "Sloth", "Stingray", "Swan", "Tiger", "Toucan", "Viper", "Walrus", "Wolf", "Wombat",
] as const;

/** A random key for a process without a configured secret: names then change on every restart (fine for tests, not for production). */
export const ephemeralPseudonymKey = (): string => randomBytes(32).toString("hex");

/**
 * The key from the environment: PAPER_PSEUDONYM_SECRET when set (32+ bytes, a 256-bit key: docs/security.md), else an HMAC of SESSION_SECRET with a fixed label (the session
 * secret itself never leaves this function), else null (the caller falls back to an ephemeral key and says so).
 */
/** Minimum length of PAPER_PSEUDONYM_SECRET: 32 bytes, so the HMAC key keeps 128-bit strength even against Grover's algorithm. */
export const PSEUDONYM_SECRET_MIN_BYTES = 32;

export function pseudonymKeyFromEnv(env: Record<string, string | undefined>): string | null {
  const own = env.PAPER_PSEUDONYM_SECRET ?? "";
  if (own) {
    if (Buffer.byteLength(own, "utf8") < PSEUDONYM_SECRET_MIN_BYTES) throw new Error(`PAPER_PSEUDONYM_SECRET must be at least ${PSEUDONYM_SECRET_MIN_BYTES} bytes`);
    return own;
  }
  const session = env.SESSION_SECRET ?? "";
  return session ? createHmac("sha256", session).update("ringside-paper-pseudonym-key-v1").digest("hex") : null;
}

/** The pseudonym of `wallet` in season `season` (an index; -1 before season 0) under `key`. */
export function pseudonym(key: string, season: number, wallet: string): string {
  const h = createHmac("sha256", key).update(`v1|${season}|${wallet}`).digest();
  return `${ADJECTIVES[h[0] % ADJECTIVES.length]} ${ANIMALS[h[1] % ANIMALS.length]} #${String(h.readUInt16BE(2) % 10_000).padStart(4, "0")}`;
}
