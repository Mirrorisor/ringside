/**
 * CR-14: the cluster /private names in its sign-in and view-key texts, its wallet chain id and the perps program id it reads.
 * A build-time setting (VITE_ZK_CLUSTER), "devnet" when unset or empty, so existing devnet builds are unchanged. It is never
 * read from the URL. Anything other than "devnet" or "mainnet" is a configuration error: the page then signs nothing.
 */
export type PageCluster = "devnet" | "mainnet";

export function resolveCluster(setting: string | undefined): { cluster: PageCluster; chain: "solana:devnet" | "solana:mainnet"; ok: boolean } {
  const v = (setting ?? "").trim().toLowerCase();
  if (v === "" || v === "devnet") return { cluster: "devnet", chain: "solana:devnet", ok: true };
  if (v === "mainnet") return { cluster: "mainnet", chain: "solana:mainnet", ok: true };
  return { cluster: "devnet", chain: "solana:devnet", ok: false };
}
