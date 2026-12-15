// The SDK against a public gateway: the fake by default, the real binary
// when decdn's contract run runs this file with DECDN_CONTRACT:
// https://github.com/decdn/decdn/blob/main/crates/e2e/src/sdk_contract.rs
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  blake3Hex,
  DecdnError,
  hashToBase32,
  type DecdnClient,
} from "../../src/index.js";
import { contract, shippedAfter, type Contract } from "./fixture.js";

let c: Contract;
let client: DecdnClient;
const run = await contract("public");

beforeAll(async () => {
  if (run === undefined) return;
  c = run;
  client = await c.open();
});

afterAll(async () => {
  await run?.close();
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DecdnError);
    return (e as DecdnError).code;
  }
  return "resolved";
}

describe.skipIf(run === undefined)("public gateway contract", () => {
  it("streams a blob from the bare host, verified, readable by any origin", async () => {
    const r = await client.get(`decdn:${c.blob}`);
    expect(r.status).toBe(200);
    expect(r.verified).toBe(true);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(blake3Hex(await r.bytes())).toBe(c.blob);
  });

  // decdn/decdn#2817, after v0.3.1.
  if (shippedAfter("0.3.1")) {
    it("lets any origin see a response's content encoding", async () => {
      const r = await c.fetch(`${c.gatewayUrl}/${c.blob}`, {
        headers: { origin: "https://app.example" },
      });
      expect(r.status).toBe(200);
      const exposed = (r.headers.get("access-control-expose-headers") ?? "")
        .split(",")
        .map((h) => h.trim().toLowerCase());
      expect(exposed).toContain("content-encoding");
      expect(exposed).toContain("content-length");
      await r.arrayBuffer();
    });
  }

  // Capabilities-only public gateways, after v0.3.1: the harness registers
  // a capability through the bare host's API before the suite runs.
  if (shippedAfter("0.3.1")) {
    const fromApp = { headers: { origin: "https://app.example" } };
    const KEYS = ["cap", "expiry", "pool", "signer", "spent"];
    const keysOf = (list: unknown) =>
      (list as object[]).map((e) => Object.keys(e).sort());

    it("names its pending key on the bare host to any origin", async () => {
      const r = await c.fetch(`${c.gatewayUrl}/_delegate`, fromApp);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      const { address } = (await r.json()) as { address: string };
      expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    });

    it("lists the capability it holds on the bare host to any origin", async () => {
      const r = await c.fetch(`${c.gatewayUrl}/_capability`, fromApp);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      const list = (await r.json()) as { spent: boolean }[];
      expect(list.length).toBeGreaterThan(0);
      for (const keys of keysOf(list)) expect(keys).toEqual(KEYS);
      expect(list.some((e) => !e.spent)).toBe(true);
    });

    it("reports its capabilities in /_status, with no allowance", async () => {
      const r = await c.fetch(`${c.gatewayUrl}/_status`, fromApp);
      expect(r.status).toBe(200);
      expect(r.headers.get("access-control-allow-origin")).toBe("*");
      const status = (await r.json()) as Record<string, unknown>;
      expect(status).not.toHaveProperty("allowance");
      expect(Array.isArray(status.capabilities)).toBe(true);
      for (const keys of keysOf(status.capabilities))
        expect(keys).toEqual(KEYS);
    });

    it("answers an API preflight on the bare host only", async () => {
      const preflight = {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example",
          "access-control-request-method": "PUT",
          "access-control-request-headers": "content-type",
        },
      };
      const bare = await c.fetch(`${c.gatewayUrl}/_capability`, preflight);
      expect(bare.status).toBe(204);
      expect(bare.headers.get("access-control-allow-origin")).toBe("*");
      const site = new URL(client.siteUrl(`decdn:${c.bundle}/`)).origin;
      for (const path of ["/_delegate", "/_capability", "/_status"]) {
        const off = await c.fetch(`${site}${path}`, preflight);
        expect(off.status, path).toBe(404);
        await off.arrayBuffer();
        const get = await c.fetch(`${site}${path}`, {});
        expect(get.status, path).toBe(404);
        await get.arrayBuffer();
      }
    });
  }

  it("verifies an entry fetched through its site", async () => {
    const r = await client.get(`decdn:${c.bundle}/a.txt`);
    expect(r.verified).toBe(true);
    expect(r.contentType).toBe("text/plain; charset=utf-8");
    expect(r.contentLength).toBe(c.files["a.txt"]?.length);
    expect(await r.bytes()).toEqual(c.files["a.txt"]);
  });

  it("verifies a page by its entry hash, unrewritten, typed as its site serves it", async () => {
    const r = await client.get(`decdn:${c.bundle}/index.html`);
    expect(r.verified).toBe(true);
    expect(r.contentType).toBe("text/html; charset=utf-8");
    expect(await r.bytes()).toEqual(c.files["index.html"]);
  });

  // One-label namespace-hint site hosts, `<ns>-<hash32>`
  // (decdn/decdn#2784), after v0.3.1.
  if (shippedAfter("0.3.1")) {
    it("reads a manifest and an entry with a namespace hint", async () => {
      const m = await client.manifest(`decdn:${c.bundle}/?ns=7`);
      expect(m.hash).toBe(c.bundle);
      const r = await client.get(`decdn:${c.bundle}/a.txt?ns=7`);
      expect(r.verified).toBe(true);
      expect(await r.bytes()).toEqual(c.files["a.txt"]);
    });
  }

  it("cuts a window from a page its site answers whole", async () => {
    const whole = await (
      await client.get(`decdn:${c.bundle}/index.html`, { verify: false })
    ).bytes();
    const r = await client.get(`decdn:${c.bundle}/index.html`, {
      range: { offset: 1, length: 3 },
    });
    expect(r.status).toBe(200);
    expect(r.verified).toBe("skipped");
    expect(r.contentRange?.offset).toBe(1);
    expect(await r.bytes()).toEqual(whole.subarray(1, 4));
  });

  it("rewrites the page on its site", async () => {
    const r = await client.get(`decdn:${c.bundle}/index.html`, {
      verify: false,
    });
    expect(await r.text()).toContain(`/_decdn/${c.blob}`);
  });

  // A site is served as a web host serves one, with no gateway policy
  // (decdn/decdn#3194), after v0.3.1.
  if (shippedAfter("0.3.1")) {
    it("sets no content security policy on a site page", async () => {
      const r = await client.get(`decdn:${c.bundle}/index.html`, {
        verify: false,
      });
      expect(r.headers.get("content-security-policy")).toBeNull();
      await r.bytes();
    });
  }

  it("serves a window of a sized entry as 206", async () => {
    const r = await client.get(`decdn:${c.bundle}/data.bin`, {
      range: { offset: 1000, length: 5000 },
    });
    expect(r.status).toBe(206);
    expect(r.verified).toBe("skipped");
    const size = c.files["data.bin"]?.length ?? 0;
    expect(r.contentRange).toEqual({ offset: 1000, length: 5000, size });
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect(await r.bytes()).toEqual(c.files["data.bin"]?.subarray(1000, 6000));
  });

  it("refuses a window past the end with the size", async () => {
    const size = c.files["a.txt"]?.length ?? 0;
    const e = await client
      .get(`decdn:${c.bundle}/a.txt`, { range: { offset: size } })
      .catch((e: unknown) => e);
    expect((e as DecdnError).code).toBe("RANGE_NOT_SATISFIABLE");
    expect((e as DecdnError).size).toBe(size);
  });

  it("answers HEAD on an entry from the manifest", async () => {
    const m = await client.manifest(c.bundle);
    const entry = m.entries.find((e) => e.path === "data.bin");
    expect(await client.head(`decdn:${c.bundle}/data.bin`)).toEqual({
      size: entry?.size,
      hash: entry?.hash,
      contentType: "application/octet-stream",
    });
  });

  it("reads the manifest the bundle hash names", async () => {
    const m = await client.manifest(`decdn:${c.bundle}/`);
    expect(m.hash).toBe(c.bundle);
    expect(m.entries.map((e) => e.path).sort()).toEqual(
      Object.keys(c.files).sort(),
    );
  });

  it("answers a ranged preflight from any origin", async () => {
    const site = client.siteUrl(`decdn:${c.bundle}/data.bin`);
    const r = await c.fetch(site, {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example",
        "access-control-request-method": "GET",
        "access-control-request-headers": "range",
      },
    });
    expect(r.status).toBe(204);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("access-control-allow-methods")).toBe("GET, HEAD");
    expect(r.headers.get("access-control-allow-headers")).toBe("range");
    expect(r.headers.get("access-control-expose-headers")).toContain(
      "Content-Range",
    );
  });

  it("answers a pointer preflight on the bare host only", async () => {
    const preflight = {
      method: "OPTIONS",
      headers: {
        origin: "https://app.example",
        "access-control-request-method": "PUT",
        "access-control-request-headers": "content-type",
      },
    };
    const bare = await c.fetch(`${c.gatewayUrl}/_pointer`, preflight);
    expect(bare.status).toBe(204);
    expect(bare.headers.get("access-control-allow-methods")).toBe("PUT");
    expect(bare.headers.get("access-control-allow-headers")).toBe(
      "content-type",
    );
    const site = new URL(client.siteUrl(`decdn:${c.bundle}/`));
    const off = await c.fetch(`${site.origin}/_pointer`, preflight);
    expect(off.status).toBe(404);
  });

  it("lets any origin read a refusal", async () => {
    const size = c.files["a.txt"]?.length ?? 0;
    const r = await c.fetch(client.siteUrl(`decdn:${c.bundle}/a.txt`), {
      headers: { origin: "https://app.example", range: `bytes=${size}-` },
    });
    expect(r.status).toBe(416);
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
    expect(r.headers.get("access-control-expose-headers")).toContain(
      "Content-Range",
    );
  });

  it("refuses an unknown host", async () => {
    const r = await c.fetch("http://evil.example/", {});
    expect(r.status).toBe(403);
  });

  // decdn/decdn#2818, after v0.3.1.
  if (shippedAfter("0.3.1")) {
    it("serves a directory under a site's /_decdn/ as its index.html, and redirects keep the query", async () => {
      const index = c.files["docs/index.html"];
      if (index === undefined)
        throw new Error("the fixture bundle has no docs/index.html");
      const site = new URL(client.siteUrl(`decdn:${c.bundle}/`)).origin;
      // The gateway treats a request without Sec-Fetch-Mode as a navigation
      // and redirects it from /_decdn/ to the bundle's site; these headers
      // make it a page's own request.
      const page = {
        redirect: "manual",
        headers: { "sec-fetch-mode": "cors", "sec-fetch-site": "same-origin" },
      } as const;
      for (const [query, location] of [
        ["", "docs/"],
        ["?ns=7", "docs/?ns=7"],
      ]) {
        const r = await c.fetch(
          `${site}/_decdn/${c.bundle}/docs${query}`,
          page,
        );
        expect(r.status).toBe(302);
        expect(r.headers.get("location")).toBe(location);
      }
      // `?ns=` routes the pull by a namespace the network need not serve, so
      // the directory's index is fetched without it.
      const dir = await c.fetch(`${site}/_decdn/${c.bundle}/docs/`, page);
      expect(dir.status).toBe(200);
      expect(new Uint8Array(await dir.arrayBuffer())).toEqual(index);
      const head = await c.fetch(`${site}/_decdn/${c.bundle}/docs/`, {
        ...page,
        method: "HEAD",
      });
      expect(head.status).toBe(302);
      expect(head.headers.get("location")).toBe(`${site}/docs/`);
      for (const method of ["GET", "HEAD"]) {
        const own = await c.fetch(`${site}/docs?tab=2`, { ...page, method });
        expect(own.status, method).toBe(302);
        expect(own.headers.get("location"), method).toBe("docs/?tab=2");
      }
    });
  }

  it("redirects a bundle on the bare host to its site", async () => {
    const r = await c.fetch(`${c.gatewayUrl}/${c.bundle}/a.txt`, {
      redirect: "manual",
    });
    expect(r.status).toBe(302);
    expect(r.headers.get("location")).toBe(
      `${new URL(c.gatewayUrl).protocol}//${hashToBase32(c.bundle)}.${new URL(c.gatewayUrl).host}/a.txt`,
    );
  });

  it("stores a pointer the namespace's owner signs, and its host serves the bundle", async () => {
    const p = c.pointer;
    if (p === undefined) throw new Error("the fixture has no pointer");
    const signer = { privateKey: p.privateKey };
    const set = await client.pointer.set({
      namespace: p.namespace,
      root: `decdn:${c.bundle}/`,
      signer,
    });
    expect(set.root).toBe(c.bundle);
    expect(set.url).toBe(client.namespaceUrl(p.namespace));
    const page = await c.fetch(`${set.url}a.txt`, {});
    expect(page.status).toBe(200);
    expect(new Uint8Array(await page.arrayBuffer())).toEqual(c.files["a.txt"]);
    const replay = await client.pointer
      .set({ namespace: p.namespace, root: c.bundle, seq: set.seq, signer })
      .catch((e: unknown) => e as DecdnError);
    expect((replay as DecdnError).code).toBe("CONFLICT");
    expect((replay as DecdnError).seq).toBe(set.seq);
    expect(
      await code(
        client.pointer.set({
          namespace: p.namespace,
          root: c.bundle,
          seq: set.seq + 1n,
          signer: { privateKey: `0x${"33".repeat(32)}` },
        }),
      ),
    ).toBe("FORBIDDEN");
  });
});
