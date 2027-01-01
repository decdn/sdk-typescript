// What the contract suite runs against. With `DECDN_CONTRACT` set to a JSON
// file, written by decdn's
// https://github.com/decdn/decdn/blob/main/crates/e2e/src/sdk_contract.rs,
// a real `decdn gateway` serving the content the file describes; without it,
// the fake gateway over
// HTTP, serving the same shapes. Every request goes through `hostFetch` to
// the listener, with the URL's host as `Host`.
import { readFileSync } from "node:fs";
import {
  DecdnClient,
  type CapabilityRegistration,
  type PointerDomain,
} from "../../src/index.js";
import { FakeGateway } from "../fake-gateway.js";
import pointerFixture from "../fixtures/pointer.json" with { type: "json" };
import { dcap } from "../support/dcap.js";
import { hostFetch } from "../support/host-fetch.js";

/** The fixture file's shape: every byte string hex, every u64 decimal. */
interface FixtureFile {
  mode: "public" | "loopback";
  /** The URL the SDK opens: `http://decdn.test` (public) or `http://127.0.0.1:<port>`. */
  gatewayUrl: string;
  /** `host:port` every request connects to. */
  connect: string;
  /**
   * One `PUT /_capability` body per client flavour, each from its own pool,
   * all issued to the gateway's one pending delegate key and not yet
   * registered (loopback). This suite has one flavour and uses the first.
   */
  capabilities?: CapabilityRegistration[];
  /** The bundle's manifest hash, and its files. */
  bundle: string;
  files: Record<string, string>;
  /** A raw blob, and its bytes. */
  blob: string;
  blobBytes: string;
  /** A namespace the key owns on the registry (public). */
  pointer?: {
    chainId: string;
    publisherRegistry: string;
    namespace: string;
    privateKey: string;
  };
}

export interface Contract {
  real: boolean;
  mode: "public" | "loopback";
  gatewayUrl: string;
  fetch: typeof fetch;
  /** A `PUT /_capability` body for the gateway's pending delegate key, not yet registered (loopback). */
  registration?: CapabilityRegistration;
  bundle: string;
  files: Record<string, Uint8Array>;
  blob: string;
  blobBytes: Uint8Array;
  pointer?: PointerDomain & { namespace: bigint; privateKey: string };
  /** A client on the gateway with the fixture's credentials. */
  open(extra?: Parameters<typeof DecdnClient.open>[0]): Promise<DecdnClient>;
  close(): Promise<void>;
}

/** Terms for any request, as the fake takes them: it checks a signature's length alone. */
const ANY_HOST = { hosts: "any", signature: `0x${"ab".repeat(65)}` } as const;

/** Terms with every field set. */
const RESTRICTED = {
  hosts: ["www.example.com"],
  max_blob_mb: 64,
  challenge_above_mb: 0,
  signature: ANY_HOST.signature,
};

const fromHex = (s: string) => new Uint8Array(Buffer.from(s, "hex"));

/** Deterministic bytes, distinct per seed (xorshift32). */
function bytes(len: number, seed: number): Uint8Array {
  const out = new Uint8Array(len);
  let x = seed >>> 0;
  for (let i = 0; i < len; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

async function fake(
  mode: "public" | "loopback",
): Promise<FixtureFile & { close(): Promise<void> }> {
  const gw = new FakeGateway({
    mode,
    host: mode === "public" ? "decdn.test" : "127.0.0.1:8484",
  });
  const blobBytes = bytes(64 * 1024, 0x0b10b);
  const blob = gw.addBlob(blobBytes);
  const files: Record<string, Uint8Array> = {
    "a.txt": new TextEncoder().encode("hello from the sdk contract\n"),
    "index.html": new TextEncoder().encode(
      `<a href="decdn:${blob}">blob</a>\n`,
    ),
    "data.bin": bytes(256 * 1024, 0xda7a),
    "docs/index.html": new TextEncoder().encode("<p>docs</p>\n"),
  };
  const manifest = gw.addBundle(files);
  const listener = await gw.listen();
  const file: FixtureFile = {
    mode,
    gatewayUrl: gw.url,
    connect: listener.address,
    bundle: manifest.hash,
    files: Object.fromEntries(
      Object.entries(files).map(([k, v]) => [
        k,
        Buffer.from(v).toString("hex"),
      ]),
    ),
    blob,
    blobBytes: Buffer.from(blobBytes).toString("hex"),
  };
  if (mode === "public") {
    // As decdn's harness does: a capability on the pending key, registered
    // through the bare host's API before the suite runs.
    const res = await gw.fetch(`${gw.url}/_delegate`);
    const { address } = (await res.json()) as { address: string };
    const put = await gw.fetch(`${gw.url}/_capability`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        capability: dcap({ pool: `0x${"c0".repeat(32)}`, signer: address }),
        terms: ANY_HOST,
      }),
    });
    if (put.status !== 201) throw new Error(await put.text());
    gw.pointerDomain = {
      chainId: pointerFixture.chainId,
      publisherRegistry: pointerFixture.publisherRegistry,
    };
    gw.owners.set(7n, pointerFixture.address.toLowerCase());
    file.pointer = {
      chainId: String(pointerFixture.chainId),
      publisherRegistry: pointerFixture.publisherRegistry,
      namespace: "7",
      privateKey: pointerFixture.privateKey,
    };
  } else {
    // As decdn's harness does: the pending key, and a capability per
    // flavour issued to it from its own pool.
    const res = await gw.fetch(`${gw.url}/_delegate`);
    const { address } = (await res.json()) as { address: string };
    file.capabilities = [
      { pool: "c1", terms: RESTRICTED },
      { pool: "c2", terms: ANY_HOST },
    ].map(({ pool, terms }) => ({
      capability: dcap({ pool: `0x${pool.repeat(32)}`, signer: address }),
      terms,
    }));
  }
  return { ...file, close: listener.close };
}

/**
 * Whether the gateway under test carries behaviour that decdn shipped after
 * release `version` (`X.Y.Z`). `scripts/decdn-contract.sh --tag` names the
 * release it runs in `DECDN_CONTRACT_RELEASE`; the fake and a gateway built
 * from a ref (decdn's own contract run, `--ref`) carry everything.
 */
export function shippedAfter(version: string): boolean {
  const release = process.env.DECDN_CONTRACT_RELEASE;
  if (release === undefined || release === "") return true;
  const parse = (v: string) =>
    (v.split("-")[0] ?? "").split(".").map((n) => Number(n));
  const [a, b] = [parse(release), parse(version)];
  for (let i = 0; i < 3; i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x > y;
  }
  // The release itself, or a prerelease of it: the behaviour came later.
  return false;
}

/** The gateway the contract suite runs against in `mode`, or `undefined` when a real run is in the other mode. */
export async function contract(
  mode: "public" | "loopback",
): Promise<Contract | undefined> {
  const path = process.env.DECDN_CONTRACT;
  let file: FixtureFile;
  let close = async () => {};
  if (path !== undefined && path !== "") {
    file = JSON.parse(readFileSync(path, "utf8")) as FixtureFile;
    if (file.mode !== mode) return undefined;
  } else {
    // A real run sets this, so a lost DECDN_CONTRACT fails instead of
    // quietly testing the fake.
    if (process.env.DECDN_CONTRACT_REQUIRED === "1") {
      throw new Error(
        "DECDN_CONTRACT_REQUIRED=1 but DECDN_CONTRACT names no fixture",
      );
    }
    const f = await fake(mode);
    file = f;
    close = f.close;
  }
  const fetch = hostFetch(file.connect);
  const out: Contract = {
    real: path !== undefined && path !== "",
    mode,
    gatewayUrl: file.gatewayUrl,
    fetch,
    bundle: file.bundle,
    files: Object.fromEntries(
      Object.entries(file.files).map(([k, v]) => [k, fromHex(v)]),
    ),
    blob: file.blob,
    blobBytes: fromHex(file.blobBytes),
    open: (extra = {}) =>
      DecdnClient.open({
        gatewayUrl: file.gatewayUrl,
        fetch,
        ...(out.pointer === undefined ? {} : { pointer: out.pointer }),
        ...extra,
      }),
    close,
  };
  const first = file.capabilities?.[0];
  if (first !== undefined) out.registration = first;
  if (file.pointer !== undefined) {
    out.pointer = {
      chainId: BigInt(file.pointer.chainId),
      publisherRegistry: file.pointer.publisherRegistry,
      namespace: BigInt(file.pointer.namespace),
      privateKey: file.pointer.privateKey,
    };
  }
  return out;
}
