// The gateway's delegate and capability API, which the SDK offers on a
// loopback client
// (https://github.com/decdn/decdn/blob/main/crates/cli/src/commands/gateway.rs):
// `GET /_delegate` names the gateway's pending delegate key, `PUT /_capability`
// registers a `dcap1:` capability issued to a key the gateway holds, and
// `GET /_capability` lists the registered ones. None of them answers
// cross-origin, so a web page cannot call them.
import type { DecdnClient } from "./client.js";
import { DecdnError } from "./errors.js";
import { big, bool, readJson, record, sendOk, str, strs } from "./http.js";
import { integer } from "./pointer.js";

/**
 * What a capability pays for, signed by the key that signed the capability:
 * the pool's owner or one of its issuers. The fields are those of the JSON
 * that `decdn pool assign` prints, and the SDK sends them as given. Each is
 * part of what was signed, so a changed, added or omitted one is refused.
 *
 * The signature is EIP-712 over `CapabilityTerms(bytes32 capability,bool
 * anyHost,string[] hosts,uint64[] maxBlobMb,uint64[] challengeAboveMb)` in the
 * domain `decdn-capability-terms`, version `1`, with the chain id and the
 * PaymentPool as verifying contract. `capability` is the EIP-712 signing hash
 * of the capability, so the terms serve that capability alone. `anyHost` is
 * true, with no `hosts`, for `"any"`; a limit is a list of one value, or an
 * empty one when absent
 * ([capabilities](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md#capabilities)).
 */
export interface CapabilityTerms {
  /**
   * `"any"` for every request, or 1 to 16 hosts of a public gateway whose
   * requests alone it pays for, each a lowercase DNS name with no port. A
   * loopback gateway pays for every request whatever they name.
   */
  hosts: "any" | readonly string[];
  /** The MiB of the largest object it pays for, a u64 of at least 1; absent for no limit of its own. */
  max_blob_mb?: bigint | number;
  /** The MiB above which it pays only for a client that passed the gateway's challenge, a u64; absent for the gateway's threshold, which 0 is not. */
  challenge_above_mb?: bigint | number;
  /** `0x` + the 65-byte signature, in hex. */
  signature: string;
}

/** A `PUT /_capability` body, which `decdn pool assign` prints. */
export interface CapabilityRegistration {
  /** The `dcap1:` token. */
  capability: string;
  terms: CapabilityTerms;
}

/** The terms of a registered capability, as the gateway answers them. */
export interface RegisteredTerms {
  /** The hosts it pays for; absent when it pays for any request. */
  hosts?: string[];
  /** The MiB of the largest object it pays for; absent when its terms set none. */
  max_blob_mb?: bigint;
  /** The MiB above which it pays only for a client that passed the challenge; absent when its terms set none. */
  challenge_above_mb?: bigint;
}

/** A capability the gateway holds. */
export interface RegisteredCapability extends RegisteredTerms {
  /** The spending cap, in USDC base units. */
  cap: bigint;
  /** Unix-seconds expiry. */
  expiry: bigint;
  pool: string;
  signer: string;
  /** False in each entry: the gateway drops a capability that the chain shows cannot pay. One whose pull stopped for funding can stay listed. */
  spent: boolean;
}

/** What `registerCapability` registered. */
export interface Registration extends RegisteredTerms {
  /** Unix-seconds expiry. */
  expiry: bigint;
  pool: string;
  signer: string;
}

export class LoopbackApi {
  /** @internal */
  constructor(private readonly client: DecdnClient) {}

  private async call(
    method: string,
    path: string,
    body?: string,
  ): Promise<string> {
    if (this.client.context !== "loopback") {
      throw new DecdnError(
        "CONFIG",
        "the SDK offers the delegate and capability API on a loopback client alone: open one on a localhost or loopback-address URL",
      );
    }
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = body;
      init.headers = { "content-type": "application/json" };
    }
    const response = await sendOk(
      this.client.fetch,
      `${this.client.origin}${path}`,
      init,
    );
    return response.text();
  }

  /**
   * The gateway's pending delegate key: the same address on every call until
   * a capability claims it, then a fresh one. The gateway holds its keys in
   * memory, so a restart loses them and every capability issued to them.
   */
  async delegate(): Promise<{ address: string }> {
    return readJson(
      "/_delegate",
      await this.call("GET", "/_delegate"),
      [],
      (json) => ({ address: str(record(json, "the answer"), "address") }),
    );
  }

  /**
   * Register `capability`, a `dcap1:` issued to a key the gateway holds,
   * under the `terms` signed with it. A key holds one capability per pool.
   * `CONFLICT` when the gateway does not hold the signer's key, or that key
   * already holds a capability from that pool; `UNPROCESSABLE` for terms the
   * gateway refuses, among them ones that the capability's own signing key
   * did not sign, and for a pool that cannot pay.
   */
  async registerCapability(
    registration: CapabilityRegistration,
  ): Promise<Registration> {
    const { capability, terms } = registration;
    const text = await this.call(
      "PUT",
      "/_capability",
      `{"capability":${JSON.stringify(capability)},"terms":${termsJson(terms)}}`,
    );
    return readJson("/_capability", text, ["expiry", ...LIMITS], (json) => {
      const o = record(json, "the answer");
      return {
        expiry: big(o, "expiry"),
        ...registeredTerms(o),
        pool: str(o, "pool"),
        signer: str(o, "signer"),
      };
    });
  }

  /**
   * The unexpired capabilities the gateway holds, in registration order. The
   * gateway pays each pull with the earliest that can pay; one whose pull
   * stopped for funding pays last, until a pull it pays for ends whole
   * ([order of payment](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md#order-of-payment)).
   */
  async capabilities(): Promise<RegisteredCapability[]> {
    const text = await this.call("GET", "/_capability");
    return readJson(
      "/_capability",
      text,
      ["cap", "expiry", ...LIMITS],
      (json) => {
        if (!Array.isArray(json))
          throw new TypeError("the answer is not a list");
        return json.map((entry: unknown) => {
          const o = record(entry, "an entry");
          return {
            cap: big(o, "cap"),
            expiry: big(o, "expiry"),
            ...registeredTerms(o),
            pool: str(o, "pool"),
            signer: str(o, "signer"),
            spent: bool(o, "spent"),
          };
        });
      },
    );
  }
}

/** The size limits of a capability's terms, each a u64. */
const LIMITS = ["max_blob_mb", "challenge_above_mb"] as const;

/** The terms an answer of the gateway names. */
function registeredTerms(o: Record<string, unknown>): RegisteredTerms {
  const terms: RegisteredTerms = {};
  if (o.hosts !== undefined) terms.hosts = strs(o, "hosts");
  for (const limit of LIMITS)
    if (o[limit] !== undefined) terms[limit] = big(o, limit);
  return terms;
}

/**
 * `terms` as the JSON `PUT /_capability` carries, its limits as integers;
 * `CONFIG` for terms of another shape. The gateway judges the values.
 */
function termsJson(terms: CapabilityTerms): string {
  const bad = (what: string) => new DecdnError("CONFIG", what);
  // A JavaScript caller's terms may be anything.
  const { hosts, max_blob_mb, challenge_above_mb, signature, ...rest } =
    ((terms as unknown) ?? {}) as Record<string, unknown>;
  const named =
    Array.isArray(hosts) &&
    // `Array.from` fills a hole, which `every` skips and JSON writes as null.
    Array.from(hosts).every((h) => typeof h === "string");
  if (hosts !== "any" && !named)
    throw bad('the terms\' hosts are "any" or a list of host names');
  const [extra] = Object.keys(rest);
  if (extra !== undefined) throw bad(`the terms have no field ${extra}`);
  if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature))
    throw bad("a terms signature is 0x and 65 bytes in hex");
  let json = `{"hosts":${JSON.stringify(hosts)}`;
  for (const [name, value] of Object.entries({
    max_blob_mb,
    challenge_above_mb,
  })) {
    if (value === undefined) continue;
    const limit = integer(value as bigint | number, name);
    if (limit < 0n || limit >= 1n << 64n) throw bad(`${name} is a u64`);
    json += `,"${name}":${limit}`;
  }
  return `${json},"signature":"${signature}"}`;
}
