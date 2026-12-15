// `dcap1:` tokens for tests, minted through the public encoder with a dummy
// owner signature (r = 1, s = 1, v = 27) that parses and recovers an address
// that owns no pool.
import { encodeCapability } from "../../src/index.js";

const DUMMY_SIGNATURE = `0x${"00".repeat(31)}01${"00".repeat(31)}011b`;

/** A `dcap1:` token for `pool` (`0x` + 64 hex) issued to `signer` (`0x` + 40 hex). */
export function dcap(args: {
  pool: string;
  signer: string;
  cap?: bigint;
  expiry?: bigint;
}): string {
  return encodeCapability({
    poolId: args.pool,
    signer: args.signer,
    spendingCap: args.cap ?? 1_000_000n,
    expiry: args.expiry ?? 1_900_000_000n,
    ownerSignature: DUMMY_SIGNATURE,
  });
}
