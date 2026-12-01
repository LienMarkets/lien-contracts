/**
 * One-time setup of a deployed Lien program: initialize it and create its lookup table.
 *
 *   npx tsx scripts/setup.ts --url mainnet --admin <address> --guardian <address>          (plan)
 *   npx tsx scripts/setup.ts --url mainnet --admin <address> --guardian <address> --yes    (sends)
 *   npx tsx scripts/setup.ts --url mainnet --test [--yes]                                  (the test copy)
 *
 * Without --yes it only prints what it would do. The production setup uses real USDC and
 * wrapped SOL, terms of 1 to 90 days and a 24 hour wait on admin changes. The test copy uses
 * a stand-in USDC and short terms so the timed paths can be run in minutes. The wallet that
 * deployed the program must run this: the program accepts its setup from nobody else.
 * The result is written to deployments/<tag>.json, ready for the site's deployment file.
 */
import { TEST_COPY, YES, arg, check, cluster, config, conn, defaultTag, deployment, key, lien, readDeployment, send, sleep, sol, tableAddresses, tally, writeDeployment, REAL_USDC, RPC, type DeploymentFile } from "./common";
import { ASSOCIATED_TOKEN_PROGRAM_ID, MINT_SIZE, NATIVE_MINT, TOKEN_PROGRAM_ID, createInitializeMint2Instruction } from "@solana/spl-token";
import { AddressLookupTableProgram, Ed25519Program, Keypair, PublicKey, SYSVAR_INSTRUCTIONS_PUBKEY, SystemProgram } from "@solana/web3.js";
import { PROGRAM_ID, pda } from "../client/lien";

const DAY = 86_400;
const pk = (name: string): PublicKey | null => {
  const v = arg(name);
  if (!v) return null;
  try {
    return new PublicKey(v);
  } catch {
    throw new Error(`--${name} is not a Solana address.`);
  }
};

async function main() {
  const where = await cluster();
  const tag = arg("tag") ?? (await defaultTag());
  const deployer = key("deployer");
  const feeWallet = key("fees").publicKey;
  const balance = await conn.getBalance(deployer.publicKey);
  const record = await deployment();
  const existing = await config();
  const earlier = readDeployment(tag);

  console.log(`${YES ? "Setting up" : "Plan for"} the ${TEST_COPY ? "TEST COPY" : "production program"} on ${where} (${RPC})`);
  console.log(`  program            ${PROGRAM_ID.toBase58()}`);
  console.log(`  deployer           ${deployer.publicKey.toBase58()}  (${sol(balance)} SOL)`);
  if (!record) throw new Error("The program is not deployed on this chain yet. Run scripts/deploy.sh first.");
  console.log(`  upgrade authority  ${record.authority ? record.authority.toBase58() : "none"}  (deployed at slot ${record.slot})`);
  if (!existing && !record.authority?.equals(deployer.publicKey)) throw new Error("The deployer is not the program's upgrade authority, so the program will refuse this setup.");

  const terms = TEST_COPY ? { minDuration: 5, maxDuration: 90 * DAY, delay: 4 } : { minDuration: DAY, maxDuration: 90 * DAY, delay: DAY };
  const admin = pk("admin") ?? (TEST_COPY || where !== "mainnet" ? deployer.publicKey : null);
  const guardian = pk("guardian") ?? (TEST_COPY || where !== "mainnet" ? deployer.publicKey : null);
  if (!admin || !guardian) throw new Error("Production needs --admin and --guardian. Neither has a default.");

  // Real USDC on mainnet, always. Elsewhere a stand-in can be named, and the test copy makes its own.
  const named = pk("usdc");
  if (named && where === "mainnet" && !TEST_COPY) throw new Error("Production on mainnet uses real USDC. Remove --usdc.");
  let usdc: PublicKey | null = existing ? existing.usdcMint : TEST_COPY ? (named ?? (earlier?.assets ? new PublicKey(earlier.assets.USDC) : null)) : (named ?? (where === "mainnet" ? REAL_USDC : null));
  if (!usdc && !TEST_COPY) throw new Error("Off mainnet, name a stand-in USDC mint with --usdc.");
  const solMint = NATIVE_MINT;

  console.log(`  USDC mint          ${usdc ? usdc.toBase58() : "a new stand-in mint (created now)"}${usdc?.equals(REAL_USDC) ? "  (real USDC)" : ""}`);
  console.log(`  wrapped SOL mint   ${solMint.toBase58()}`);
  console.log(`  terms              ${terms.minDuration} s to ${terms.maxDuration / DAY} days, admin changes wait ${terms.delay} s`);
  console.log(`  admin              ${admin.toBase58()}`);
  console.log(`  guardian           ${guardian.toBase58()}`);
  console.log(`  fee wallet         ${feeWallet.toBase58()}`);
  if (existing) console.log("  The program is already initialized. Its settings are kept as they are and only the lookup table is checked.");

  const rentToken = await conn.getMinimumBalanceForRentExemption(165);
  const rentConfig = (await conn.getAccountInfo(pda.config()))?.lamports ?? (await conn.getMinimumBalanceForRentExemption(8 + 400));
  const tableSize = 56 + 32 * 17;
  const rentTable = await conn.getMinimumBalanceForRentExemption(tableSize);
  const haveTable = earlier?.lookupTable ? await conn.getAccountInfo(new PublicKey(earlier.lookupTable)) : null;
  const need = (existing ? 0 : rentConfig + 4 * rentToken) + (haveTable ? 0 : rentTable) + (usdc ? 0 : await conn.getMinimumBalanceForRentExemption(MINT_SIZE)) + 50_000;
  console.log(`  cost               about ${sol(need)} SOL in account deposits and fees${existing && haveTable ? " (nothing left to do)" : ""}`);
  if (!YES) {
    console.log("\nNothing was sent. Run again with --yes to carry this out.");
    return;
  }
  if (balance < need) throw new Error(`The deployer needs about ${sol(need)} SOL for this and holds ${sol(balance)}.`);

  if (!usdc) {
    const mint = Keypair.generate();
    await send("create the stand-in USDC mint", [SystemProgram.createAccount({ fromPubkey: deployer.publicKey, newAccountPubkey: mint.publicKey, lamports: await conn.getMinimumBalanceForRentExemption(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }), createInitializeMint2Instruction(mint.publicKey, 6, deployer.publicKey, null)], [deployer, mint]);
    usdc = mint.publicKey;
  }
  if (!existing) {
    await send("initialize", [await lien.initialize(deployer.publicKey, usdc, solMint, { admin, guardian, feeRecipient: feeWallet, ...terms })], [deployer]);
  }
  const c = (await config())!;
  check("the program is initialized with these mints", c.usdcMint.equals(usdc) && c.solMint.equals(solMint) && !c.paused);
  if (!existing) check("admin, guardian, fee wallet and terms are as planned", c.admin.equals(admin) && c.guardian.equals(guardian) && c.feeRecipient.equals(feeWallet) && Number(c.minDuration) === terms.minDuration && Number(c.maxDuration) === terms.maxDuration && Number(c.delay) === terms.delay);

  // The lookup table: every address the larger transactions repeat.
  let tableKey = haveTable && earlier?.lookupTable ? new PublicKey(earlier.lookupTable) : null;
  const addresses = tableAddresses(usdc, solMint, [TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID, SystemProgram.programId, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program.programId]);
  if (!tableKey) {
    let slot = await conn.getSlot("finalized");
    for (let i = 0; i < 120 && slot === 0; i++) {
      await sleep(500);
      slot = await conn.getSlot("finalized");
    }
    const [make, address] = AddressLookupTableProgram.createLookupTable({ authority: deployer.publicKey, payer: deployer.publicKey, recentSlot: slot });
    await send("create and fill the lookup table", [make, AddressLookupTableProgram.extendLookupTable({ lookupTable: address, authority: deployer.publicKey, payer: deployer.publicKey, addresses })], [deployer]);
    tableKey = address;
  }
  let active = false;
  for (let i = 0; i < 60 && !active; i++) {
    const got = (await conn.getAddressLookupTable(tableKey)).value;
    active = Boolean(got && got.state.addresses.length === addresses.length && got.state.addresses.every((a, k) => a.equals(addresses[k])) && (await conn.getSlot("confirmed")) > Number(got.state.lastExtendedSlot));
    if (!active) await sleep(500);
  }
  check("the lookup table holds the planned addresses and is active", active, tableKey.toBase58());

  const now = (await deployment())!;
  const out: DeploymentFile = {
    programId: PROGRAM_ID.toBase58(),
    deploySlot: now.slot,
    lookupTable: tableKey.toBase58(),
    admin: c.admin.toBase58(),
    guardian: c.guardian.toBase58(),
    feeRecipient: c.feeRecipient.toBase58(),
    delay: Number(c.delay),
    minDuration: Number(c.minDuration),
    maxDuration: Number(c.maxDuration),
    immutable: now.authority === null,
    ...(usdc.equals(REAL_USDC) ? {} : { assets: { USDC: usdc.toBase58() } }),
  };
  writeDeployment(tag, out);
  console.log(`\nWritten to deployments/${tag}.json${TEST_COPY ? "" : ". Copy these values into web/config/deployment.solana.json."}`);
  console.log(`Deployer now holds ${sol(await conn.getBalance(deployer.publicKey))} SOL.`);
  const t = tally();
  console.log(`${t.passed} passed, ${t.failed} failed`);
  if (t.failed) process.exit(1);
}

main().catch((e) => {
  console.error(`FAIL  setup stopped: ${(e as Error).message}`);
  process.exit(1);
});
