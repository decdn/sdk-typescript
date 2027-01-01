import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DecdnClient,
  DecdnError,
  hashToBase32,
  type DecdnErrorCode,
} from "../../src/index.js";
import { FakeGateway } from "../fake-gateway.js";

/** A public gateway over a bundle and a blob, holding a capability unless `funded` is false. */
function publicFake(funded = true) {
  const fake = new FakeGateway({ mode: "public" });
  if (funded) fake.fund();
  const bundle = fake.addBundle(
    {
      "a.txt": "abc",
      "index.html": "<p>hi decdn:" + "ee".repeat(32) + "</p>",
      "css/site.css": "a { color: red }",
      "dir one/b.bin": new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      "unsized.txt": "no size",
    },
    ["unsized.txt"],
  );
  const blob = fake.addBlob("other bytes");
  return { fake, bundle, blob };
}

async function open(fake: FakeGateway, extra: Record<string, unknown> = {}) {
  return DecdnClient.open({
    gatewayUrl: fake.url,
    fetch: fake.fetch,
    ...extra,
  });
}

async function rejects(
  p: Promise<unknown>,
  code: DecdnErrorCode,
): Promise<DecdnError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(DecdnError);
    expect((e as DecdnError).code, (e as Error).message).toBe(code);
    return e as DecdnError;
  }
  throw new Error(`resolved, expected ${code}`);
}

function paths(fake: FakeGateway): string[] {
  return fake.seen.map((s) => {
    const u = new URL(s.url);
    return `${s.method} ${u.host}${u.pathname}${u.search}`;
  });
}

/** A fetch that serves the site URL of `a.txt` as `type`, rewritten. */
function servedAs(fake: FakeGateway, type: string): typeof fake.fetch {
  return async (input, init) => {
    const r = await fake.fetch(input, init);
    if (!/^\/a\.txt$/.test(new URL(String(input)).pathname)) return r;
    return new Response("rewritten", { headers: { "content-type": type } });
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("DecdnClient.open", () => {
  it("picks the context from the gateway URL", async () => {
    const { fake } = publicFake();
    expect((await open(fake)).context).toBe("public");
    const loop = new FakeGateway({ mode: "loopback" });
    expect(
      (
        await DecdnClient.open({
          gatewayUrl: "http://127.0.0.1:8484",
          fetch: loop.fetch,
        })
      ).context,
    ).toBe("loopback");
    expect(
      (await DecdnClient.open({ gatewayUrl: "https://gw.example" })).context,
    ).toBe("public");
  });

  it.each([
    "localhost",
    "LOCALHOST",
    "127.0.0.1",
    "127.1.2.3",
    "127.255.255.254",
    "127.1",
    "[::1]",
    "[0:0:0:0:0:0:0:1]",
  ])("opens a loopback client on %s", async (host) => {
    const c = await DecdnClient.open({ gatewayUrl: `http://${host}:8484` });
    expect(c.context).toBe("loopback");
  });

  it("normalises an IPv6 loopback spelling to [::1]", () => {
    expect(new URL("http://[0:0:0:0:0:0:0:1]:8484").hostname).toBe("[::1]");
  });

  it.each([
    "decdn.localhost",
    "0.0.0.0",
    "[::ffff:127.0.0.1]",
    "128.0.0.1",
    "126.0.0.1",
  ])("opens a public client on %s", async (host) => {
    const c = await DecdnClient.open({ gatewayUrl: `http://${host}:8484` });
    expect(c.context).toBe("public");
  });

  it("refuses no gateway outside a site page, and a URL that does not parse", async () => {
    await rejects(DecdnClient.open({}), "CONFIG");
    await rejects(DecdnClient.open({ gatewayUrl: "not a url" }), "CONFIG");
  });
});

describe("public context", () => {
  it("streams a blob from the bare host and verifies it", async () => {
    const { fake, blob } = publicFake();
    const c = await open(fake);
    const r = await c.get(`decdn:${blob}`);
    expect(r.status).toBe(200);
    expect(r.verified).toBe(true);
    expect(r.contentType).toBe("application/octet-stream");
    expect(r.contentLength).toBe(11);
    expect(await r.text()).toBe("other bytes");
    expect(paths(fake)).toEqual([`GET decdn.test/${blob}`]);
  });

  it("fails a tampered blob with HASH_MISMATCH, as a stream error and on bytes()", async () => {
    const { fake, blob } = publicFake();
    fake.tampered.add(blob);
    const c = await open(fake);
    await rejects((await c.get(`decdn:${blob}`)).bytes(), "HASH_MISMATCH");
    const reader = (await c.get(`decdn:${blob}`)).body.getReader();
    const err = await (async () => {
      for (;;) {
        try {
          if ((await reader.read()).done) return undefined;
        } catch (e) {
          return e;
        }
      }
    })();
    expect((err as DecdnError).code).toBe("HASH_MISMATCH");
  });

  it("still hashes a whole-body request the gateway answers with a window", async () => {
    const { fake, bundle, blob } = publicFake();
    const sized = bundle.entries.find((e) => e.path === "a.txt");
    const unsized = bundle.entries.find((e) => e.path === "unsized.txt");
    fake.partial.add(blob);
    fake.partial.add(sized?.hash ?? "");
    fake.partial.add(unsized?.hash ?? "");
    const c = await open(fake);
    const u = await c.get(`decdn:${bundle.hash}/unsized.txt`);
    expect(u.verified).toBe(true);
    await rejects(u.bytes(), "HASH_MISMATCH");
    for (const uri of [`decdn:${blob}`, `decdn:${bundle.hash}/a.txt`]) {
      const r = await c.get(uri);
      expect(r.verified).toBe(true);
      await rejects(r.bytes(), "TRUNCATED");
    }
  });

  it("fails a body the gateway cuts with TRUNCATED", async () => {
    const { fake, blob } = publicFake();
    fake.truncated.add(blob);
    const c = await open(fake);
    await rejects((await c.get(`decdn:${blob}`)).bytes(), "TRUNCATED");
    await rejects(
      (await c.get(`decdn:${blob}`, { verify: false })).bytes(),
      "TRUNCATED",
    );
  });

  it("fetches an entry through its site and verifies it against the manifest", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const r = await c.get(`decdn:${bundle.hash}/dir%20one/b.bin`);
    expect(r.verified).toBe(true);
    expect(r.contentLength).toBe(8);
    expect([...(await r.bytes())]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const label = hashToBase32(bundle.hash);
    expect(paths(fake)).toEqual([
      `GET decdn.test/${bundle.hash}`,
      `GET ${label}.decdn.test/dir%20one/b.bin`,
    ]);
  });

  it("fetches a page or a stylesheet by its entry hash, unrewritten", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const page = bundle.entries.find((e) => e.path === "index.html");
    const r = await c.get(`decdn:${bundle.hash}/index.html`);
    expect(r.verified).toBe(true);
    expect(r.contentType).toBe("text/html; charset=utf-8");
    expect(await r.text()).toContain("decdn:" + "ee".repeat(32));
    expect(paths(fake)).toEqual([
      `GET decdn.test/${bundle.hash}`,
      `GET decdn.test/${page?.hash}`,
    ]);
    const css = await c.get(`decdn:${bundle.hash}/css/site.css`);
    expect(css.contentType).toBe("text/css; charset=utf-8");
    expect(await css.text()).toBe("a { color: red }");
  });

  it("reads the manifest with the URI's namespace hint", async () => {
    const { fake, bundle } = publicFake();
    fake.namespaced.set(bundle.hash, 9n);
    const c = await open(fake);
    const r = await c.get(`decdn:${bundle.hash}/a.txt?ns=9`);
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("abc");
    expect(paths(fake)[0]).toBe(`GET decdn.test/${bundle.hash}?ns=9`);
    const m = await c.manifest(`decdn:${bundle.hash}/?ns=9`);
    expect(m.hash).toBe(bundle.hash);
    expect((await c.resolve(`decdn:${bundle.hash}/?ns=9`)).hash).toBe(
      bundle.hash,
    );
    expect(fake.seen).toHaveLength(2);
    await rejects(c.manifest(bundle.hash), "NOT_FOUND");
  });

  it("reads a directory's index.html by the directory's path, as its site does", async () => {
    const { fake } = publicFake();
    const docs = fake.addBundle({ "docs/index.html": "<p>docs</p>" });
    const c = await open(fake);
    const r = await c.get(`decdn:${docs.hash}/docs`);
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("<p>docs</p>");
    const off = await c.get(`decdn:${docs.hash}/docs`, { verify: false });
    expect(await off.text()).toBe("<p>docs</p>");
    await rejects(c.get(`decdn:${docs.hash}/doc`), "NOT_FOUND");
    const index = docs.entries.find((e) => e.path === "docs/index.html");
    expect((await c.head(`decdn:${docs.hash}/docs`)).hash).toBe(index?.hash);
    expect((await c.resolve(`decdn:${docs.hash}/docs`)).entry).toEqual(index);
  });

  it("cuts the window from a whole body the gateway answers a range with", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    // A site rewrites a page as it streams, so it answers a range whole.
    const page = await c.get(`decdn:${bundle.hash}/index.html`, {
      range: { offset: 3, length: 2 },
    });
    expect(page.status).toBe(200);
    expect(page.verified).toBe("skipped");
    expect(await page.text()).toBe("hi");
    const ignoring = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete("range");
        return fake.fetch(input, { ...init, headers });
      },
    });
    const r = await ignoring.get(`decdn:${bundle.hash}/dir%20one/b.bin`, {
      range: { offset: 2, length: 3 },
    });
    expect(r.status).toBe(200);
    expect(r.contentRange).toEqual({ offset: 2, length: 3, size: 8 });
    expect(r.contentLength).toBe(3);
    expect([...(await r.bytes())]).toEqual([3, 4, 5]);
    const tail = await ignoring.get(`decdn:${bundle.hash}/dir%20one/b.bin`, {
      range: { offset: 6 },
    });
    expect(tail.contentRange).toEqual({ offset: 6, length: 2, size: 8 });
    expect([...(await tail.bytes())]).toEqual([7, 8]);
  });

  it("refuses a window past the end of a whole body, as the gateway's 416", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.delete("range");
        return fake.fetch(input, { ...init, headers });
      },
    });
    const e = await rejects(
      c.get(`decdn:${bundle.hash}/dir%20one/b.bin`, { range: { offset: 8 } }),
      "RANGE_NOT_SATISFIABLE",
    );
    expect(e.size).toBe(8);
    // A rewritten page streams with no length: the window has its offset
    // alone, and one past the end fails as the body ends.
    const page = await c.get(`decdn:${bundle.hash}/index.html`, {
      range: { offset: 3 },
    });
    expect(page.contentRange).toEqual({ offset: 3 });
    expect(page.contentLength).toBeUndefined();
    const past = await c.get(`decdn:${bundle.hash}/index.html`, {
      range: { offset: 10_000 },
    });
    await rejects(past.bytes(), "RANGE_NOT_SATISFIABLE");
  });

  it("answers a range of an empty whole body empty", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: () =>
        Promise.resolve(
          new Response(new Uint8Array(), {
            headers: { "content-length": "0" },
          }),
        ),
    });
    const r = await c.get(`decdn:${bundle.hash}/dir%20one/b.bin`, {
      range: { offset: 5, length: 2 },
    });
    expect(r.contentLength).toBe(0);
    expect(r.contentRange).toEqual({ offset: 5, length: 0, size: 0 });
    expect(await r.bytes()).toEqual(new Uint8Array());
  });

  it("fails a whole body that ends before its window with TRUNCATED", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: () =>
        Promise.resolve(
          new Response(new Uint8Array([1, 2, 3, 4]), {
            headers: { "content-length": "8" },
          }),
        ),
    });
    const uri = `decdn:${bundle.hash}/dir%20one/b.bin`;
    const short = await c.get(uri, { range: { offset: 2, length: 4 } });
    await rejects(short.bytes(), "TRUNCATED");
    // A window that ends before the body does is whole.
    const head = await c.get(uri, { range: { offset: 0, length: 2 } });
    expect([...(await head.bytes())]).toEqual([1, 2]);
  });

  it("drops a manifest read every caller gave up on", async () => {
    const { fake, bundle } = publicFake();
    const signals: AbortSignal[] = [];
    let stall = true;
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: (input, init) => {
        if (!stall) return fake.fetch(input, init);
        const signal = init?.signal;
        if (signal) signals.push(signal);
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    });
    const a = new AbortController();
    const b = new AbortController();
    const first = c.manifest(bundle.hash, a.signal);
    const second = c.manifest(bundle.hash, b.signal);
    a.abort(new Error("a"));
    await expect(first).rejects.toThrow("a");
    expect(signals[0]?.aborted).toBe(false);
    b.abort(new Error("b"));
    await expect(second).rejects.toThrow("b");
    expect(signals[0]?.aborted).toBe(true);
    expect(signals).toHaveLength(1);
    stall = false;
    expect((await c.manifest(bundle.hash)).hash).toBe(bundle.hash);
  });

  /** A client whose fetches stall until `release`, recording each one's signal. */
  async function stalling(fake: FakeGateway, cacheSize?: number) {
    const signals: AbortSignal[] = [];
    const waiting: (() => void)[] = [];
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      ...(cacheSize === undefined ? {} : { manifestCacheSize: cacheSize }),
      fetch: (input, init) => {
        const signal = init?.signal ?? new AbortController().signal;
        signals.push(signal);
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
          waiting.push(
            () => void fake.fetch(input, init).then(resolve, reject),
          );
        });
      },
    });
    const release = () => waiting.splice(0).forEach((go) => go());
    return { c, signals, release };
  }

  it("starts a fresh manifest read after an abort, and keeps the old one for its waiters", async () => {
    const { fake, bundle } = publicFake();
    const { c, signals, release } = await stalling(fake);
    const a = new AbortController();
    const first = c.manifest(bundle.hash, a.signal);
    const waiter = c.manifest(bundle.hash);
    a.abort(new Error("a"));
    await expect(first).rejects.toThrow("a");
    const fresh = c.manifest(bundle.hash);
    expect(signals).toHaveLength(2);
    expect(signals[0]?.aborted).toBe(false);
    release();
    expect((await waiter).hash).toBe(bundle.hash);
    const m = await fresh;
    expect(await c.manifest(bundle.hash)).toBe(m);
    expect(signals).toHaveLength(2);
  });

  it("keeps a settled manifest cached when a later caller aborts", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const m = await c.manifest(bundle.hash);
    const late = new AbortController();
    const pending = c.manifest(bundle.hash, late.signal);
    late.abort();
    await pending.catch(() => undefined);
    expect(await c.manifest(bundle.hash)).toBe(m);
    expect(fake.seen).toHaveLength(1);
  });

  it("leaves a newer read of a key alone when an evicted one is abandoned", async () => {
    const { fake, bundle } = publicFake();
    const other = fake.addBundle({ "b.txt": "b" });
    const { c, signals, release } = await stalling(fake, 1);
    const a = new AbortController();
    const evicted = c.manifest(bundle.hash, a.signal);
    void c.manifest(other.hash);
    const newer = c.manifest(bundle.hash);
    a.abort(new Error("a"));
    await expect(evicted).rejects.toThrow("a");
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[2]?.aborted).toBe(false);
    release();
    const m = await newer;
    expect(await c.manifest(bundle.hash)).toBe(m);
    expect(signals).toHaveLength(3);
  });

  it("sends nothing for a caller that has already given up", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const signal = AbortSignal.abort(new Error("gone"));
    await expect(c.manifest(bundle.hash, signal)).rejects.toThrow("gone");
    await expect(
      c.get(`decdn:${bundle.hash}/a.txt`, { signal }),
    ).rejects.toThrow("gone");
    expect(fake.seen).toHaveLength(0);
  });

  it("takes a body shorter than its Content-Length when it was decoded on the way", async () => {
    const { fake, blob } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: () =>
        Promise.resolve(
          new Response("abc", {
            headers: { "content-length": "25", "content-encoding": "gzip" },
          }),
        ),
    });
    const r = await c.get(`decdn:${blob}`, { verify: false });
    expect(r.contentLength).toBeUndefined();
    expect(await r.text()).toBe("abc");
  });

  it("still bounds an encoded entry by its manifest size", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: async (input, init) => {
        const r = await fake.fetch(input, init);
        if (!String(input).endsWith("/a.txt")) return r;
        return new Response("ab", {
          headers: { "content-length": "25", "content-encoding": "gzip" },
        });
      },
    });
    const r = await c.get(`decdn:${bundle.hash}/a.txt`);
    expect(r.verified).toBe(true);
    await rejects(r.bytes(), "TRUNCATED");
  });

  it("checks and normalises a URI given as an object", async () => {
    const { fake, blob, bundle } = publicFake();
    const c = await open(fake);
    const r = await c.get({ hash: blob.toUpperCase(), kind: "blob" });
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("other bytes");
    await rejects(c.get({ hash: "ab", kind: "blob" }), "BAD_URI");
    await rejects(c.get({ hash: bundle.hash, kind: "entry" }), "BAD_URI");
    await rejects(
      c.get({ hash: bundle.hash, kind: "entry", path: "../a.txt" }),
      "BAD_URI",
    );
    await rejects(
      c.get({ hash: blob, kind: "blob", namespace: 0n }),
      "BAD_URI",
    );
    // A hash is a hash: its delimiters do not become other parts of the URI.
    await rejects(c.get({ hash: `${blob}?ns=9`, kind: "blob" }), "BAD_URI");
    await rejects(
      c.get({ hash: `${bundle.hash}/a.txt`, kind: "bundle" }),
      "BAD_URI",
    );
    expect(fake.seen).toHaveLength(1);
    const entry = await c.get({
      hash: bundle.hash,
      kind: "entry",
      path: "dir one/b.bin",
    });
    expect(entry.verified).toBe(true);
    expect([...(await entry.bytes())]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("fails a tampered entry with HASH_MISMATCH", async () => {
    const { fake, bundle } = publicFake();
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    fake.tampered.add(entry?.hash ?? "");
    const c = await open(fake);
    await rejects(
      (await c.get(`decdn:${bundle.hash}/a.txt`)).bytes(),
      "HASH_MISMATCH",
    );
  });

  it("skips the manifest when verification is off", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake, { verify: false });
    const r = await c.get(`decdn:${bundle.hash}/a.txt`);
    expect(r.verified).toBe(false);
    expect(await r.text()).toBe("abc");
    expect(paths(fake)).toEqual([
      `GET ${hashToBase32(bundle.hash)}.decdn.test/a.txt`,
    ]);
  });

  it("answers a range with 206 and no verification", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const r = await c.get(`decdn:${bundle.hash}/dir%20one/b.bin`, {
      range: { offset: 2, length: 3 },
    });
    expect(r.status).toBe(206);
    expect(r.verified).toBe("skipped");
    expect(r.contentRange).toEqual({ offset: 2, length: 3, size: 8 });
    expect([...(await r.bytes())]).toEqual([3, 4, 5]);
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]?.headers.get("range")).toBe("bytes=2-4");
    await rejects(
      c.get(`decdn:${bundle.hash}/a.txt`, {
        range: { offset: 1 },
        verify: true,
      }),
      "CONFIG",
    );
  });

  it("refuses a range on a blob before any request", async () => {
    const { fake, blob } = publicFake();
    fake.partial.add(blob);
    const c = await open(fake);
    for (const verify of ["auto", true, false] as const) {
      await rejects(
        c.get(`decdn:${blob}`, { range: { offset: 0, length: 1 }, verify }),
        "CONFIG",
      );
    }
    expect(fake.seen).toHaveLength(0);
  });

  it("keeps one caller's abort out of another's manifest read", async () => {
    const { fake, bundle } = publicFake();
    const slow: typeof fetch = (input, init) =>
      new Promise((resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        );
        setTimeout(() => fake.fetch(input, init).then(resolve, reject), 20);
      });
    const c = await DecdnClient.open({ gatewayUrl: fake.url, fetch: slow });
    const ctrl = new AbortController();
    const a = c.get(`decdn:${bundle.hash}/a.txt`, { signal: ctrl.signal });
    const b = c.get(`decdn:${bundle.hash}/a.txt`);
    ctrl.abort();
    await expect(a).rejects.toThrow();
    expect(await (await b).text()).toBe("abc");
  });

  it("maps a range past the end to RANGE_NOT_SATISFIABLE with the size", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const e = await rejects(
      c.get(`decdn:${bundle.hash}/a.txt`, { range: { offset: 3 } }),
      "RANGE_NOT_SATISFIABLE",
    );
    expect(e.size).toBe(3);
    expect(e.status).toBe(416);
  });

  it("maps a public gateway nothing can pay for to PAYMENT_REQUIRED with the fallback URI", async () => {
    const { fake, blob } = publicFake(false);
    const c = await open(fake);
    const e = await rejects(c.get(`decdn:${blob}?ns=7`), "PAYMENT_REQUIRED");
    expect(e.status).toBe(503);
    expect(e.fallbackUri).toBe(`decdn:${blob}?ns=7`);
    expect(e.retryAfterSecs).toBe(60);
  });

  it("maps a 503 that names no fallback URI, and a 401, to HTTP", async () => {
    const { fake, blob } = publicFake();
    for (const [status, body, headers] of [
      [503, "<h1>maintenance</h1>", { "retry-after": "5" }],
      [401, "token required\n", {}],
    ] as const) {
      const c = await open(fake, {
        fetch: () => Promise.resolve(new Response(body, { status, headers })),
      });
      const e = await rejects(c.get(`decdn:${blob}`), "HTTP");
      expect(e.status).toBe(status);
    }
  });

  it("pays with a host-scoped capability only on its pointer's host, for the pointer's bundle", async () => {
    const { fake, bundle, blob } = publicFake(false);
    fake.capabilities.push({
      signer: "0x00000000000000000000000000000000000000a1",
      pool: `0x${"11".repeat(32)}`,
      cap: 10_000_000n,
      expiry: 1_900_000_000n,
      hosts: ["7.decdn.test"],
    });
    fake.pointers.set(7n, bundle.hash);
    fake.pointers.set(8n, bundle.hash);
    const label = hashToBase32(bundle.hash);
    const cors = { headers: { "sec-fetch-mode": "cors" } };
    for (const url of [
      "http://7.decdn.test/a.txt",
      `http://7.decdn.test/_decdn/${bundle.hash}/a.txt`,
    ]) {
      expect((await fake.fetch(url, cors)).status, url).toBe(200);
    }
    for (const url of [
      "http://8.decdn.test/a.txt",
      `http://7-${label}.decdn.test/a.txt`,
      `http://decdn.test/${blob}?ns=7`,
      `http://7.decdn.test/_decdn/${blob}`,
    ]) {
      expect((await fake.fetch(url, cors)).status, url).toBe(503);
    }
    expect(fake.paid).toHaveLength(2);
  });

  it("names a pointer's host with no port, and keeps an order of payment for each host", async () => {
    const fake = new FakeGateway({ mode: "public", host: "decdn.test:8484" });
    const bundle = fake.addBundle({ "a.txt": "abc" });
    const scoped = `0x${"22".repeat(32)}`;
    const held = { cap: 10_000_000n, expiry: 1_900_000_000n };
    fake.capabilities.push({
      ...held,
      signer: "0x00000000000000000000000000000000000000a2",
      pool: scoped,
      hosts: ["7.decdn.test", "8.decdn.test"],
    });
    fake.fund();
    fake.pointers.set(7n, bundle.hash);
    fake.pointers.set(8n, bundle.hash);
    const get = async (ns: number) => {
      const r = await fake.fetch(`http://${ns}.decdn.test:8484/a.txt`, {
        headers: { "sec-fetch-mode": "cors" },
      });
      expect(r.status).toBe(200);
      return fake.paid.at(-1)?.pool;
    };
    expect(await get(7)).toBe(scoped);
    fake.drained.add(scoped);
    const other = await get(7);
    expect(other).not.toBe(scoped);
    fake.drained.clear();
    expect(await get(7)).toBe(other);
    expect(await get(8)).toBe(scoped);
  });

  it("serves a blob its cache holds whole when nothing can pay", async () => {
    const { fake, blob } = publicFake();
    const c = await open(fake);
    expect(await (await c.get(`decdn:${blob}`)).text()).toBe("other bytes");
    fake.drained.add(`0x${"11".repeat(32)}`);
    expect(await (await c.get(`decdn:${blob}`)).text()).toBe("other bytes");
    expect(fake.paid).toHaveLength(1);
  });

  it("maps a pool that cannot pay to PAYMENT_REQUIRED", async () => {
    const { fake, blob } = publicFake();
    fake.unfunded.add(blob);
    const c = await open(fake);
    const e = await rejects(c.get(`decdn:${blob}`), "PAYMENT_REQUIRED");
    expect(e.retryAfterSecs).toBe(60);
    expect(e.fallbackUri).toBe(`decdn:${blob}`);
  });

  it("retries once after Retry-After when asked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { fake, blob } = publicFake();
    fake.unfunded.add(blob);
    const c = await open(fake);
    const pending = c.get(`decdn:${blob}`, { retry: true });
    await vi.advanceTimersByTimeAsync(1000);
    fake.unfunded.delete(blob);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await (await pending).text()).toBe("other bytes");
    expect(fake.seen).toHaveLength(2);
  });

  it(
    "does not wait out Retry-After once the caller has aborted",
    { timeout: 1000 },
    async () => {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const { fake, blob } = publicFake();
      fake.unfunded.add(blob);
      const ac = new AbortController();
      const reason = new Error("stop");
      const c = await DecdnClient.open({
        gatewayUrl: fake.url,
        fetch: async (input, init) => {
          const r = await fake.fetch(input, init);
          ac.abort(reason);
          return r;
        },
      });
      await expect(
        c.get(`decdn:${blob}`, { retry: true, signal: ac.signal }),
      ).rejects.toBe(reason);
      expect(fake.seen).toHaveLength(1);
    },
  );

  it("fails a body aborted mid-stream with the signal's reason", async () => {
    const { fake, blob } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: (_input, init) => {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            signal?.addEventListener("abort", () =>
              controller.error(signal.reason),
            );
          },
        });
        return Promise.resolve(new Response(body));
      },
    });
    const ac = new AbortController();
    const r = await c.get(`decdn:${blob}`, { signal: ac.signal });
    const reading = r.bytes();
    const reason = new Error("stop");
    ac.abort(reason);
    await expect(reading).rejects.toBe(reason);
  });

  it("fails a window that runs past its declared length with TRUNCATED", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: async (input, init) => {
        if (new Headers(init?.headers).get("range") === null)
          return fake.fetch(input, init);
        return new Response(new Uint8Array(8), {
          status: 206,
          headers: { "content-length": "2", "content-range": "bytes 0-1/8" },
        });
      },
    });
    const r = await c.get(`decdn:${bundle.hash}/dir%20one/b.bin`, {
      range: { offset: 0, length: 2 },
    });
    expect(r.contentLength).toBe(2);
    await rejects(r.bytes(), "TRUNCATED");
  });

  it("fails a whole entry that runs past its manifest size with TRUNCATED", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: async (input, init) => {
        const r = await fake.fetch(input, init);
        if (!String(input).endsWith("/a.txt")) return r;
        return new Response("abcdef", { headers: r.headers });
      },
    });
    const r = await c.get(`decdn:${bundle.hash}/a.txt`);
    expect(r.verified).toBe(true);
    const e = await rejects(r.bytes(), "TRUNCATED");
    expect(e.message).toContain("3 bytes");
  });

  it("takes a body longer than its Content-Length, as one decoded on the way", async () => {
    const { fake, blob } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: () =>
        Promise.resolve(
          new Response("decoded, longer than sent", {
            headers: { "content-length": "4", "content-encoding": "gzip" },
          }),
        ),
    });
    const r = await c.get(`decdn:${blob}`, { verify: false });
    expect(await r.text()).toBe("decoded, longer than sent");
  });

  it.each(["text/html; charset=utf-8", "TEXT/CSS"])(
    "fetches an entry by its hash when its site serves it as %s",
    async (type) => {
      const { fake, bundle } = publicFake();
      const c = await DecdnClient.open({
        gatewayUrl: fake.url,
        fetch: servedAs(fake, type),
      });
      const r = await c.get(`decdn:${bundle.hash}/a.txt?ns=9`);
      expect(r.verified).toBe(true);
      expect(r.contentType).toBe(type);
      expect(await r.text()).toBe("abc");
      const entry = bundle.entries.find((e) => e.path === "a.txt");
      expect(paths(fake)).toEqual([
        `GET decdn.test/${bundle.hash}?ns=9`,
        `GET 9-${hashToBase32(bundle.hash)}.decdn.test/a.txt`,
        `GET decdn.test/${entry?.hash}?ns=9`,
      ]);
    },
  );

  it(
    "fetches by hash without waiting on a page whose clone is kept unread",
    { timeout: 1000 },
    async () => {
      const { fake, bundle } = publicFake();
      const site = servedAs(fake, "text/html");
      const kept: Response[] = [];
      const c = await DecdnClient.open({
        gatewayUrl: fake.url,
        fetch: async (input, init) => {
          const r = await site(input, init);
          kept.push(r.clone());
          return r;
        },
      });
      const r = await c.get(`decdn:${bundle.hash}/a.txt`);
      expect(await r.text()).toBe("abc");
    },
  );

  it("takes a rewritten type as served when verification is off", async () => {
    const { fake, bundle } = publicFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: servedAs(fake, "text/html"),
      verify: false,
    });
    expect(await (await c.get(`decdn:${bundle.hash}/a.txt`)).text()).toBe(
      "rewritten",
    );
    expect(fake.seen).toHaveLength(1);
  });

  it("retries the fetch by hash after Retry-After when asked", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { fake, bundle } = publicFake();
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    fake.unfunded.add(entry?.hash ?? "");
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: servedAs(fake, "text/html"),
    });
    const pending = c.get(`decdn:${bundle.hash}/a.txt`, { retry: true });
    await vi.advanceTimersByTimeAsync(1000);
    fake.unfunded.clear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await (await pending).text()).toBe("abc");
    expect(fake.seen).toHaveLength(4);
  });

  it("knows an entry the manifest lacks is not found without asking for it", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    await rejects(c.get(`decdn:${bundle.hash}/missing.txt`), "NOT_FOUND");
    expect(fake.seen).toHaveLength(1);
  });

  it("caches a manifest by hash", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const m = await c.manifest(bundle.hash);
    expect(m.entries.map((e) => e.path)).toContain("a.txt");
    expect(await c.manifest(`decdn:${bundle.hash}/`)).toBe(m);
    expect(fake.seen).toHaveLength(1);
  });

  it("keeps a manifest read again after an evicted read of it fails", async () => {
    const { fake, bundle } = publicFake();
    const other = fake.addBundle({ "b.txt": "b" });
    let fail = () => {};
    const failed = new Promise<void>((resolve) => (fail = resolve));
    let first = true;
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      manifestCacheSize: 1,
      fetch: async (input, init) => {
        if (first && String(input).endsWith(`/${bundle.hash}`)) {
          first = false;
          await failed;
          return new Response("gone\n", { status: 404 });
        }
        return fake.fetch(input, init);
      },
    });
    const a1 = c.manifest(bundle.hash).catch((e: unknown) => e);
    await c.manifest(other.hash);
    const a2 = c.manifest(bundle.hash);
    fail();
    expect(await a1).toBeInstanceOf(DecdnError);
    const m = await a2;
    expect(await c.manifest(bundle.hash)).toBe(m);
    expect(
      fake.seen.filter((s) => s.url.endsWith(`/${bundle.hash}`)),
    ).toHaveLength(1);
  });

  it("refuses a blob that is not a manifest", async () => {
    const { fake, blob } = publicFake();
    const c = await open(fake);
    await rejects(c.manifest(blob), "MALFORMED_MANIFEST");
  });

  it("resolves an entry to its hash and URLs", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    const r = await c.resolve(`decdn:${bundle.hash}/a.txt?ns=9`);
    expect(r).toEqual({
      kind: "entry",
      hash: bundle.hash,
      entry: { path: "a.txt", hash: entry?.hash, size: 3 },
      siteUrl: `http://9-${hashToBase32(bundle.hash)}.decdn.test/a.txt`,
      bareUrl: `http://decdn.test/${bundle.hash}/a.txt?ns=9`,
    });
    await rejects(c.resolve(`decdn:${bundle.hash}/nope`), "NOT_FOUND");
  });

  it("builds site and namespace URLs", async () => {
    const c = await DecdnClient.open({ gatewayUrl: "https://decdn.link" });
    const h = "ab".repeat(32);
    expect(c.siteUrl(`decdn:${h}/`)).toBe(
      `https://${hashToBase32(h)}.decdn.link/`,
    );
    expect(c.siteUrl(`decdn:${h}/my%20dir/x.txt?ns=4`)).toBe(
      `https://4-${hashToBase32(h)}.decdn.link/my%20dir/x.txt`,
    );
    expect(c.siteUrl(`decdn:${h}/?ns=9999999999`)).toBe(
      `https://9999999999-${hashToBase32(h)}.decdn.link/`,
    );
    // No DNS label holds a longer hint next to the hash.
    expect(() => c.siteUrl(`decdn:${h}/?ns=10000000000`)).toThrow(
      "a site host carries a namespace hint of at most 10 digits",
    );
    expect(c.namespaceUrl(42n)).toBe("https://42.decdn.link/");
    expect(c.namespaceUrl(42)).toBe("https://42.decdn.link/");
  });

  it("reads an entry's size and hash from HEAD", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    expect(await c.head(`decdn:${bundle.hash}/a.txt`)).toEqual({
      size: 3,
      hash: entry?.hash,
      contentType: "text/plain; charset=utf-8",
    });
    expect(fake.seen.map((s) => s.method)).toEqual(["HEAD"]);
  });

  it("reads a raw blob's size and hash from HEAD", async () => {
    const { fake, blob } = publicFake();
    const c = await open(fake);
    expect(await c.head(`decdn:${blob}`)).toEqual({
      size: 11,
      hash: blob,
      contentType: "application/octet-stream",
    });
    expect(fake.seen.map((s) => s.method)).toEqual(["HEAD"]);
  });

  it("maps a raw blob's HEAD refusals as its GET's", async () => {
    const { fake, blob } = publicFake(false);
    const c = await open(fake);
    await rejects(c.head(`decdn:${blob}`), "PAYMENT_REQUIRED");
    const funded = publicFake();
    funded.fake.unfunded.add(funded.blob);
    const d = await open(funded.fake);
    await rejects(d.head(`decdn:${funded.blob}`), "PAYMENT_REQUIRED");
  });

  it("pays a raw blob's proof once, under a site's /_decdn/ too", async () => {
    const { fake, bundle, blob } = publicFake();
    const site = `http://${hashToBase32(bundle.hash)}.decdn.test`;
    for (let i = 0; i < 2; i++) {
      const r = await fake.fetch(`${site}/_decdn/${blob}`, { method: "HEAD" });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-length")).toBe("11");
    }
    expect(fake.paid).toHaveLength(1);
  });

  it("redirects HEAD of bundle content under a site's /_decdn/ to its site, a directory to the directory, with no pull", async () => {
    const { fake } = publicFake();
    const docs = fake.addBundle({
      "docs/index.html": "<p>docs</p>",
      "a.txt": "abc",
    });
    const label = hashToBase32(docs.hash);
    const site = `http://${label}.decdn.test`;
    const head = (url: string) =>
      fake.fetch(url, { method: "HEAD", redirect: "manual" });
    for (const [path, location] of [
      ["docs/", `${site}/docs/`],
      ["docs/?ns=7", `http://7-${label}.decdn.test/docs/`],
      ["a.txt", `${site}/a.txt`],
      ["", `${site}/`],
    ]) {
      const r = await head(`${site}/_decdn/${docs.hash}/${path}`);
      expect(r.status, path).toBe(302);
      expect(r.headers.get("location"), path).toBe(location);
    }
    const long = await head(`${site}/_decdn/${docs.hash}/docs/?ns=10000000000`);
    expect(long.status).toBe(400);
    expect(await long.text()).toBe(
      "a site host carries a namespace hint of at most 10 digits\n",
    );
    expect(fake.paid).toHaveLength(0);
  });

  it("keeps the query on a site directory's redirect, and answers 404 for a directory with no index.html under /_decdn/", async () => {
    const { fake } = publicFake();
    const docs = fake.addBundle({
      "docs/index.html": "<p>docs</p>",
      "css/site.css": "a { color: red }",
    });
    const site = `http://${hashToBase32(docs.hash)}.decdn.test`;
    const own = await fake.fetch(`${site}/docs?tab=2`, {
      method: "HEAD",
      redirect: "manual",
    });
    expect(own.status).toBe(302);
    expect(own.headers.get("location")).toBe("docs/?tab=2");
    const css = await fake.fetch(`${site}/_decdn/${docs.hash}/css/`, {
      redirect: "manual",
      headers: { "sec-fetch-mode": "cors" },
    });
    expect(css.status).toBe(404);
  });

  it("redirects a navigation of bundle content under a site's /_decdn/ to its site, with no pull", async () => {
    const { fake } = publicFake();
    const docs = fake.addBundle({ "docs/index.html": "<p>docs</p>" });
    const label = hashToBase32(docs.hash);
    const site = `http://${label}.decdn.test`;
    const navigate = {
      redirect: "manual",
      headers: { "sec-fetch-mode": "navigate" },
    } as const;
    const dir = await fake.fetch(
      `${site}/_decdn/${docs.hash}/docs/?ns=7`,
      navigate,
    );
    expect(dir.status).toBe(302);
    expect(dir.headers.get("location")).toBe(
      `http://7-${label}.decdn.test/docs/`,
    );
    const entry = await fake.fetch(
      `${site}/_decdn/${docs.hash}/docs`,
      navigate,
    );
    expect(entry.status).toBe(302);
    expect(entry.headers.get("location")).toBe(`${site}/docs`);
    // A request without Sec-Fetch-Mode is a navigation too.
    const bare = await fake.fetch(`${site}/_decdn/${docs.hash}/docs/`, {
      redirect: "manual",
    });
    expect(bare.status).toBe(302);
    expect(bare.headers.get("location")).toBe(`${site}/docs/`);
    expect(fake.paid).toHaveLength(0);
  });

  it("answers the empty blob with no proof and nothing that pays", async () => {
    const { fake } = publicFake(false);
    const empty = fake.addBlob("");
    const c = await open(fake);
    expect((await c.head(`decdn:${empty}`)).size).toBe(0);
    const r = await c.get(`decdn:${empty}`);
    expect(r.contentLength).toBe(0);
    expect(await r.bytes()).toEqual(new Uint8Array());
  });

  it("serves a bundle as its site index, unverified", async () => {
    const { fake, bundle } = publicFake();
    const c = await open(fake);
    const r = await c.get(`decdn:${bundle.hash}/`);
    expect(r.verified).toBe("skipped");
    expect(await r.text()).toContain("/_decdn/");
  });

  it("maps a failed fetch to NETWORK", async () => {
    const c = await DecdnClient.open({
      gatewayUrl: "https://decdn.test",
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });
    await rejects(c.get(`decdn:${"ab".repeat(32)}`), "NETWORK");
  });

  it("rejects a bad URI before any request", async () => {
    const { fake } = publicFake();
    const c = await open(fake);
    await rejects(c.get("decdn:nope"), "BAD_URI");
    expect(fake.seen).toHaveLength(0);
  });
});

describe("loopback context", () => {
  function loopbackFake() {
    const fake = new FakeGateway({ mode: "loopback" });
    const bundle = fake.addBundle({ "a.txt": "abc", "index.html": "<p>x</p>" });
    const blob = fake.addBlob("loop bytes");
    fake.capabilities.push({
      signer: "0x00000000000000000000000000000000000000a1",
      pool: `0x${"11".repeat(32)}`,
      cap: 10_000_000n,
      expiry: 1_900_000_000n,
    });
    return { fake, bundle, blob };
  }

  async function openLoop(fake: FakeGateway) {
    return DecdnClient.open({ gatewayUrl: fake.url, fetch: fake.fetch });
  }

  it("sends no credential and verifies a blob", async () => {
    const { fake, blob } = loopbackFake();
    const c = await openLoop(fake);
    const r = await c.get(`decdn:${blob}`);
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("loop bytes");
    expect(fake.seen[0]?.headers.get("x-decdn-host")).toBeNull();
  });

  it("refuses a page on another site or origin, and a browser that sends no Sec-Fetch-Site", async () => {
    const { fake, blob, bundle } = loopbackFake();
    const get = (path: string, headers: Record<string, string>) =>
      fake.fetch(`${fake.url}/${path}`, { headers, redirect: "manual" });
    const refusals: [Record<string, string>, string][] = [
      [
        { "sec-fetch-site": "cross-site", origin: fake.url },
        "a page on another site may not use the gateway\n",
      ],
      [
        { origin: "https://app.example" },
        "a page on another origin may not use the gateway\n",
      ],
      [
        { "user-agent": "Mozilla/5.0" },
        "a browser that sends no Sec-Fetch-Site may not use the gateway\n",
      ],
    ];
    for (const [headers, body] of refusals) {
      const r = await get(blob, headers);
      expect(r.status, body).toBe(403);
      expect(await r.text()).toBe(body);
    }
    const own = await get(blob, {
      origin: fake.url,
      "sec-fetch-site": "same-origin",
    });
    expect(own.status).toBe(200);
    const fromSite = await get(blob, {
      origin: `http://7-${hashToBase32(bundle.hash)}.localhost:8484`,
      "sec-fetch-site": "same-site",
    });
    expect(fromSite.status).toBe(200);
    const noFetchSite = await get(blob, { origin: fake.url });
    expect(await noFetchSite.text()).toBe(
      "a browser that sends no Sec-Fetch-Site may not use the gateway\n",
    );
    const api = await get("_delegate", { origin: "https://app.example" });
    expect(await api.text()).toBe(
      "a page on another origin may not use the gateway\n",
    );
    const navigate = await get(`${bundle.hash}/a.txt`, {
      "sec-fetch-site": "none",
      "sec-fetch-mode": "navigate",
    });
    expect(navigate.status).toBe(302);
    expect(navigate.headers.get("location")).toBe(
      `http://${hashToBase32(bundle.hash)}.localhost:8484/a.txt`,
    );
    const sdk = await get(`${bundle.hash}/a.txt`, {});
    expect(sdk.status).toBe(200);
    // A top-level navigation passes from any page; a frame's does not.
    const link = {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "user-agent": "Mozilla/5.0",
    };
    const opened = await get(blob, { ...link, "sec-fetch-dest": "document" });
    expect(opened.status).toBe(200);
    const framed = await get(blob, { ...link, "sec-fetch-dest": "iframe" });
    expect(await framed.text()).toBe(
      "a page on another site may not use the gateway\n",
    );
  });

  it("spends on a site origin only for its own pages, the user, and a top-level navigation", async () => {
    const { fake, bundle } = loopbackFake();
    const site = `http://${hashToBase32(bundle.hash)}.localhost:8484/a.txt`;
    const from = (headers: Record<string, string>) =>
      fake.fetch(site, { headers });
    const sameSite = { "sec-fetch-site": "same-site" };
    for (const headers of [
      { "sec-fetch-site": "same-origin" },
      { "sec-fetch-site": "none" },
      {
        ...sameSite,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
      { ...sameSite, "sec-fetch-dest": "document" },
    ]) {
      expect((await from(headers)).status, JSON.stringify(headers)).toBe(200);
    }
    for (const headers of [
      { ...sameSite, "sec-fetch-mode": "cors" },
      { ...sameSite, "sec-fetch-mode": "navigate", "sec-fetch-dest": "iframe" },
    ]) {
      const r = await from(headers);
      expect(await r.text(), JSON.stringify(headers)).toBe(
        "a site answers only its own pages and top-level navigation\n",
      );
    }
  });

  it("does not read a directory's index.html by the directory's path, as the bare host does not", async () => {
    const { fake } = loopbackFake();
    const docs = fake.addBundle({ "docs/index.html": "<p>docs</p>" });
    const c = await openLoop(fake);
    await rejects(c.get(`decdn:${docs.hash}/docs`), "NOT_FOUND");
  });

  it("fetches an entry on the bare host, byte-exact, and verifies it", async () => {
    const { fake, bundle } = loopbackFake();
    const c = await openLoop(fake);
    const r = await c.get(`decdn:${bundle.hash}/index.html`);
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("<p>x</p>");
    expect(paths(fake)).toEqual([
      `GET 127.0.0.1:8484/${bundle.hash}`,
      `GET 127.0.0.1:8484/${bundle.hash}/index.html`,
    ]);
  });

  it("maps no usable capability to PAYMENT_REQUIRED", async () => {
    const { fake, blob } = loopbackFake();
    fake.capabilities.splice(0);
    const e = await rejects(
      (await openLoop(fake)).get(`decdn:${blob}`),
      "PAYMENT_REQUIRED",
    );
    expect(e.body).toBe(
      "the gateway holds no capability that can pay: register one with PUT /_capability",
    );
    expect(e.fallbackUri).toBeUndefined();
  });

  it("answers HEAD from the manifest, since a loopback gateway refuses HEAD", async () => {
    const { fake, bundle } = loopbackFake();
    const c = await openLoop(fake);
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    expect(await c.head(`decdn:${bundle.hash}/a.txt`)).toEqual({
      size: 3,
      hash: entry?.hash,
      contentType: "text/plain; charset=utf-8",
    });
    expect(fake.seen.map((s) => s.method)).toEqual(["GET"]);
  });

  it("does not refetch by hash, where the bare host serves entries unrewritten", async () => {
    const { fake, bundle } = loopbackFake();
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: async (input, init) => {
        const r = await fake.fetch(input, init);
        if (!String(input).endsWith("/a.txt")) return r;
        return new Response("abc!", {
          headers: { "content-type": "text/html" },
        });
      },
    });
    await rejects(
      (await c.get(`decdn:${bundle.hash}/a.txt`)).bytes(),
      "TRUNCATED",
    );
    expect(fake.seen).toHaveLength(2);
  });

  it("builds site URLs under localhost on the gateway's port", async () => {
    const { fake, bundle } = loopbackFake();
    const c = await openLoop(fake);
    expect(c.siteUrl(`decdn:${bundle.hash}/a.txt`)).toBe(
      `http://${hashToBase32(bundle.hash)}.localhost:8484/a.txt`,
    );
  });
});

describe("site context", () => {
  function onSite(fake: FakeGateway, host: string) {
    vi.stubGlobal("location", new URL(`http://${host}/`));
    vi.stubGlobal("fetch", fake.fetch);
  }

  it("is detected on a site origin and reads its own entries same-origin", async () => {
    const { fake, bundle } = publicFake();
    onSite(fake, `${hashToBase32(bundle.hash)}.decdn.test`);
    const c = await DecdnClient.open();
    expect(c.context).toBe("site");
    const r = await c.get("/a.txt");
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("abc");
    const label = hashToBase32(bundle.hash);
    expect(paths(fake)).toEqual([
      `GET ${label}.decdn.test/_decdn/${bundle.hash}`,
      `GET ${label}.decdn.test/a.txt`,
    ]);
  });

  it("reads a directory of its own bundle by the directory's path", async () => {
    const { fake } = publicFake();
    const docs = fake.addBundle({ "docs/index.html": "<p>docs</p>" });
    onSite(fake, `${hashToBase32(docs.hash)}.decdn.test`);
    const c = await DecdnClient.open();
    const r = await c.get("/docs");
    expect(r.verified).toBe(true);
    expect(r.contentType).toBe("text/html; charset=utf-8");
    expect(await r.text()).toBe("<p>docs</p>");
    expect(await (await c.get("/docs", { verify: false })).text()).toBe(
      "<p>docs</p>",
    );
    const index = docs.entries.find((e) => e.path === "docs/index.html");
    expect((await c.head(`decdn:${docs.hash}/docs`)).hash).toBe(index?.hash);
  });

  it("reads its own bundle under its host's namespace, whatever the call", async () => {
    const { fake, bundle } = publicFake();
    fake.namespaced.set(bundle.hash, 7n);
    onSite(fake, `7-${hashToBase32(bundle.hash)}.decdn.test`);
    const c = await DecdnClient.open();
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    expect((await c.head(`decdn:${bundle.hash}/a.txt`)).hash).toBe(entry?.hash);
    expect((await c.resolve(`decdn:${bundle.hash}/a.txt`)).entry).toEqual(
      entry,
    );
    expect((await c.manifest(bundle.hash)).hash).toBe(bundle.hash);
    expect(await (await c.get(`decdn:${bundle.hash}/a.txt`)).text()).toBe(
      "abc",
    );
    expect(
      fake.seen.filter((s) => s.url.includes(`/_decdn/${bundle.hash}`)),
    ).toHaveLength(1);
  });

  it("leaves a URI object it is given unchanged", async () => {
    const { fake, bundle } = publicFake();
    onSite(fake, `7-${hashToBase32(bundle.hash)}.decdn.test`);
    const c = await DecdnClient.open();
    const uri = { hash: bundle.hash, kind: "entry" as const, path: "a.txt" };
    expect(await (await c.get(uri)).text()).toBe("abc");
    expect(uri).toEqual({ hash: bundle.hash, kind: "entry", path: "a.txt" });
    expect(paths(fake)[0]).toContain(`/_decdn/${bundle.hash}?ns=7`);
  });

  it("reads other content through /_decdn/", async () => {
    const { fake, bundle, blob } = publicFake();
    onSite(fake, `${hashToBase32(bundle.hash)}.decdn.test`);
    const c = await DecdnClient.open();
    expect(await (await c.get(`decdn:${blob}`)).text()).toBe("other bytes");
    expect(paths(fake)).toEqual([
      `GET ${hashToBase32(bundle.hash)}.decdn.test/_decdn/${blob}`,
    ]);
  });

  it("is detected on a namespace host under the configured gateway, where the manifest is unknown", async () => {
    const { fake, bundle } = publicFake();
    fake.pointers.set(7n, bundle.hash);
    onSite(fake, "7.decdn.test");
    const c = await DecdnClient.open({ gatewayUrl: "http://decdn.test" });
    expect(c.context).toBe("site");
    const r = await c.get("/a.txt");
    expect(r.verified).toBe("skipped");
    expect(await r.text()).toBe("abc");
    await rejects(c.manifest(), "CONFIG");
  });

  it("keeps the page's query on its own entries and leaves the namespace to the host", async () => {
    const { fake, bundle } = publicFake();
    const label = hashToBase32(bundle.hash);
    onSite(fake, `7-${label}.decdn.test`);
    const c = await DecdnClient.open();
    expect(await (await c.get("/a.txt?v=2#top")).text()).toBe("abc");
    expect(await (await c.get(`decdn:${bundle.hash}/a.txt`)).text()).toBe(
      "abc",
    );
    expect(paths(fake)).toEqual([
      `GET 7-${label}.decdn.test/_decdn/${bundle.hash}?ns=7`,
      `GET 7-${label}.decdn.test/a.txt?v=2`,
      `GET 7-${label}.decdn.test/a.txt`,
    ]);
  });

  it("fetches its own entry by hash through /_decdn/ when the site serves it as a rewritten type", async () => {
    const { fake, bundle } = publicFake();
    const label = hashToBase32(bundle.hash);
    onSite(fake, `${label}.decdn.test`);
    vi.stubGlobal("fetch", servedAs(fake, "text/html"));
    const c = await DecdnClient.open();
    const r = await c.get("/a.txt");
    expect(r.verified).toBe(true);
    expect(await r.text()).toBe("abc");
    const entry = bundle.entries.find((e) => e.path === "a.txt");
    expect(paths(fake)).toEqual([
      `GET ${label}.decdn.test/_decdn/${bundle.hash}`,
      `GET ${label}.decdn.test/a.txt`,
      `GET ${label}.decdn.test/_decdn/${entry?.hash}`,
    ]);
  });

  it("opens the site on a loopback site page, whatever gateway URL it names", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    const page = `http://${hashToBase32("ab".repeat(32))}.localhost:8484`;
    vi.stubGlobal("location", new URL(`${page}/`));
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: fake.fetch,
    });
    expect(c.context).toBe("site");
    expect(c.origin).toBe(page);
    await rejects(c.loopback.delegate(), "CONFIG");
  });

  it("opens a loopback gateway named by URL on a page that is not a site", async () => {
    const fake = new FakeGateway({ mode: "loopback" });
    vi.stubGlobal("location", new URL(`${fake.url}/`));
    const c = await DecdnClient.open({
      gatewayUrl: fake.url,
      fetch: fake.fetch,
    });
    expect(c.context).toBe("loopback");
  });

  it("opens the site without a gateway URL", async () => {
    const { fake, bundle } = publicFake();
    onSite(fake, `${hashToBase32(bundle.hash)}.decdn.test`);
    expect((await DecdnClient.open()).context).toBe("site");
  });

  it("does not take an arbitrary numeric subdomain for a namespace host", async () => {
    const { fake } = publicFake();
    onSite(fake, "7.example.com");
    await rejects(DecdnClient.open(), "CONFIG");
  });
});
