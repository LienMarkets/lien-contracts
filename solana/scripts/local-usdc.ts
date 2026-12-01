/**
 * For local rehearsals only: creates a stand-in USDC mint (6 decimals), gives the deployer a
 * test balance and prints the mint's address, to pass to scripts/setup.ts --usdc.
 * It refuses to run on mainnet.
 */
import { arg, cluster, conn, key, makeAta, send } from "./common";
import { MINT_SIZE, TOKEN_PROGRAM_ID, createInitializeMint2Instruction, createMintToInstruction } from "@solana/spl-token";
import { Keypair, SystemProgram } from "@solana/web3.js";
import { ata } from "../client/lien";

async function main() {
  if ((await cluster()) === "mainnet") throw new Error("Stand-in tokens are for local rehearsals. Mainnet uses real USDC.");
  const deployer = key("deployer");
  const mint = Keypair.generate();
  const amount = BigInt(Math.round(Number(arg("amount") ?? 50) * 1e6));
  await send("create the stand-in USDC", [SystemProgram.createAccount({ fromPubkey: deployer.publicKey, newAccountPubkey: mint.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }), createInitializeMint2Instruction(mint.publicKey, 6, deployer.publicKey, null)], [deployer, mint]);
  await send("mint a test balance to the deployer", [makeAta(deployer.publicKey, mint.publicKey, deployer.publicKey), createMintToInstruction(mint.publicKey, ata(mint.publicKey, deployer.publicKey), deployer.publicKey, amount)], [deployer]);
  console.log(mint.publicKey.toBase58());
}

main().catch((e) => {
  console.error(`FAIL  ${(e as Error).message}`);
  process.exit(1);
});
