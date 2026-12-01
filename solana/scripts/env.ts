/**
 * Import this before ../client/lien. It names which program the client drives: the production
 * program by default, or the short-lived test copy when a script is run with --test,
 * --test-copy or --mainnet-test-copy. Both addresses are public and fixed in the program source.
 */
export const PRODUCTION_ID = "HWU1NJzgh41aU8eqV8VkiEfqYseGNTdPK19jqDq8Ufjf";
export const TEST_COPY_ID = "FTP4JFHk72H3T9HaL3xW153a4dbddcRWmQ8QUXVP5rUJ";

const has = (name: string) => process.argv.includes(`--${name}`);
export const TEST_COPY = has("test") || has("test-copy") || has("mainnet-test-copy");
if (TEST_COPY) process.env.LIEN_PROGRAM_ID = TEST_COPY_ID;
else delete process.env.LIEN_PROGRAM_ID;
