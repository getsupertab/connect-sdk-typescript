# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.7.0] — 2026-12-31

### Upgrading

- **Fastly VCL in front of Compute: set `behindVcl: true`.** Do it in the same deploy as the
  upgrade. Without it license tokens are refused, the health check fails and analytics records
  the wrong page address. Other Fastly setups need no change.
- **Sandbox and staging customers: call `setBaseUrl` before `obtainLicenseToken`.** Tokens are
  now requested only from the configured Connect API, which is production by default.

### Changed

- **The Fastly handler uses the request's own URL as the viewer URL.** It reads
  `X-Original-Request-URL` only when `behindVcl` is `true`. On CloudFront, the viewer-request
  trigger always builds the URL from the event; origin-request still reads the header.
- **`obtainLicenseToken` requests tokens only from the API set with `setBaseUrl`.** A
  `<content>` block whose `server` is on another origin is not selected; the request takes the
  Agreement path instead.
- **With `enableRSL` on Fastly, only `GET` and `HEAD` get the hosted license.** Other methods on
  `/license.xml` are handled like any other request.

### Added

- **`behindVcl` on the Fastly handler.** For services where Fastly VCL chains requests to
  Compute and sets `X-Original-Request-URL`. Off by default.
- **`enableRSL` on the Cloudflare handler.** With `merchantSystemUrn`, serves `/license.xml`,
  as the Fastly handler already does. Off by default.
- **`enableRobotsTxt` on the Cloudflare and Fastly handlers.** With `merchantSystemUrn`, serves
  the robots.txt saved in Supertab Connect at `/robots.txt`. The origin's own file is served
  when none is saved or the API is unavailable. Off by default.

### Fixed

- **License token checks are stricter.** A token with an unknown key or a non-string issuer is
  invalid, and the audience is matched by origin and path segment instead of by string prefix.
- **Valid tokens are accepted on older Fastly runtimes.** With `jose` 6.2.12 or newer, the
  platform key failed to load there, so every token was refused.

## [2.6.0] — 2026-12-16

### Changed

- **`robots.txt` and `license.xml` are always readable.** `handleRequest` now allows `GET` and
  `HEAD` requests for `/robots.txt` and `/license.xml` in every enforcement mode, with or
  without a license token, so a site that runs the SDK without a CDN no longer has to skip
  `handleRequest` for those two files. The result is a bare allow with no RSL headers, also in
  observe mode, and the bot detector is not called. A token sent with such a request is not
  verified and not billed. When analytics is enabled the read is recorded with
  `final_action: "allow"`, and with `token_outcome: "not_validated"` when a token was sent.
  Only the exact, case-sensitive path at the site root matches; the query string is ignored.
  Other methods on those paths, and every other path, behave as before.

### Added

- **`forwardedPath` on the request context.** Optional. The Cloudflare, Fastly and CloudFront
  handlers set it to the raw path of the request they forward to the origin. When it is set,
  the exemption above applies only if it equals the URL's path, so a request whose origin URL
  was rewritten cannot be exempted as one of the two files. Direct callers that forward a
  different path can set it themselves.

## [2.5.0] — 2026-09-21

### Added

- **`connectBackend` names the Fastly backend the SDK's own calls go through.** license.xml,
  JWKS, event recording and analytics were all routed through a backend hardcoded as
  `stc-backend`, so a Fastly service that already named that backend something else could not
  use the SDK without renaming it — a change to shared service configuration, for a
  constraint the SDK had no reason to impose. The Fastly handler options now accept
  `connectBackend`, and `setConnectBackend()` sets it process-wide, mirroring how `baseUrl`
  is a property of the deployment rather than of a request. It is distinct from the
  positional `originBackend`, which carries viewer traffic to the merchant origin. Off
  Fastly no backend is named at all, since every other runtime resolves the host itself.
  The default is unchanged, so an existing service needs no edit.

### Fixed

- **A failed license.xml fetch names the backend it tried.** On Fastly a missing or
  misnamed backend surfaced as a generic fetch failure, which pointed at the network or the
  license server rather than at the service's own backend configuration — the actual cause,
  and the one thing the error had enough information to name.

## [2.4.0] — 2026-09-04

### Added

- **CloudFront analytics on Lambda@Edge.** Lambda@Edge has no `waitUntil`, so a detached emit
  was frozen the moment the handler resolved and never reached the relay. The wrapper now
  collects the analytics emit and the legacy event recording and drains them before returning.
  CloudFront also reaches parity with Cloudflare and Fastly on the CDN signal contract — viewer
  headers are mapped onto the event, and fields CloudFront does not expose stay null rather than
  being guessed.
- **Viewer-request deployment.** At origin-request a cache hit never invokes the Lambda, so
  analytics could only ever cover cache misses and licensed requests, which bust the cache on
  their own. Attached at the viewer-request trigger the Lambda fires pre-cache on all traffic;
  the wrapper auto-detects the trigger from `config.eventType` and drops the `x-license-auth`
  gate there, since no CloudFront Function can sit ahead of it to set that header and the
  `Authorization` header and URL fallback already suffice. Origin-request deployments are
  unchanged.
- **`backgroundWorkTimeoutMs`** bounds everything the handler holds the response for. It is an
  absolute deadline measured from handler entry — verification time counts against it — and is
  propagated as an `AbortSignal` into the analytics and event-recording fetches, so work
  abandoned at the deadline cannot resume inside a reused Lambda environment. The race remains
  as a return-time backstop for work that ignores the signal.

### Changed

- **Background work is now capped at 2s by default** (`DEFAULT_BACKGROUND_WORK_TIMEOUT_MS`),
  where omitting the option previously meant an unbounded pre-response wait. At viewer-request
  that was a viewer-facing hazard: the trigger fires on every request and Lambda@Edge kills the
  invocation at 5s, past which CloudFront serves a 502 — so a hung ingest turned an analytics
  hiccup into an error page, which is what the fail-open design elsewhere exists to avoid. Pass
  `Infinity` for the old unbounded behavior; an invalid value falls back to the default rather
  than to the riskiest mode.
- **Emit results report the relay's verdict, not just its status.** The relay answers 200 even
  for events it discards, so a status check alone reported those as delivered. The response body
  is now consumed — which also releases the connection — and the accepted verdict, request id
  and duration are surfaced. Emit logging stays behind the debug flag.

### Fixed

- **A failed status challenge names both audiences.** `jose` reports which claim was rejected but
  not the values that disagree, so an `aud` mismatch — the usual self-report failure, caused by a
  stored `base_url` diverging from the origin the edge computes — could not be told apart from
  other rejections without decoding the token by hand.

## [2.3.0] — 2026-08-18

### Added

- **Schema v3 capture: `client_ip_source`, `status_code`, `status_source`.** Events now record
  where the client address came from and what HTTP status the client actually received.
  `client_ip_source` (`cdn_declared` / `connection` / `absent`) captures provenance rather than
  a verdict — only whoever resolved an address can say where it came from, so a caller that
  supplies its own and declares no source leaves the column null instead of having the SDK
  guess. `status_code` is the status finally served, and `status_source`
  (`observed` / `origin_error` / `unobserved`) says why it holds what it holds, so a null can be
  read rather than merely noticed: an origin that failed is a fact about the request, not a gap
  in capture.
- **Opt-in deferred analytics (`deferAnalytics`).** Every `emit()` previously fired inside
  `handleRequest`, which returns before the wrapper fetches origin — so on the ALLOW path the
  status was not yet known. Callers may now ask the SDK to hold the event until they report the
  response via `result.reportResponse(status, source)`. It is a request, not a command: the SDK
  defers only when an `ExecutionContext` is present to keep the runtime alive for the emit, and
  otherwise emits eagerly as `unobserved` — delivery beats status, and the event says which.
  The Cloudflare and Fastly wrappers opt in and report from a `finally`. A blocked request
  already knows its own status, so it is never held.

### Fixed

- **The reported status is now the one the client actually received.** The CDN wrappers reported
  the origin status from a boundary that the fail-open retry in `cloudflareHandleRequests` /
  `fastlyHandleRequests` sat outside of, so a transient origin failure that the retry then
  served as a 200 was recorded as `origin_error` with a null status. The retry moved inside the
  reporting boundary; `origin_error` now means no response reached the client at all.

## [2.2.4] — 2026-07-20

### Added

- **RSL `robots.txt` license discovery in the customer SDK.** When a merchant does not
  self-host `/license.xml` at its origin (returns non-ok), `obtainLicenseToken` now falls
  back to the RSL discovery pointer: it fetches `${origin}/robots.txt`, follows the
  `License:` directives, and resolves the referenced `license.xml`. This makes token
  acquisition work for passive merchants that reference an API-hosted license via
  `robots.txt` instead of serving one at their origin. The origin-served path is unchanged
  — self-hosting merchants see no extra request.
- **Supertab-preferred provider selection.** When a merchant advertises multiple licensing
  providers (e.g. an attribution license plus a Supertab one), selection prefers the block
  whose token `server` host matches the configured Supertab base (`setBaseUrl`, default
  `https://api-connect.supertab.co`), falling back to another provider only when none match.
  The same selection is shared by discovery and minting, so a token is only ever requested
  from the provider that was actually selected.

### Security

- Discovered `License:` URLs are restricted to `http(s)` schemes, so an inline `data:` /
  `file:` reference in a merchant's `robots.txt` cannot be fetched.

## [2.2.3] — 2026-07-20

### Changed

- **Status probe hardening (parity fixes surfaced by the Python SDK).**
  - The status challenge now requires both `exp` and `iat`; a signed challenge without an
    expiry is no longer accepted (previously replayable indefinitely under jose v6).
  - The status probe at `/.well-known/supertab/status` is only answered for `GET`; other
    methods flow through to normal handling / origin instead of being intercepted.
  - The `/status` self-report's `eventReporting` now reflects the *effective* analytics
    state (enabled flag OR an injected custom transport), not just the raw flag.
  - The status probe matches the `Bearer` auth scheme case-insensitively per RFC 9110.

## [2.2.2] — 2026-07-14

### Added

- **`analyticsBaseUrl` config option, plus `SupertabConnect.setAnalyticsBaseUrl()` /
  `getAnalyticsBaseUrl()`.** Points the analytics ingest relay at a specific host,
  independent of `setBaseUrl` (which stays the base for token acquisition / JWKS /
  verification). Mirrors the existing `baseUrl` pattern.

### Changed

- **Analytics now defaults to the dedicated ingest service
  (`https://ingest-connect.supertab.co`)** rather than the API host. Only affects
  deployments with `analyticsEnabled: true`; the `/ingest/events` path and payload are
  unchanged — traffic just moves to the standalone service. Non-prod / local setups
  should call `setAnalyticsBaseUrl()` (as the demos now do) to avoid emitting to prod.

## [2.2.1] — 2026-07-13

### Added

- **`component` identity in the `/.well-known/supertab/status` payload.** The
  self-report body now includes `component: { kind: "ts-sdk", version }` so
  the backend can resolve the correct version-update registry per
  integration. Additive, backward-compatible.

### Removed

- **`sdkVersion` from the `/status` payload.** Redundant with
  `component.version` for the TS SDK (identical value). The backend reads
  `component`; the legacy `sdkVersion`-only shim still covers already-deployed
  2.1.0 builds.

## [2.2.0] — 2026-07-09

> Fixes wrong/polluted capture-v2 signals on Fastly service-chain deployments
> (e.g. a VCL service fronting Compute), where `event.client.*` is the upstream
> Fastly hop rather than the viewer. **Breaking**: `fastlyHandleRequests` now
> takes the `FetchEvent`.

### Changed

- **`fastlyHandleRequests(event, ...)` now takes the Fastly `FetchEvent`** (was
  `event.request`), and the `clientIp` / `requestCountry` / `requestAsn` handler
  options are removed — the SDK sources these internally. **Breaking.**

### Fixed

- **Viewer IP/geo/ASN on the Fastly service chain.** The SDK now reads the real
  client from the `Fastly-Client-IP` header (preserved across Fastly hops) and
  derives country/ASN via `fastly:geolocation`, falling back to `event.client.*`
  on non-chained deployments. Previously chained rows recorded the Fastly hop
  (`request_asn` = Fastly's AS, `client_ip` = a Fastly range, `request_country`
  = the POP). JA3 is null on the chained path (the hop's TLS is not the viewer's).
- **`header_names` pollution.** The strip-list now covers portable proxy
  artifacts (`cdn-loop`, `x-varnish`, `via`, `surrogate-key`, `surrogate-control`).
  Deployment-specific injected headers must still be stripped at the edge.

## [2.1.0] — 2026-07-06

> Relay-based analytics, richer edge signals, a self-report status endpoint, and
> Fastly native logging, on top of 2.0.2. **Includes breaking API changes**
> (see Migration) despite the minor version. Analytics is off by default and
> fail-open; classification stays query-time in the warehouse — the SDK emits
> raw signals only.

### Added

- **Relay analytics.** One analytics event per request to the Supertab Connect
  relay at `{baseUrl}/ingest/events`, authenticated with the merchant `apiKey`
  (`Authorization: Bearer <apiKey>`); the backend derives merchant identity, so
  no merchant identifier is sent in the payload. Off by default — enable with
  `analyticsEnabled: true` on `SupertabConnectConfig` or the Cloudflare/Fastly
  handlers. Wired for Cloudflare and Fastly (Fastly is the primary edge target);
  CloudFront does not emit analytics.
- **Capture-v2 signals (`schema_version: 2`).** Events now carry richer
  spoof-detection signals, all fail-open:
  - Portable header signals (every CDN): `sec_fetch_*`, `sec_ch_ua*`, `accept`,
    `accept_language`, `host`, `has_cookies` (presence only, never the value),
    and `header_names` (lowercased, deduped, sorted; `cf-*` / `x-forwarded-*` /
    `x-real-ip` stripped).
  - Query-derived signals computed at the edge: `query_length`,
    `query_param_count`, `query_suspicious`. The raw query string is never stored.
  - Cloudflare `request.cf` plumbing: `accept_encoding` (`cf.clientAcceptEncoding`,
    not the rewritten header), `http_protocol`, `tls_version`, `tls_cipher`,
    `tls_client_hello_length` (parsed string→int), `tls_client_extensions_sha1`,
    `as_organization`, `client_tcp_rtt`, `cdn_verified_bot_category`,
    `request_priority`; `tls_fingerprint_ja4` defined but null until a zone
    reaches Enterprise.
  - Fastly maps its header-exposed signals (`accept_encoding`, JA4); the rest null.
  - `accept`, `sec_ch_ua`, and `as_organization` truncated to 512 chars at the edge.
- **Self-report status endpoint.** The SDK serves `GET /.well-known/supertab/status`.
  A request with a valid backend-minted ES256 challenge (`Authorization: Bearer`,
  `purpose: "status-probe"`, `aud` = the request origin, ~60s expiry) gets the
  SDK's live config back — `{ runtime, sdkVersion, enforcement, eventReporting }`;
  anything else gets a minimal `{ "supertab": true }` 404. Both set
  `Cache-Control: no-store`. It short-circuits at the top of `handleRequest`,
  before token verification, bot detection, and analytics, so a probe never looks
  like traffic or emits an event. Challenge verification reuses the platform JWKS
  the SDK already fetches for license tokens. Served across all three runtimes via
  a new `HandlerAction.RESPOND`.
- **Fastly native logging transport (`FastlyLogTransport`).** Deliver analytics
  through a named Fastly real-time logging endpoint (`fastly:logger` → S3 →
  Tinybird) instead of the HTTP relay, keeping the per-request event firehose off
  the backend. Enable by passing `logEndpoint` + `merchantSystemUrn` to
  `fastlyHandleRequests`; without `logEndpoint`, Fastly analytics falls back to
  the HTTP relay. Cloudflare/CloudFront unaffected.
- **Fastly Compute client IP & geo.** `FastlyHandlerOptions` accepts `clientIp`,
  `requestCountry`, and `requestAsn` — on Compute these live on the `FetchEvent`
  (`event.client.*`), not request headers, so without them analytics rows had an
  empty `client_ip` and null geo. Pass them from `event.client`; VCL services fall
  back to headers and are unaffected.
- **Token-outcome / final-action analytics.** Events record a `tokenOutcome`
  (`absent` · `malformed` · `not_validated` · `valid`) and `finalAction`
  (`allow` · `block` · `observe`), including a `not_validated`/`allow` row for
  `DISABLED` mode.
- **New public API:** `EnforcementMode.OBSERVE` / `ENFORCE`, `HandlerAction.RESPOND`,
  `SDK_VERSION`, `selectFastlyAnalyticsTransport`, and the `AnalyticsEvent` /
  `AnalyticsTransport` types.

### Changed (BREAKING)

- `EnforcementMode` renamed: `SOFT` → `OBSERVE`, `STRICT` → `ENFORCE` — both the
  enum keys **and** their string values (`"soft"` → `"observe"`, `"strict"` →
  `"enforce"`).
- `handleRequest`'s second argument is now a `HandleRequestContext` object,
  previously a bare `ExecutionContext`.
- The default `enforcement` is now `OBSERVE` (the renamed former default `SOFT`) —
  a rename, not a behavior change.

### Fixed

- **Silent Fastly transport fallback.** Passing `logEndpoint` / `merchantSystemUrn`
  to the `SupertabConnect` constructor was silently ignored (those belong on
  `fastlyHandleRequests`). The constructor now warns, and
  `selectFastlyAnalyticsTransport` is exported so JS consumers can wire the Fastly
  transport manually.
- `source_cdn` may now be `null` in analytics/request contexts rather than being
  forced to a value.

### Migration from 2.0.x

1. **Rename enforcement modes** — keys and string values both changed:
   ```ts
   // Before (2.0.x)          →   // After (2.1.0)
   EnforcementMode.STRICT     →   EnforcementMode.ENFORCE   // "strict" → "enforce" (blocking)
   EnforcementMode.SOFT       →   EnforcementMode.OBSERVE   // "soft"   → "observe" (observe-only)
   ```
   Update any config that sets enforcement from a raw string too. Default behavior
   is unchanged (still observe-only) — only the name changed.

2. **`handleRequest` second argument.** This is the generic integration path — a
   plain server, self-hosted, or any CDN other than the three with built-in
   wrappers (Cloudflare/Fastly/CloudFront handle it for you). If you passed an
   `ExecutionContext` positionally, wrap it:
   ```ts
   // Before
   sdk.handleRequest(request, ctx);
   // After — the ExecutionContext moves inside a context object
   sdk.handleRequest(request, { ctx });
   ```
   If you passed no second argument, nothing changes. You can now also pass
   `clientIp` / `requestCountry` / `requestAsn` / `sourceCdn` / `cdnSignals` in
   that object to populate analytics the SDK can't derive on its own off a
   non-CDN runtime.

### Notes

- **Fail-open:** analytics can never block, slow, or alter request handling —
  emission is fire-and-forget and all errors are swallowed.
- Analytics is off by default; enabling it requires no extra credentials (reuses
  the merchant `apiKey`). The billing `/events` path is fully isolated — analytics
  only ever hits `/ingest/events`.
- **CloudFront** performs verification/enforcement only and emits no analytics.
