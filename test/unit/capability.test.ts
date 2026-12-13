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
import { describe, expect, it } from "vitest";
import {
  DecdnError,
  encodeCapability,
  parseCapability,
  type Capability,
} from "../../src/index.js";
import fixture from "../fixtures/capability.json" with { type: "json" };

const PREFIX = "dcap1:";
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

function badInput(grant: Capability): DecdnError {
  try {
    encodeCapability(grant);
  } catch (e) {
    expect(e).toBeInstanceOf(DecdnError);
    expect((e as DecdnError).code).toBe("CONFIG");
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
  });

  it("refuses a field out of shape", () => {
    const good = terms(v1);
    for (const v of [2, 26, 29, 37]) {
      expect(
        badInput({ ...good, ownerSignature: withV(good.ownerSignature, v) })
          .message,
      ).toMatch(/v = /);
    }
    const r = "11".repeat(32);
    for (const ownerSignature of [
      good.ownerSignature.slice(0, -2),
      good.ownerSignature.slice(2),
      `0x${r}${"00".repeat(32)}1b`,
      `0x${r}${"ff".repeat(32)}1b`,
    ]) {
      badInput({ ...good, ownerSignature });
    }
    badInput({ ...good, poolId: good.poolId.slice(0, -2) });
    badInput({ ...good, signer: `${good.signer}00` });
    badInput({ ...good, spendingCap: -1n });
    badInput({ ...good, expiry: 1n << 64n });
    badInput({ ...good, expiry: 1_900_000_000 as unknown as bigint });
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

  it("rejects a payload that is not 133 bytes", () => {
    expect(bad(`${PREFIX}${body1.slice(0, 176)}`).message).toMatch(
      /132 bytes, not 133/,
    );
    bad(`${PREFIX}${body1.slice(0, 177)}`);
    expect(bad(`${v1.token}A`).message).toMatch(/134 bytes, not 133/);
    expect(bad(PREFIX).message).toMatch(/0 bytes, not 133/);
  });

  it("rejects a missing or foreign prefix", () => {
    for (const token of [`DCAP1:${body1}`, ` ${v1.token}`, body1]) {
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
  });
});
