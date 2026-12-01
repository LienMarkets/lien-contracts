/**
 * One check that does not depend on timing: an admin change announced and carried out inside
 * the same transaction must be refused, because no time has passed. Sends nothing.
 *   npx tsx scripts/check-wait.ts --test --url mainnet
 */
import "./env";
import { CHANGE } from "../client/lien";
import { check, config, key, lien, refusal, tally } from "./common";

const admin = key("deployer");
const cfg = await config();
if (!cfg) throw new Error("the program is not set up on this chain");
if (!cfg.admin.equals(admin.publicKey)) throw new Error("the deployer is not the admin here, so this check cannot be run");
const got = await refusal([await lien.announceChange(admin.publicKey, CHANGE.guardian, admin.publicKey), await lien.executeChange(admin.publicKey)], [admin]);
check("change: announced and carried out in one transaction is refused", got === "TooEarly", String(got));
if (tally().failed) process.exitCode = 1;
