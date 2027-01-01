import { describe, expect, it } from "vitest";
import {
  DecdnClient,
  DecdnError,
  parseCapability,
  type CapabilityTerms,
} from "../../src/index.js";
import { EXPIRY_MARGIN_SECS, FakeGateway } from "../fake-gateway.js";
import fixture from "../fixtures/capability.json" with { type: "json" };
import { dcap } from "../support/dcap.js";

// Vector 1 of the pinned `dcap1:` vectors, as one flat record.
const capability = {
  ...fixture,
  ...(fixture.vectors[0] as (typeof fixture.vectors)[number]),
};

async function open(fake: FakeGateway) {
  return DecdnClient.open({ gatewayUrl: fake.url, fetch: fake.fetch });
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DecdnError);
    return (e as DecdnError).code;
  }
  return "resolved";
}

const POOL_A = `0x${"aa".repeat(32)}`;
const POOL_B = `0x${"bb".repeat(32)}`;
const POOL_C = `0x${"cc".repeat(32)}`;
const POOL_D = `0x${"dd".repeat(32)}`;

/** Terms for any request. The fake checks a signature's length alone. */
const ANY = { hosts: "any", signature: `0x${"ab".repeat(65)}` } as const;

// Registration bodies that `decdn pool assign` prints, with `--any-host` and
// with two hosts and both limits.
const TOKEN =
  "dcap1:AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQGrq6urq6urq6urq6urq6urq6urqwAAAAAATEtAAAAAAHE_swCciyhWPtnUQNQJqctPMYh50fwXlMJ4WW45F25P-wvr_S7fT4DoES_U1eX1MIS5XKXC6nAIxs919FtFU8U78bl0Gw";
const ASSIGNED = [
  `{"capability":"${TOKEN}","terms":{"hosts":"any","signature":"0x68233e76903e5098a0fc7afe3aef28beadedf321b41ee55b11d2d4ba0fe5255165802b81e12b1aa0ef30f280d566f02e7cdeef10f3de04aaaefcc9e2233697fe1b"}}`,
  `{"capability":"${TOKEN}","terms":{"hosts":["www.example.com","7.decdn.link"],"max_blob_mb":64,"challenge_above_mb":0,"signature":"0x1774ee64bb32c31c992a676392fd2b64d8157c79ba6ff8a24fa6ea5b69c382e07cd9430a775cc6eae0dea3ae4601e302c6ef4bea1687961252039d3f04e7a0991c"}}`,
];

describe("loopback API", () => {
  it("names the pending key, registers a capability that claims it, and lists it", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const c = await open(fake);
    const { address } = await c.loopback.delegate();
    expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect((await c.loopback.delegate()).address).toBe(address);
    fake.pending = capability.signer.toLowerCase();
    const registered = await c.loopback.registerCapability({
      capability: capability.token,
      terms: ANY,
    });
    expect({ ...registered, signer: registered.signer.toLowerCase() }).toEqual({
      signer: capability.signer,
      pool: capability.poolId,
      expiry: BigInt(capability.expiry),
    });
    expect((await c.loopback.delegate()).address.toLowerCase()).not.toBe(
      capability.signer,
    );
    const listed = await c.loopback.capabilities();
    expect(
      listed.map((l) => ({ ...l, signer: l.signer.toLowerCase() })),
    ).toEqual([
      {
        cap: BigInt(capability.spendingCap),
        expiry: BigInt(capability.expiry),
        pool: capability.poolId,
        signer: capability.signer,
        spent: false,
      },
    ]);
    const put = fake.seen.find((s) => s.method === "PUT");
    expect(put?.headers.get("content-type")).toBe("application/json");
    for (const s of fake.seen) {
      expect(s.headers.get("x-decdn-host")).toBeNull();
    }
  });

  it("sends the body `decdn pool assign` prints as it is, and reads the terms back", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const bodies: string[] = [];
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: async (input, init) => {
        if (init?.method === "PUT") bodies.push(String(init.body));
        return fake.fetch(input, init);
      },
    });
    const registrations = [];
    for (const line of ASSIGNED) {
      const body = JSON.parse(line) as {
        capability: string;
        terms: CapabilityTerms;
      };
      fake.pending = parseCapability(body.capability).signer.toLowerCase();
      // Both lines hold one token, which one gateway registers once.
      fake.capabilities.splice(0);
      registrations.push(await c.loopback.registerCapability(body));
    }
    expect(bodies).toEqual(ASSIGNED);
    expect(registrations[0]).not.toHaveProperty("hosts");
    expect(registrations[0]).not.toHaveProperty("max_blob_mb");
    expect(registrations[0]).not.toHaveProperty("challenge_above_mb");
    const named = {
      hosts: ["www.example.com", "7.decdn.link"],
      max_blob_mb: 64n,
      challenge_above_mb: 0n,
    };
    expect(registrations[1]).toMatchObject(named);
    const held = await c.loopback.capabilities();
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject(named);
  });

  it("sends and reads a limit past 2^53 exactly", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const c = await open(fake);
    const { address } = await c.loopback.delegate();
    const big = (1n << 64n) - 1n;
    const registered = await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_A, signer: address }),
      terms: { ...ANY, max_blob_mb: big },
    });
    expect(registered.max_blob_mb).toBe(big);
    expect(registered).not.toHaveProperty("challenge_above_mb");
    expect((await c.loopback.capabilities())[0]?.max_blob_mb).toBe(big);
  });

  it("holds capabilities from several pools on one key, one per pool", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const c = await open(fake);
    const { address } = await c.loopback.delegate();
    await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_A, signer: address }),
      terms: ANY,
    });
    await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_B, signer: address }),
      terms: ANY,
    });
    expect(
      await code(
        c.loopback.registerCapability({
          capability: dcap({ pool: POOL_A, signer: address, cap: 5n }),
          terms: ANY,
        }),
      ),
    ).toBe("CONFLICT");
    expect((await c.loopback.capabilities()).map((l) => l.pool)).toEqual([
      POOL_A,
      POOL_B,
    ]);
  });

  it("maps the API's refusals", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const c = await open(fake);
    // A key the gateway does not hold.
    expect(
      await code(
        c.loopback.registerCapability({
          capability: capability.token,
          terms: ANY,
        }),
      ),
    ).toBe("CONFLICT");
    const { address } = await c.loopback.delegate();
    for (const bad of [
      "dcap1:AAAA",
      dcap({ pool: POOL_A, signer: address, cap: 0n }),
      dcap({
        pool: POOL_A,
        signer: address,
        expiry:
          BigInt(Math.floor(Date.now() / 1000)) + EXPIRY_MARGIN_SECS - 10n,
      }),
    ]) {
      expect(
        await code(
          c.loopback.registerCapability({ capability: bad, terms: ANY }),
        ),
        bad,
      ).toBe("UNPROCESSABLE");
    }
    const good = dcap({ pool: POOL_A, signer: address });
    const { signature } = ANY;
    for (const body of [
      `{"capability":"${good}"}`,
      `{"capability":"${good}","terms":"any"}`,
      `{"capability":"${good}","terms":null}`,
      `{"capability":"${good}","terms":{"hosts":"any"}}`,
      `{"capability":"${good}","terms":{"signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"*","signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":[7],"signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"any","signature":"${signature}"},"extra":1}`,
      `{"capability":"${good}","terms":{"hosts":"any","signature":"${signature}","extra":1}}`,
      `{"capability":"${good}","terms":{"hosts":"any","max_blob_mb":"7","signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"any","max_blob_mb":"#7","signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"any","max_blob_mb":1.5,"signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"any","challenge_above_mb":-1,"signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"any","challenge_above_mb":18446744073709551616,"signature":"${signature}"}}`,
      `{"capability":"${good}","terms":{"hosts":"any","signature":"0xab"}}`,
    ]) {
      const r = await fake.fetch(`${fake.url}/_capability`, {
        method: "PUT",
        body,
      });
      expect(r.status, body).toBe(422);
    }
    // Terms the SDK can write and the gateway refuses.
    for (const terms of [
      { ...ANY, max_blob_mb: 0 },
      { ...ANY, hosts: [] },
      { ...ANY, hosts: Array.from({ length: 17 }, (_, i) => `h${i}.example`) },
      { ...ANY, hosts: ["WWW.example.com"] },
      { ...ANY, hosts: ["www.example.com:443"] },
      { ...ANY, hosts: ["www.example.com."] },
      { ...ANY, hosts: ["*.example.com"] },
      { ...ANY, hosts: ["localhost"] },
    ]) {
      expect(
        await code(c.loopback.registerCapability({ capability: good, terms })),
        JSON.stringify(terms),
      ).toBe("UNPROCESSABLE");
    }
    expect(fake.capabilities).toHaveLength(0);
    // The gateway reads the terms signature only once it holds the key.
    const unheld = await fake.fetch(`${fake.url}/_capability`, {
      method: "PUT",
      body: `{"capability":"${capability.token}","terms":{"hosts":"any","signature":"0xab"}}`,
    });
    expect(unheld.status).toBe(409);
    const seen = fake.seen.length;
    for (const terms of [
      undefined,
      null,
      "any",
      {},
      { signature },
      { hosts: "*", signature },
      { hosts: [7], signature },
      { hosts: new Array<string>(1), signature },
      { hosts: "any" },
      { hosts: "any", signature: "0xab" },
      { hosts: "any", signature: `0x${"zz".repeat(65)}` },
      { hosts: "any", signature, namespaces: [7] },
      { hosts: "any", signature, max_blob_mb: 0.5 },
      { hosts: "any", signature, max_blob_mb: "7" },
      { hosts: "any", signature, max_blob_mb: null },
      { hosts: "any", signature, challenge_above_mb: -1 },
      { hosts: "any", signature, challenge_above_mb: 1n << 64n },
    ]) {
      expect(
        await code(
          c.loopback.registerCapability({
            capability: good,
            terms: terms as unknown as CapabilityTerms,
          }),
        ),
        JSON.stringify(terms, (_k, v: unknown) =>
          typeof v === "bigint" ? String(v) : v,
        ),
      ).toBe("CONFIG");
    }
    expect(fake.seen).toHaveLength(seen);
    const preflight = await fake.fetch(`${fake.url}/_delegate`, {
      method: "OPTIONS",
      headers: { origin: "https://app.example" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });

  const SIGNER = `0x${"11".repeat(20)}`;
  const answers = {
    delegate: {
      path: "/_delegate",
      call: (c: DecdnClient) => c.loopback.delegate(),
      good: { address: SIGNER },
      missing: "address",
      wrong: { address: 7 },
    },
    registerCapability: {
      path: "/_capability",
      call: (c: DecdnClient) =>
        c.loopback.registerCapability({ capability: "dcap1:x", terms: ANY }),
      good: { signer: SIGNER, pool: POOL_A, expiry: 9 },
      missing: "pool",
      wrong: { signer: SIGNER, pool: POOL_A, expiry: "9" },
    },
    capabilities: {
      path: "/_capability",
      call: (c: DecdnClient) => c.loopback.capabilities(),
      good: [{ signer: SIGNER, pool: POOL_A, cap: 1, expiry: 9, spent: false }],
      missing: "spent",
      wrong: [
        {
          signer: SIGNER,
          pool: POOL_A,
          cap: 1,
          expiry: 9,
          spent: false,
          hosts: ["www.example.com", 8],
        },
      ],
    },
  };

  async function refusal(
    body: string,
    call: (c: DecdnClient) => Promise<unknown>,
  ): Promise<DecdnError> {
    const c = await DecdnClient.open({
      gatewayUrl: "http://127.0.0.1:8484",
      fetch: () => Promise.resolve(new Response(body)),
    });
    try {
      await call(c);
    } catch (e) {
      expect(e).toBeInstanceOf(DecdnError);
      return e as DecdnError;
    }
    throw new Error("resolved");
  }

  it.each(Object.entries(answers))(
    "reports %s's answer outside the contract as HTTP, with the body",
    async (_name, a) => {
      const missing = JSON.stringify(a.good, (key, value: unknown) =>
        key === a.missing ? undefined : value,
      );
      for (const body of [
        "<h1>another server</h1>",
        missing,
        JSON.stringify(a.wrong),
      ]) {
        const e = await refusal(body, a.call);
        expect(e.code).toBe("HTTP");
        expect(e.message).toMatch(
          `the gateway's answer to ${a.path} is not the JSON its contract names: `,
        );
        expect(e.body).toBe(body);
      }
      expect(
        await a.call(
          await DecdnClient.open({
            gatewayUrl: "http://127.0.0.1:8484",
            fetch: () => Promise.resolve(new Response(JSON.stringify(a.good))),
          }),
        ),
      ).toBeDefined();
    },
  );

  it("is offered on a loopback client alone", async () => {
    const fake = new FakeGateway({ mode: "public" });
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: fake.fetch,
    });
    await expect(c.loopback.delegate()).rejects.toMatchObject({
      code: "CONFIG",
      message:
        "the SDK offers the delegate and capability API on a loopback client alone: open one on a localhost or loopback-address URL",
    });
    expect(fake.seen).toHaveLength(0);
  });
});

describe("loopback payment", () => {
  it("pays in registration order, and last with a capability whose pull stopped for funding", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const [one, two, three, four, five, six] = [
      "one",
      "two",
      "three",
      "four",
      "five",
      "six",
    ].map((s) => fake.addBlob(s));
    const c = await open(fake);
    const first = (await c.loopback.delegate()).address;
    await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_A, signer: first }),
      terms: ANY,
    });
    const second = (await c.loopback.delegate()).address;
    await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_B, signer: second }),
      terms: ANY,
    });
    await (await c.get(`decdn:${one}`)).bytes();
    expect(fake.paid.map((r) => r.pool)).toEqual([POOL_A]);
    fake.drained.add(POOL_A);
    await (await c.get(`decdn:${two}`)).bytes();
    expect(fake.paid.map((r) => r.pool)).toEqual([POOL_A, POOL_B]);
    expect(
      (await c.loopback.capabilities()).map((l) => [l.pool, l.spent]),
    ).toEqual([
      [POOL_A, false],
      [POOL_B, false],
    ]);
    fake.drained.add(POOL_B);
    expect(await code(c.get(`decdn:${three}`))).toBe("PAYMENT_REQUIRED");
    // A blob the cache holds whole needs no capability.
    expect(await (await c.get(`decdn:${one}`)).text()).toBe("one");
    expect(fake.paid).toHaveLength(2);
    // Both pay last now, A after B: it stopped again in the last request.
    const register = async (pool: string) => {
      const signer = (await c.loopback.delegate()).address;
      await c.loopback.registerCapability({
        capability: dcap({ pool, signer }),
        terms: ANY,
      });
    };
    const payer = () => fake.paid.at(-1)?.pool;
    fake.drained.clear();
    fake.truncated.add(three as string);
    const cut = await c.get(`decdn:${three}`);
    await expect(cut.bytes()).rejects.toThrow();
    expect(payer()).toBe(POOL_B);
    // The cut pull gave B no place back, so a new capability pays before it.
    await register(POOL_C);
    await (await c.get(`decdn:${four}`)).bytes();
    expect(payer()).toBe(POOL_C);
    fake.drained.add(POOL_C);
    await (await c.get(`decdn:${five}`)).bytes();
    expect(payer()).toBe(POOL_B);
    // That pull ended whole, so B pays in its place again.
    await register(POOL_D);
    await (await c.get(`decdn:${six}`)).bytes();
    expect(payer()).toBe(POOL_B);
  });

  it("pays in registration order whatever hosts the terms name", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const one = fake.addBlob("one");
    const c = await open(fake);
    const { address } = await c.loopback.delegate();
    await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_A, signer: address }),
      terms: { ...ANY, hosts: ["www.example.com"] },
    });
    await c.loopback.registerCapability({
      capability: dcap({ pool: POOL_B, signer: address }),
      terms: ANY,
    });
    expect(await (await c.get(`decdn:${one}?ns=7`)).text()).toBe("one");
    expect(fake.paid.map((r) => r.pool)).toEqual([POOL_A]);
  });

  it("skips a capability inside the expiry margin", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const blob = fake.addBlob("paid bytes");
    fake.capabilities.push(
      {
        signer: "0x01",
        pool: POOL_A,
        cap: 1n,
        expiry: BigInt(Math.floor(Date.now() / 1000)) + 60n,
      },
      {
        signer: "0x02",
        pool: POOL_B,
        cap: 1n,
        expiry: 1_900_000_000n,
      },
    );
    const c = await open(fake);
    await (await c.get(`decdn:${blob}`)).bytes();
    expect(fake.paid.map((r) => r.pool)).toEqual([POOL_B]);
  });
});
