// Wallet Standard discovery for the private market screen: connect + signMessage (to unlock the order key).
// Same discovery pattern as app/paperonly.ts. Transactions are not built yet (the program is a stub).
type StdAccount = { address: string };
export type StdWallet = { name: string; features: Record<string, any>; chains: string[] }; // eslint-disable-line @typescript-eslint/no-explicit-any

export function createWallets(onChange: () => void) {
  const registered: StdWallet[] = [];
  let current: { wallet: StdWallet; account: StdAccount } | null = null;
  const register = (...ws: StdWallet[]) => { for (const w of ws) if (!registered.includes(w)) registered.push(w); onChange(); return () => {}; };
  const usable = () => registered.filter((w) => "standard:connect" in w.features && "solana:signMessage" in w.features && w.chains.some((c) => c.startsWith("solana:")));
  return {
    usable,
    get address() { return current?.account.address ?? ""; },
    get name() { return current?.wallet.name ?? ""; },
    async connect(w: StdWallet) {
      const { accounts } = await w.features["standard:connect"].connect();
      if (!accounts?.length) throw new Error(`${w.name} returned no account.`);
      current = { wallet: w, account: accounts[0] };
      onChange();
    },
    disconnect() { current = null; onChange(); },
    async signMessage(msg: Uint8Array): Promise<Uint8Array> {
      if (!current) throw new Error("Connect a wallet first.");
      const f = current.wallet.features["solana:signMessage"];
      const [{ signature }] = await f.signMessage({ account: current.account, message: msg });
      return signature as Uint8Array;
    },
    listen() {
      window.addEventListener("wallet-standard:register-wallet", (e: Event) => (e as CustomEvent).detail?.({ register }));
      window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
    },
  };
}
