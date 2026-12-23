/**
 * The one-time `initialize_config` of the vault program (docs/vaults.md). The config's mint has no setter, so
 * everything is checked and shown, and nothing is sent without a "yes". Devnet only.
 */
import { PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { MintLayout, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { VAULTS_PROGRAM_ID, configAddress, initializeConfigIx } from "./sdk.js";

export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrwSA";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");

export interface ConfigInitInput {
  connection: Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfo">;
  /** Signs and pays; must be the program's upgrade authority. */
  signer: PublicKey;
  mint: PublicKey;
  log: (line: string) => void;
  ask: (question: string) => Promise<string>;
  send: (ix: TransactionInstruction) => Promise<string>;
}

export async function runConfigInit(i: ConfigInitInput): Promise<"sent" | "refused" | "not confirmed"> {
  const problems: string[] = [];
  const devnet = (await i.connection.getGenesisHash()) === DEVNET_GENESIS;
  if (!devnet) problems.push("the RPC's cluster is not devnet; vaults are devnet only");
  const programData = PublicKey.findProgramAddressSync([VAULTS_PROGRAM_ID.toBytes()], LOADER)[0];
  const [program, data, config, mint] = await i.connection.getMultipleAccountsInfo([VAULTS_PROGRAM_ID, programData, configAddress(), i.mint]);

  if (!program?.executable) problems.push("the vault program is not deployed at this id");
  // ProgramData: u32 tag 3, u64 slot, then the optional upgrade authority.
  const authority = data && data.owner.equals(LOADER) && data.data.length >= 45 && data.data[12] === 1 ? new PublicKey(data.data.subarray(13, 45)) : undefined;
  if (!authority?.equals(i.signer)) problems.push("this wallet is not the program's upgrade authority");
  if (config) problems.push("the config already exists");

  i.log(`cluster: ${devnet ? "devnet" : "not devnet"}`);
  i.log(`program: ${VAULTS_PROGRAM_ID.toBase58()}`);
  i.log(`authority (this wallet): ${i.signer.toBase58()}`);
  i.log(`mint: ${i.mint.toBase58()}`);
  if (!mint) problems.push("mint: no account at this address");
  else {
    const m = mint.owner.equals(TOKEN_PROGRAM_ID) && mint.data.length === MintLayout.span ? MintLayout.decode(mint.data) : undefined;
    if (!m?.isInitialized) problems.push("mint: not an SPL Token mint (Token-2022 is refused)");
    else {
      i.log(`mint authority: ${m.mintAuthorityOption ? m.mintAuthority.toBase58() : "none"}`);
      i.log(`freeze authority: ${m.freezeAuthorityOption ? m.freezeAuthority.toBase58() : "none"}`);
      if (m.decimals !== 6) problems.push("mint: needs six decimals");
      // A frozen vault account would hold every depositor in.
      if (m.freezeAuthorityOption) problems.push("mint: has a freeze authority, which could stop every withdrawal");
    }
  }
  if (problems.length) {
    for (const p of problems) i.log(`Problem: ${p}`);
    i.log("Nothing was sent.");
    return "refused";
  }
  if ((await i.ask("The mint cannot be changed later. Type yes to send initialize_config: ")) !== "yes") {
    i.log("Nothing was sent.");
    return "not confirmed";
  }
  i.log(`sent: ${await i.send(initializeConfigIx({ authority: i.signer, usdcMint: i.mint }))}`);
  return "sent";
}
