import {
  domainSeparator,
  hashStruct,
  hashTypedData,
  keccak256,
  recoverTypedDataAddress,
  stringToHex,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { describe, expect, it } from "vitest";
import {
  DecdnError,
  encodeCapability,
  parseCapability,
  type Capability,
} from "../../src/index.js";
import fixture from "../fixtures/capability.json" with { type: "json" };

const PREFIX = "dcap1:";
const N = secp256k1.Point.CURVE().n;
const HALF_N = N >> 1n;
const CAPABILITY_TYPE =
  "Capability(address signer,uint256 spendingCap,bytes32 poolId,uint64 expiry)";
const domain = {
  name: fixture.domain.name,
  version: fixture.domain.version,
  chainId: BigInt(fixture.domain.chainId),
  verifyingContract: fixture.domain.verifyingContract as Hex,
};
const types = {
  Capability: [
    { name: "signer", type: "address" },
    { name: "spendingCap", type: "uint256" },
    { name: "poolId", type: "bytes32" },
    { name: "expiry", type: "uint64" },
  ],
} as const;
type Vector = (typeof fixture.vectors)[number];
const [v1, v2] = fixture.vectors as [Vector, Vector];
const body1 = v1.token.slice(PREFIX.length);

function terms(vector: { expiry: string; signature: string }): Capability {
  return {
    poolId: fixture.poolId,
    signer: fixture.signer,
    spendingCap: BigInt(fixture.spendingCap),
    expiry: BigInt(vector.expiry),
    ownerSignature: vector.signature,
  };
}

function message(expiry: bigint) {
  return {
    signer: fixture.signer as Hex,
    spendingCap: BigInt(fixture.spendingCap),
    poolId: fixture.poolId as Hex,
    expiry,
  };
}

/** `sig` with its last byte, `v`, set to `v`. */
function withV(sig: string, v: number): string {
  return `${sig.slice(0, -2)}${v.toString(16).padStart(2, "0")}`;
}

const hex64 = (n: bigint) => n.toString(16).padStart(64, "0");

/** `sig` with its `s` set to `s`. */
function withS(sig: string, s: bigint): string {
  return `${sig.slice(0, 66)}${hex64(s)}${sig.slice(-2)}`;
}

/** Vector 1's token with its signature's `s` (bytes 100-131) set to `s`. */
function tokenWithS(s: bigint): string {
  const bytes = Buffer.from(body1, "base64url");
  bytes.set(Buffer.from(hex64(s), "hex"), 100);
  return `${PREFIX}${bytes.toString("base64url")}`;
}

function bad(token: string): DecdnError {
  try {
    parseCapability(token);
  } catch (e) {
    expect(e).toBeInstanceOf(DecdnError);
    expect((e as DecdnError).code).toBe("BAD_CAPABILITY");
    return e as DecdnError;
  }
  throw new Error(`decoded: ${JSON.stringify(token)}`);
}

function badGrant(grant: Capability): DecdnError {
  try {
    encodeCapability(grant);
  } catch (e) {
    expect(e).toBeInstanceOf(DecdnError);
    expect((e as DecdnError).code).toBe("BAD_CAPABILITY");
    return e as DecdnError;
  }
  throw new Error(`encoded: ${JSON.stringify(grant, (_, v) => String(v))}`);
}

describe("the Capability EIP-712 struct", () => {
  it("has the pinned typehash and domain separator", () => {
    expect(keccak256(stringToHex(CAPABILITY_TYPE))).toBe(fixture.typehash);
    expect(domainSeparator({ domain })).toBe(fixture.domainSeparator);
  });

  it("signs both vectors to the pinned struct hash, digest and signature", async () => {
    const account = privateKeyToAccount(fixture.privateKey as Hex);
    expect(account.address).toBe(fixture.owner);
    const typed = { domain, types, primaryType: "Capability" as const };
    for (const vector of fixture.vectors) {
      const msg = message(BigInt(vector.expiry));
      expect(hashStruct({ ...typed, data: msg })).toBe(vector.structHash);
      expect(hashTypedData({ ...typed, message: msg })).toBe(vector.digest);
      expect(await account.signTypedData({ ...typed, message: msg })).toBe(
        vector.signature,
      );
    }
  });
});

describe("encodeCapability", () => {
  it("encodes both vectors to their pinned tokens", () => {
    expect(encodeCapability(terms(v1))).toBe(v1.token);
    expect(encodeCapability(terms(v2))).toBe(v2.token);
    expect(v1.token).toHaveLength(PREFIX.length + 178);
    // The last character holds the low 2 bits of byte 132 (v) and 4 zero
    // bits: v = 27 ends in `w`, v = 28 in `A`.
    expect(v1.token.at(-1)).toBe("w");
    expect(v2.token.at(-1)).toBe("A");
  });

  it("writes v as 27 or 28 when the signer gives 0 or 1", () => {
    expect(
      encodeCapability(terms({ ...v1, signature: withV(v1.signature, 0) })),
    ).toBe(v1.token);
    expect(
      encodeCapability(terms({ ...v2, signature: withV(v2.signature, 1) })),
    ).toBe(v2.token);
  });

  it("writes a high s as n - s with v flipped", () => {
    expect(
      encodeCapability(terms({ ...v1, signature: fixture.highS.signature })),
    ).toBe(v1.token);
    const s2 = BigInt(`0x${v2.signature.slice(66, 130)}`);
    expect(
      encodeCapability(
        terms({ ...v2, signature: withV(withS(v2.signature, N - s2), 27) }),
      ),
    ).toBe(v2.token);
  });

  it("keeps s = n/2 and flips s = n/2 + 1", () => {
    const sig = v1.signature;
    expect(
      parseCapability(
        encodeCapability(terms({ ...v1, signature: withS(sig, HALF_N) })),
      ).ownerSignature,
    ).toBe(withS(sig, HALF_N));
    expect(
      parseCapability(
        encodeCapability(terms({ ...v1, signature: withS(sig, HALF_N + 1n) })),
      ).ownerSignature,
    ).toBe(withV(withS(sig, N - HALF_N - 1n), 28));
  });

  it("encodes mixed-case hex to the same token", () => {
    const grant = terms(v1);
    expect(
      encodeCapability({
        ...grant,
        poolId: `0x${grant.poolId.slice(2).toUpperCase()}`,
        signer: `0x${grant.signer.slice(2).toUpperCase()}`,
        ownerSignature: `0x${grant.ownerSignature.slice(2).toUpperCase()}`,
      }),
    ).toBe(v1.token);
  });

  it("refuses a field out of shape", () => {
    const good = terms(v1);
    const sig = good.ownerSignature;
    for (const v of [2, 26, 29, 37]) {
      expect(
        badGrant({ ...good, ownerSignature: withV(sig, v) }).message,
      ).toMatch(/^ownerSignature has v = /);
    }
    for (const ownerSignature of [
      sig.slice(0, -2),
      `${sig}1b`,
      sig.slice(2),
      `${sig.slice(0, -4)}zz1b`,
    ]) {
      expect(badGrant({ ...good, ownerSignature }).message).toMatch(
        /^ownerSignature is 0x and 130 hex/,
      );
    }
    for (const r of [0n, N]) {
      expect(
        badGrant({ ...good, ownerSignature: `0x${hex64(r)}${sig.slice(66)}` })
          .message,
      ).toMatch(/^ownerSignature has r out of range/);
    }
    for (const s of [0n, N]) {
      expect(
        badGrant({ ...good, ownerSignature: withS(sig, s) }).message,
      ).toMatch(/^ownerSignature has s out of range/);
    }
    for (const poolId of [good.poolId.slice(0, -2), `0x${"zz".repeat(32)}`]) {
      expect(badGrant({ ...good, poolId }).message).toMatch(/^poolId is 0x/);
    }
    expect(badGrant({ ...good, signer: `${good.signer}00` }).message).toMatch(
      /^signer is 0x/,
    );
    for (const spendingCap of [-1n, 1n << 64n, 10 as unknown as bigint]) {
      expect(badGrant({ ...good, spendingCap }).message).toMatch(
        /^spendingCap is a u64/,
      );
    }
    for (const expiry of [-1n, 1n << 64n, 1_900_000_000 as unknown as bigint]) {
      expect(badGrant({ ...good, expiry }).message).toMatch(/^expiry is a u64/);
    }
    expect(badGrant(null as unknown as Capability).message).toMatch(
      /^a grant is an object/,
    );
  });
});

describe("parseCapability", () => {
  it("decodes both vectors to their terms and owner", async () => {
    for (const vector of fixture.vectors) {
      const grant = parseCapability(vector.token);
      expect(grant).toEqual(terms(vector));
      const owner = await recoverTypedDataAddress({
        domain,
        types,
        primaryType: "Capability",
        message: message(grant.expiry),
        signature: grant.ownerSignature as Hex,
      });
      expect(owner).toBe(fixture.owner);
    }
  });

  it("rejects a body that is not canonical base64url", () => {
    const insert = (c: string) =>
      `${PREFIX}${body1.slice(0, 89)}${c}${body1.slice(89)}`;
    for (const token of [
      `${v1.token}=`,
      `${v1.token}==`,
      `${PREFIX}${body1.replace("_", "/")}`,
      `${PREFIX}${body1.replace("-", "+")}`,
      insert(" "),
      insert("\n"),
      insert("."),
      `${v1.token.slice(0, -1)}x`,
    ]) {
      expect(bad(token).message).toMatch(/base64url/);
    }
  });

  it("rejects a body that is not 178 characters, before it decodes it", () => {
    for (const body of [
      "",
      body1.slice(0, 176),
      body1.slice(0, 177),
      `${body1}A`,
      // Not base64url either: the length is the fault it reports.
      " ".repeat(1000),
    ]) {
      expect(bad(`${PREFIX}${body}`).message).toContain(
        `is ${body.length} characters, not 178`,
      );
    }
  });

  it("round-trips the u64 maximum as the cap and the expiry", () => {
    const max = (1n << 64n) - 1n;
    const grant = { ...terms(v1), spendingCap: max, expiry: max };
    expect(parseCapability(encodeCapability(grant))).toEqual(grant);
  });

  it("rejects a missing or foreign prefix", () => {
    for (const token of [
      `DCAP1:${body1}`,
      ` ${v1.token}`,
      body1,
      undefined as unknown as string,
    ]) {
      expect(bad(token).message).toMatch(/dcap1:/);
    }
  });

  it("rejects a v other than 27 or 28, and a high s", () => {
    for (const v of [0, 1, 29, 37]) {
      const bytes = Buffer.from(body1, "base64url");
      bytes[132] = v;
      const token = `${PREFIX}${bytes.toString("base64url")}`;
      expect(bad(token).message).toMatch(new RegExp(`v = ${v},`));
    }
    expect(bad(fixture.highS.token).message).toMatch(/high s/);
    expect(parseCapability(tokenWithS(HALF_N)).ownerSignature).toBe(
      withS(v1.signature, HALF_N),
    );
    expect(bad(tokenWithS(HALF_N + 1n)).message).toMatch(/high s/);
  });
});
