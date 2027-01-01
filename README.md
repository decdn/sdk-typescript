<!-- markdownlint-disable-file MD033 MD041 -->
<p align="center">
  <a href="https://decdn.org">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/decdn/decdn/main/.github/assets/wordmark-dark.svg">
      <img alt="deCDN" src="https://raw.githubusercontent.com/decdn/decdn/main/.github/assets/wordmark-light.svg" width="150">
    </picture>
  </a>
</p>

<h1 align="center">@decdn/client</h1>

<h3 align="center">TypeScript client for deCDN: verified fetches, bundles, loopback capabilities and namespace pointers.</h3>

<p align="center">
  <a href="https://github.com/decdn/sdk-typescript/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/decdn/sdk-typescript/ci.yml?branch=main&label=CI&logo=github" alt="CI"></a>
  <a href="https://github.com/decdn/sdk-typescript/actions/workflows/codeql.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/decdn/sdk-typescript/codeql.yml?branch=main&label=CodeQL&logo=github" alt="CodeQL"></a>
  <a href="https://github.com/decdn/sdk-typescript/actions/workflows/gateway-releases.yml"><img src="https://img.shields.io/github/actions/workflow/status/decdn/sdk-typescript/gateway-releases.yml?branch=main&label=gateway%20releases&logo=github" alt="Contract suite against released gateways"></a>
  <a href="https://www.npmjs.com/package/@decdn/client"><img src="https://img.shields.io/npm/v/@decdn/client?logo=npm" alt="npm"></a>
  <a href="https://bundlejs.com/?q=%40decdn%2Fclient"><img src="https://img.shields.io/bundlejs/size/@decdn/client?label=minzip" alt="Bundle size"></a>
  <a href="https://www.npmjs.com/package/@decdn/client"><img src="https://img.shields.io/npm/types/@decdn/client?logo=typescript&logoColor=white" alt="Types: TypeScript"></a>
  <a href="#compatibility"><img src="https://img.shields.io/node/v/@decdn/client?logo=node.js&logoColor=white" alt="Node.js"></a>
  <a href="#compatibility"><img src="https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdecdn%2Fsdk-typescript%2Fmain%2Fpackage.json&query=%24.decdn.gatewayFloor&label=decdn%20gateway&prefix=%E2%89%A5%20v" alt="decdn gateway floor"></a>
  <a href="#license"><img src="https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue" alt="License: MIT OR Apache-2.0"></a>
  <a href="https://www.conventionalcommits.org"><img src="https://img.shields.io/badge/Conventional%20Commits-1.0.0-yellow" alt="Conventional Commits"></a>
  <a href="https://discord.gg/vVbNswKVGX"><img src="https://img.shields.io/badge/chat-Discord-5865F2?logo=discord&logoColor=white" alt="Discord"></a>
</p>

<h3 align="center">
  <a href="https://decdn.org">Website</a> ·
  <a href="https://docs.decdn.org">Docs</a> ·
  <a href="https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md">Gateway spec</a> ·
  <a href="https://github.com/decdn/decdn">deCDN</a> ·
  <a href="https://discord.gg/vVbNswKVGX">Discord</a>
</h3>

> [!IMPORTANT]
> **This client gets no more releases.** Its last version is 0.2.0, for
> `decdn gateway` v0.3.0 and v0.3.1. Later gateways have another capability API
> and token format, and this branch follows them, unpublished.
>
> For Node.js, use the native client. It needs no gateway, and has the name
> `@decdn/client` from 0.4 on
> ([decdn/decdn](https://github.com/decdn/decdn/blob/main/crates/napi/README.md)).
> A web page can read from a public gateway with `fetch`.

TypeScript client for [deCDN](https://github.com/decdn/decdn), for Node.js
20.19+ and evergreen browsers. It speaks HTTP to a `decdn gateway`, which pays
for every pull and verifies it, and it hashes the bytes again with BLAKE3
wherever it holds a whole blob named by its hash. No native code, no iroh, no
wallet library.

- **Verified streaming.** A blob, or a whole bundle entry, is hashed with
  BLAKE3 as it streams; a body that does not hash to its name ends with
  `HASH_MISMATCH` instead of `done`. Ranges and rendered pages are
  `"skipped"` ([Verification](#verification)).
- **Bundles.** Entries are checked against the bundle manifest, which is
  itself verified and cached per client.
- **Byte ranges** of sized entries, for large files such as model weights. A
  window does not hash to anything, so its `verified` is `"skipped"`.
- **Pages on a site origin.** `DecdnClient.open()` with no URL works from a
  page on a bundle's site origin (`<hash32>.<host>`); a namespace host needs
  `gatewayUrl`.
- **Loopback gateways.** Read the pending delegate key and register
  capabilities on a local `decdn gateway`.
- **Namespace pointers.** Point a `PublisherRegistry` namespace at a bundle on
  a public gateway, signing EIP-712 typed data with a private key or a
  viem-style `signTypedData(typedData)` signer.
- **Small and typed.** ESM, CJS and declarations; runtime dependencies
  `@noble/hashes` and `@noble/curves` only; namespaces, seq, caps and expiries
  are `bigint`.

## Contents

- [Install](#install)
- [Gateways](#gateways)
- [Compatibility](#compatibility)
- [Public gateway](#public-gateway)
- [Loopback gateway (Node)](#loopback-gateway-node)
- [Pages on a site origin](#pages-on-a-site-origin)
- [Verification](#verification)
- [Errors](#errors)
- [Namespace pointers](#namespace-pointers)
- [Capability tokens](#capability-tokens)
- [API at a glance](#api-at-a-glance)
- [Development](#development)
- [License](#license)

## Install

```sh
pnpm add @decdn/client@0.2.0
# or
npm install @decdn/client@0.2.0
# or
yarn add @decdn/client@0.2.0
```

Name the version: from 0.4 on, a plain `@decdn/client` is the native client.
Its API is different, and it does not run in browsers. The
[README of 0.2.0](https://github.com/decdn/sdk-typescript/blob/v0.2.0/README.md)
describes that version. This one describes the branch.

## Gateways

The client talks to one of two kinds of gateway:

| Gateway                                                  | Where it runs                              | Who pays                                     |
| -------------------------------------------------------- | ------------------------------------------ | -------------------------------------------- |
| Public (`decdn gateway --public-url https://decdn.link`) | Node or any web page                       | The first registered capability that can pay |
| Loopback (`decdn gateway`, `http://127.0.0.1:8484`)      | Node, or a page on one of its site origins | The first registered capability that can pay |

The gateway's HTTP contract is
[appendix-gateway](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md);
bundles and their manifests are
[appendix-bundles](https://github.com/decdn/decdn/blob/main/adr/appendix-bundles.md).

## Compatibility

Node.js 20.19 or later, and evergreen browsers.

| `@decdn/client` | `decdn gateway`                                                                                                                                                                                                         |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| this branch     | v0.3.0 or later for browser pages and public gateways; a release after v0.3.1 for loopback gateways (pending-key capabilities, and the fixed-layout `dcap1:` token) and for namespace-hint site hosts (`<ns>-<hash32>`) |
| 0.1, 0.2        | v0.3.0 or later for browser pages and public gateways ([cross-origin reads](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md#cross-origin-reads)); a loopback gateway up to v0.3.1 from Node            |

CI runs the contract suite against the floor and the latest decdn release, with
each release's signed binaries ([CONTRIBUTING.md](CONTRIBUTING.md#release-gateways)).

## Public gateway

```ts
import { DecdnClient } from "@decdn/client";

const client = await DecdnClient.open({ gatewayUrl: "https://decdn.link" });

// A blob, streamed and hashed as it arrives.
const blob = await client.get("decdn:<64 hex>");
blob.verified; // true
const bytes = await blob.bytes(); // rejects with HASH_MISMATCH on bad bytes

// One file of a bundle, checked against the bundle's manifest.
const page = await client.get("decdn:<manifest hash>/docs/index.html");
const text = await page.text();

// A window of a sized entry: 206, not verifiable.
const part = await client.get("decdn:<manifest hash>/model.bin", {
  range: { offset: 0, length: 1 << 20 },
});
part.contentRange; // { offset, length, size }
```

The same code runs in a browser on any origin: a public gateway answers every
origin, `Range` preflights included.

A public gateway pays every pull with the capabilities its operator
registered on its bare host (`GET /_delegate`, `PUT /_capability`). A request
on `<ns>.<host>` for the bundle the namespace's pointer names is paid by the
earliest registered one whose terms name that host, else by the earliest one
for any request. Only the latter pays for a request on the bare host or a
`<hash32>` site host, where anyone can name any hash
([capabilities](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md#capabilities)). When none can pay,
a request fails with `PAYMENT_REQUIRED` (503, `retryAfterSecs` and
`fallbackUri` set); a blob its cache holds whole is still served.

## Loopback gateway (Node)

A loopback gateway pays with capabilities pool owners issued to its delegate
keys. It holds one pending key at a time: `delegate()` names the same address
until a capability claims it. Have the owner assign that address, and
register the capability:

```ts
import { DecdnClient } from "@decdn/client";

const client = await DecdnClient.open({ gatewayUrl: "http://127.0.0.1:8484" });

const { address } = await client.loopback.delegate();
// The pool owner: decdn pool assign --pool-id <id> --signer <address> --any-host ...
// prints this body, on the line that starts with "{".
await client.loopback.registerCapability({
  capability: "dcap1:...",
  terms: { hosts: "any", signature: "0x..." },
});
// → { signer, pool, expiry }

const r = await client.get("decdn:<64 hex>");
```

Every registration carries the terms of its capability, signed by the key
that signed the capability (the pool's owner or one of its issuers):

- `hosts`: `"any"`, or the 1 to 16 hosts of a public gateway whose requests
  alone it pays for. A loopback gateway pays for every request whatever they
  name.
- `max_blob_mb`: the largest object it pays for, in MiB. Optional.
- `challenge_above_mb`: the size in MiB above which it pays only for a client
  that passed a public gateway's challenge. Optional.

The signature is EIP-712 over `CapabilityTerms(bytes32 capability,bool
anyHost,string[] hosts,uint64[] maxBlobMb,uint64[] challengeAboveMb)` (domain
`decdn-capability-terms`, version `1`, the chain id, and the PaymentPool as
verifying contract). `capability` is the EIP-712 signing hash of the
capability, so the terms serve that capability alone. `anyHost` is true, with no
`hosts`, for `"any"`; a limit is a list of one value, or an empty one when
absent. The SDK sends the terms as given and signs nothing, so pass on exactly
what was signed:

```ts
await client.loopback.registerCapability({
  capability: "dcap1:...",
  terms: {
    hosts: ["www.example.com"],
    max_blob_mb: 64,
    challenge_above_mb: 0,
    signature: "0x...",
  },
});
// → { signer, pool, expiry, hosts: ["www.example.com"], max_blob_mb: 64n, challenge_above_mb: 0n }
```

A key holds one capability per pool, and may hold capabilities from several
pools. Of the capabilities that are not within the nodes' expiry margin (one
redeem interval plus 120 s, 420 s by default), the gateway pays with the
earliest registered one. One whose pull stopped for funding pays last, until a
pull it pays for ends whole
([order of payment](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md#order-of-payment)).
`client.loopback.capabilities()` lists them in registration order. With none that can
pay, content the gateway must pull fails with `PAYMENT_REQUIRED`; a blob its
cache holds whole is served at no cost. The gateway keeps its keys and
capabilities in memory, so a restart loses them. A `dcap1:` token decodes
offline with `parseCapability`, and a pool's owner or issuer mints one with
`encodeCapability` ([Capability tokens](#capability-tokens)).

A loopback gateway takes no credential. Every request it answers passes a
browser-header gate instead, so a web page on another origin cannot spend its
capabilities ([cross-origin reads](https://github.com/decdn/decdn/blob/main/adr/appendix-gateway.md#cross-origin-reads)). A top-level `GET`
navigation (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) passes
from any page, so a link opens content. Otherwise it refuses, with
`FORBIDDEN` (403), a request marked `Sec-Fetch-Site: cross-site`, an `Origin`
that is not one of the gateway's own (its bare host and its site origins),
and a browser request (an `Origin`, or a `Mozilla/` user agent) with no
`Sec-Fetch-Site`. On a site origin, a page's request must also be the site's
own (`same-origin`), the user's (`none`), or a top-level navigation. A client
outside a browser passes: from Node, the SDK sends no `Origin` and no
`Mozilla/` user agent. In a browser, the page's own headers decide, so a page
on another origin is refused; the browser reports that refusal, which carries
no CORS headers, as `NETWORK`.

The SDK does not start the gateway. Run it yourself (`decdn gateway`, or the
`decdn/decdn` Docker image). `open()` treats a URL on `localhost` or a
loopback address (127.0.0.0/8, `[::1]`) as a loopback gateway; a public
gateway you run locally needs another host name, such as `decdn.localhost`.

## Pages on a site origin

A bundle opened as a website lives on its own origin,
`https://<hash32>.decdn.link/` or `http://<hash32>.localhost:8484/`. A page
there opens the client with no URL:

```ts
const client = await DecdnClient.open();
client.context; // "site"
const style = await client.get("/css/site.css"); // its own bundle, verified
const other = await client.get("decdn:<64 hex>"); // through /_decdn/
```

On a namespace host (`https://<ns>.decdn.link/`), pass the gateway URL so
the host is recognised: `DecdnClient.open({ gatewayUrl: "https://decdn.link" })`.
The bundle there is whatever the pointer names, so the page's own paths are
not verified and `manifest()` needs a hash.

## Verification

`get` takes `verify: "auto" | true | false` (default `"auto"`, or the
client's own default from `open`). `response.verified` says what happened:

| Request                     | `verified`  | How                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A blob by hash              | `true`      | The whole body hashes to the URI's hash.                                                                                                                                                                                                                                                                                                                                                                                      |
| A bundle entry              | `true`      | The client reads the bundle manifest (cached per client, itself verified) and the body hashes to the entry's hash.                                                                                                                                                                                                                                                                                                            |
| A page or stylesheet entry  | `true`      | A site rewrites HTML and CSS as it serves them, so the client fetches these by their entry hash instead.                                                                                                                                                                                                                                                                                                                      |
| A `range` of a bundle entry | `"skipped"` | A window does not hash to anything. A blob has no declared size, so a range on one is refused with `CONFIG`. A range the gateway answers whole (`200`) has the window cut from the body as served: for a page a site rewrites, a window of the rewritten page, whose `contentRange` holds the `offset` alone, since the page streams with no length. A window past the end fails with `RANGE_NOT_SATISFIABLE`, as on a `206`. |
| A bundle's index or listing | `"skipped"` | The gateway renders it.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Any, with `verify: false`   | `false`     | Nothing is hashed and no manifest is read.                                                                                                                                                                                                                                                                                                                                                                                    |

`verify: true` refuses a request that cannot be verified with `CONFIG`.

A verified body is hashed as it streams: `response.body` ends with an error
(`HASH_MISMATCH`, or `TRUNCATED` when the gateway cuts it) instead of `done`,
and `bytes()`, `text()` and `json()` reject. Bytes read before the end are not
yet verified; act on them only once the stream is done.

## Errors

Every failure is a `DecdnError` with a stable `code`:

| Code                                                                                       | When                                                                                                          | Extra fields                                         |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `PAYMENT_REQUIRED`                                                                         | 402 (loopback) or 503 (public): nothing the gateway holds can pay right now                                   | `body`; on a 503, `retryAfterSecs` and `fallbackUri` |
| `RANGE_NOT_SATISFIABLE`                                                                    | 416                                                                                                           | `size`                                               |
| `CONFLICT`                                                                                 | 409: a pointer `seq` that is not newer; a capability for a key not held, or a second from one pool on a key   | `seq`                                                |
| `NOT_FOUND`, `FORBIDDEN`, `RATE_LIMITED`, `UPSTREAM`, `PAYLOAD_TOO_LARGE`, `UNPROCESSABLE` | 404, 403, 429, 502, 413, 422                                                                                  | `status`, `body`                                     |
| `BAD_URI`                                                                                  | A `decdn:` URI that does not parse, or 400                                                                    |                                                      |
| `HASH_MISMATCH`, `TRUNCATED`                                                               | The body does not hash to its hash, or is shorter or longer than declared                                     |                                                      |
| `MALFORMED_MANIFEST`, `BAD_CAPABILITY`                                                     | A manifest or `dcap1:` token that does not decode; grant terms or a signature `encodeCapability` cannot write |                                                      |
| `NETWORK`, `CONFIG`, `HTTP`                                                                | The gateway is unreachable; the client cannot do what was asked; another status                               |                                                      |

`fallbackUri` is the canonical `decdn:` URI: fetch it with a paying client of
your own (`decdn get <uri>`), or wait `retryAfterSecs`. The SDK retries
nothing on its own; `get(uri, { retry: true })` waits out one `Retry-After`
and tries once more.

## Namespace pointers

On a public gateway, the owner of a namespace on the `PublisherRegistry`
points it at a bundle, and `https://<ns>.<host>/` serves that bundle:

```ts
const client = await DecdnClient.open({
  gatewayUrl: "https://decdn.link",
  pointer: { chainId: 421614, publisherRegistry: "0x..." },
});
const set = await client.pointer.set({
  namespace: 42n,
  root: "decdn:<manifest hash>/",
  signer: { privateKey: "0x..." }, // or a viem account: anything with signTypedData
});
set.url; // https://42.decdn.link/
```

The pointer is EIP-712 typed data (`pointerTypedData` gives it to a wallet),
`seq` defaults to the current Unix second, and the gateway takes only a `seq`
above the last one it holds from the same signer. The chain id and registry
are the deployment the gateway verifies against.

## Capability tokens

A `dcap1:` token carries a pool's grant to a delegate signer: the pool, the
signer, a cumulative spending cap in USDC base units, a Unix-seconds expiry,
and an EIP-712 signature over the four terms by the pool's owner or one of its
issuers. Its layout is fixed: `dcap1:` and 178 base64url characters, which
decode to 133 bytes
([capability token](https://github.com/decdn/decdn/blob/main/adr/003-payments.md#capability-token-dcap1)).
A publisher's backend mints a token with any EIP-712 signer and
`encodeCapability`. Give the backend an issuer key, which the owner names once
with `decdn pool set-issuer`, so the owner key stays offline
([sponsor guide](https://github.com/decdn/decdn/blob/main/docs/sponsor.md)).
For example, with viem:

```ts
import { encodeCapability } from "@decdn/client";
import { privateKeyToAccount } from "viem/accounts";

const issuer = privateKeyToAccount("0x..."); // an issuer of the pool
const grant = {
  poolId: "0x<64 hex>",
  signer: "0x<40 hex>", // the delegate: a gateway's key from delegate()
  spendingCap: 10_000_000n, // 10 USDC
  expiry: BigInt(Math.floor(Date.now() / 1000) + 86_400),
} as const;
const ownerSignature = await issuer.signTypedData({
  domain: {
    name: "PaymentPool",
    version: "1",
    chainId: 421614n,
    verifyingContract: "0x...", // the PaymentPool
  },
  types: {
    Capability: [
      { name: "signer", type: "address" },
      { name: "spendingCap", type: "uint256" },
      { name: "poolId", type: "bytes32" },
      { name: "expiry", type: "uint64" },
    ],
  },
  primaryType: "Capability",
  message: grant,
});
const token = encodeCapability({ ...grant, ownerSignature }); // "dcap1:..."
```

A gateway registers the token only with its terms, signed by the same key
([Loopback gateway](#loopback-gateway-node)).

`encodeCapability` takes a signature whose `v` is 0, 1, 27 or 28 and writes
27 or 28; it writes a high `s` as `n − s`, with `v` flipped, so each
signature has one token. `parseCapability` takes only that token: a `v`
other than 27 or 28, a high `s`, a payload that is not 133 bytes, padding,
whitespace, any character outside base64url, or a last character with
non-zero trailing bits is `BAD_CAPABILITY`. It does not trim, and it does not
check the signature: the gateway checks that the pool's owner or an issuer
signed it, and the pool checks it again on-chain.

## API at a glance

| Export                                                                          | What it does                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DecdnClient.open(opts?)`                                                       | Opens a client on a public or loopback gateway, or on the site origin a page is served from                                                                                                                           |
| `client.get(uri, opts?)`                                                        | Fetches a blob, a bundle, a bundle entry or a range (or, on a site page, a path of its own bundle) as a `DecdnResponse` (`verified`, `body`, `bytes`, `text`, `json`)                                                 |
| `client.head(uri)`                                                              | The size, hash and content type of what a URI names, without its bytes                                                                                                                                                |
| `client.resolve(uri)`                                                           | A URI's kind, hash, bare and site URLs, and its manifest entry (reads the manifest for a bundle or entry)                                                                                                             |
| `client.manifest(hashOrUri?, signal?)`                                          | A bundle's verified manifest, read with the URI's `?ns=` hint (a bare hash has none) and cached per client; on a site page, the page's own bundle under its host's namespace when omitted                             |
| `client.siteUrl(uri)`, `client.namespaceUrl(ns)`                                | The site URL of a bundle or entry; the URL a namespace's pointer serves at (`https://<ns>.<host>/`). Neither makes a request                                                                                          |
| `client.loopback.delegate()`                                                    | The loopback gateway's pending delegate key: the same address until a capability claims it                                                                                                                            |
| `client.loopback.registerCapability({ capability, terms })`, `.capabilities()`  | Registers a `dcap1:` capability issued to a key the gateway holds, under the terms signed with it (it returns `{ signer, pool, expiry, hosts?, … }`); lists the capabilities the gateway holds, in registration order |
| `client.pointer.set(args)`                                                      | Signs and publishes a namespace pointer on a public gateway                                                                                                                                                           |
| `pointerTypedData`, `pointerSigningHash`, `signPointer`, `recoverPointerSigner` | The pointer's EIP-712 typed data and signing hash, its signature, and the signer a signature recovers to                                                                                                              |
| `parseUri`, `formatUri`                                                         | Parse and canonically format a `decdn:` URI, following the Rust client's grammar exactly (`BAD_URI` on anything it refuses)                                                                                           |
| `hashToBase32`, `base32ToHash`                                                  | A hash to and from its site label                                                                                                                                                                                     |
| `blake3Hex`, `createBlake3`                                                     | BLAKE3, one-shot and incremental                                                                                                                                                                                      |
| `parseManifest`, `parseCapability`, `encodeCapability`                          | Decodes a v1 bundle manifest, checking its hash when given one; decodes a `dcap1:` token without checking its signature; encodes a grant and its signature as a `dcap1:` token                                        |
| `DecdnError`                                                                    | Every failure, with a stable `code` ([Errors](#errors))                                                                                                                                                               |

Namespaces, sequence numbers, caps, expiries and the size limits an answer
names are `bigint`.

## Development

```sh
pnpm install
pnpm lint            # eslint, prettier, tsc
pnpm test            # unit tests and the contract suite against the fake gateway
pnpm test:browser    # Chromium smoke run (pnpm exec playwright install chromium-headless-shell)
pnpm build           # dist/: ESM, CJS and types
```

`test/fake-gateway.ts` reproduces the gateway's HTTP contract. The contract
suite in `test/contract` runs against it by default, and against a real
gateway in decdn's CI
([`sdk_contract.rs`](https://github.com/decdn/decdn/blob/main/crates/e2e/src/sdk_contract.rs)),
so the two cannot drift apart. See [CONTRIBUTING.md](CONTRIBUTING.md).

The `v*` tags are signed; the keys that sign them are in [`KEYS`](KEYS)
(`gpg --import KEYS`, then `git verify-tag vX.Y.Z`).

## License

Dual-licensed under either [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE),
at your option.
