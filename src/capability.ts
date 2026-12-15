// `dcap1:` capability tokens, in the fixed layout of
// https://github.com/decdn/decdn/blob/main/adr/003-payments.md#capability-token-dcap1:
// `dcap1:` and exactly 178 base64url characters (RFC 4648 §5, no padding),
// which decode to exactly 133 bytes:
//
//   offset  len  field
//        0   32  poolId       raw bytes32
//       32   20  signer       raw address
//       52    8  spendingCap  u64 big-endian, micro-USDC
//       60    8  expiry       u64 big-endian, Unix seconds
//       68   65  signature    r (32) ‖ s (32) ‖ v (1)
//
// The decoder is strict, so each signature has exactly one token: `v` is 27 or 28,
// `s` is low (s ≤ n/2), and the decoder trims nothing. The encoder is lenient:
// it takes `v` ∈ {0, 1, 27, 28}, writes 27 or 28, and turns a high `s` into
// n − s with `v` flipped.
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { DecdnError } from "./errors.js";
import { fromHex, toHex } from "./hex.js";

const PREFIX = "dcap1:";
const B64URL =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const TOKEN_BYTES = 133;
const BODY_CHARS = 178;
const SIG_AT = 68;
const N = secp256k1.Point.CURVE().n;
const HALF_N = N >> 1n;
const U64_MAX = (1n << 64n) - 1n;

/** A spending grant from a pool to a delegate signer, signed by the pool's owner or one of its issuers. */
export interface Capability {
  /** The on-chain pool, `0x` + 64 hex. */
  poolId: string;
  /** The delegate voucher-signing address, `0x` + 40 hex. */
  signer: string;
  /** Cumulative spend ceiling in USDC base units. */
  spendingCap: bigint;
  /** Unix-seconds expiry. */
  expiry: bigint;
  /** The EIP-712 signature of the pool's owner or issuer, `0x` + 130 hex: `r‖s‖v`. */
  ownerSignature: string;
}

function bad(message: string): DecdnError {
  return new DecdnError("BAD_CAPABILITY", message);
}

function fromBase64Url(body: string): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const c of body) {
    const v = B64URL.indexOf(c);
    if (v < 0) throw bad("capability token body is not valid base64url");
    buffer = ((buffer << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  if ((buffer & ((1 << bits) - 1)) !== 0) {
    throw bad("capability token body is not valid base64url");
  }
  return new Uint8Array(out);
}

function toBase64Url(bytes: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = ((buffer << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      out += B64URL.charAt((buffer >> bits) & 0x3f);
    }
  }
  if (bits > 0) out += B64URL.charAt((buffer << (6 - bits)) & 0x3f);
  return out;
}

function scalar(bytes: Uint8Array): bigint {
  return BigInt(`0x${toHex(bytes)}`);
}

/**
 * Decode a `dcap1:` token. Throws `BAD_CAPABILITY` for anything but `dcap1:`
 * and 178 base64url characters that decode to 133 bytes whose signature has
 * `v` 27 or 28 and a low `s`. The token is read as given: trim it first.
 */
export function parseCapability(token: string): Capability {
  if (typeof token !== "string" || !token.startsWith(PREFIX)) {
    throw bad("not a dcap1 capability token (missing the `dcap1:` prefix)");
  }
  const body = token.slice(PREFIX.length);
  // Checked before decoding, so an oversized body costs nothing to refuse.
  if (body.length !== BODY_CHARS) {
    throw bad(
      `capability token body is ${body.length} characters, not ${BODY_CHARS} of base64url`,
    );
  }
  const bytes = fromBase64Url(body);
  const signature = bytes.subarray(SIG_AT);
  const v = bytes[TOKEN_BYTES - 1];
  if (v !== 27 && v !== 28) {
    throw bad(`capability token signature has v = ${v}, not 27 or 28`);
  }
  if (scalar(signature.subarray(32, 64)) > HALF_N) {
    throw bad("capability token signature has a high s (s > n/2)");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    poolId: `0x${toHex(bytes.subarray(0, 32))}`,
    signer: `0x${toHex(bytes.subarray(32, 52))}`,
    spendingCap: view.getBigUint64(52, false),
    expiry: view.getBigUint64(60, false),
    ownerSignature: `0x${toHex(signature)}`,
  };
}

function hexField(value: unknown, len: number, what: string): Uint8Array {
  const bytes =
    typeof value === "string" && value.startsWith("0x")
      ? fromHex(value.slice(2))
      : undefined;
  if (bytes?.length !== len) {
    throw bad(`${what} is 0x and ${2 * len} hex characters`);
  }
  return bytes;
}

/** `n`, which is below 2^256, as 32 big-endian bytes. */
function scalarBytes(n: bigint): Uint8Array {
  const out = new Uint8Array(32);
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function u64Field(value: unknown, what: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) {
    throw bad(`${what} is a u64 bigint`);
  }
  return value;
}

/**
 * Encode a grant as its `dcap1:` token. `ownerSignature` is the 65-byte
 * `r‖s‖v` EIP-712 signature of the pool's owner or one of its issuers over
 * `Capability(address signer,uint256 spendingCap,bytes32 poolId,uint64 expiry)`
 * (domain `PaymentPool`, version `1`, the chain id, and the PaymentPool as
 * verifying contract), as viem's `signTypedData` returns it. `v` may be 0, 1,
 * 27 or 28; the token holds 27 or 28. A high `s` is written as n − s, with `v`
 * flipped. Throws `BAD_CAPABILITY` for terms or a signature it cannot
 * write, naming the field.
 */
export function encodeCapability(grant: Capability): string {
  if (typeof grant !== "object" || grant === null) {
    throw bad("a grant is an object with the five capability fields");
  }
  const sig = hexField(grant.ownerSignature, 65, "ownerSignature");
  const raw = sig[64];
  let parity: number;
  if (raw === 0 || raw === 1) parity = raw;
  else if (raw === 27 || raw === 28) parity = raw - 27;
  else {
    throw bad(`ownerSignature has v = ${String(raw)}, not 0, 1, 27 or 28`);
  }
  const r = scalar(sig.subarray(0, 32));
  if (r === 0n || r >= N) throw bad("ownerSignature has r out of range");
  let s = scalar(sig.subarray(32, 64));
  if (s === 0n || s >= N) throw bad("ownerSignature has s out of range");
  if (s > HALF_N) {
    s = N - s;
    parity ^= 1;
  }

  const bytes = new Uint8Array(TOKEN_BYTES);
  const view = new DataView(bytes.buffer);
  bytes.set(hexField(grant.poolId, 32, "poolId"), 0);
  bytes.set(hexField(grant.signer, 20, "signer"), 32);
  view.setBigUint64(52, u64Field(grant.spendingCap, "spendingCap"), false);
  view.setBigUint64(60, u64Field(grant.expiry, "expiry"), false);
  bytes.set(sig.subarray(0, 32), SIG_AT);
  bytes.set(scalarBytes(s), SIG_AT + 32);
  bytes[TOKEN_BYTES - 1] = 27 + parity;
  return `${PREFIX}${toBase64Url(bytes)}`;
}
