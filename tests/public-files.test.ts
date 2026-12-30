import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SupertabConnect, HandlerAction, EnforcementMode, LicenseTokenInvalidReason } from "../src/index";
import { AnalyticsEvent, AnalyticsTransport } from "../src/analytics/types";
import * as license from "../src/license";
import { handleCloudflareRequest, handleCloudfrontRequest, handleFastlyRequest } from "../src/cdn";
import { CloudFrontRequestEvent } from "../src/types";

class RecordingTransport implements AnalyticsTransport {
  public events: AnalyticsEvent[] = [];
  emit(event: AnalyticsEvent): void {
    this.events.push(event);
  }
}

const PUBLIC_PATHS = ["/robots.txt", "/license.xml"];
const MODES = [EnforcementMode.ENFORCE, EnforcementMode.OBSERVE, EnforcementMode.DISABLED];

function setup(enforcement: EnforcementMode = EnforcementMode.ENFORCE) {
  const transport = new RecordingTransport();
  // Counts every request as a bot, so the outcome never rests on the detector's heuristics.
  const botDetector = vi.fn(() => true);
  const sdk = new SupertabConnect({
    apiKey: "merchant-key",
    enforcement,
    botDetector,
    analyticsTransport: transport,
  });
  return { sdk, transport, botDetector };
}

function request(url: string, init: { method?: string; token?: string } = {}): Request {
  const headers: Record<string, string> = { "User-Agent": "SupertabBot/1.0" };
  if (init.token !== undefined) headers.Authorization = `License ${init.token}`;
  return new Request(url, { method: init.method ?? "GET", headers });
}

describe("handleRequest: robots.txt and license.xml are always readable", () => {
  let verifySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    SupertabConnect.resetInstance();
    // Any verification that does run rejects, so an ALLOW can only mean it was skipped.
    verifySpy = vi.spyOn(license, "verifyAndRecordEvent").mockResolvedValue({
      valid: false,
      reason: LicenseTokenInvalidReason.EXPIRED,
      error: "expired",
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    SupertabConnect.resetInstance();
  });

  for (const path of PUBLIC_PATHS) {
    for (const method of ["GET", "HEAD"]) {
      for (const mode of MODES) {
        it(`allows a bot without a token: ${method} ${path} in ${mode} mode`, async () => {
          const { sdk, transport, botDetector } = setup(mode);

          const result = await sdk.handleRequest(request(`https://example.com${path}`, { method }));

          // A bare allow: no block, and no RSL signal headers even in observe mode.
          expect(result).toEqual({ action: HandlerAction.ALLOW });
          expect(botDetector).not.toHaveBeenCalled();

          // Analytics still records the request, as an allowed one.
          expect(transport.events).toHaveLength(1);
          expect(transport.events[0]).toMatchObject({
            path,
            method,
            has_token: false,
            token_outcome: "absent",
            final_action: "allow",
            enforcement_mode: mode,
          });
        });
      }
    }

    it(`ignores the query string: GET ${path}?v=1`, async () => {
      const { sdk } = setup();
      const result = await sdk.handleRequest(request(`https://example.com${path}?v=1`));
      expect(result.action).toBe(HandlerAction.ALLOW);
    });

    // Whatever the Authorization header carries, these reads are a bare allow: the token is
    // not verified, so no verification call, no usage event and no billing.
    const AUTH_CASES: { name: string; header: string; verifies: object; hasToken: boolean; tokenOutcome: string }[] = [
      { name: "a valid token", header: "License valid-token", verifies: { valid: true }, hasToken: true, tokenOutcome: "not_validated" },
      {
        name: "an invalid token",
        header: "License bad-token",
        verifies: { valid: false, reason: LicenseTokenInvalidReason.SIGNATURE_VERIFICATION_FAILED, error: "bad signature" },
        hasToken: true,
        tokenOutcome: "not_validated",
      },
      {
        name: "an expired token",
        header: "License expired-token",
        verifies: { valid: false, reason: LicenseTokenInvalidReason.EXPIRED, error: "expired" },
        hasToken: true,
        tokenOutcome: "not_validated",
      },
      {
        name: "a token issued for another path",
        header: "License other-path-token",
        verifies: { valid: false, reason: LicenseTokenInvalidReason.INVALID_AUDIENCE, error: "wrong audience" },
        hasToken: true,
        tokenOutcome: "not_validated",
      },
      // The Fetch Headers class trims the trailing space, so this is no license token at all.
      { name: "an empty License header", header: "License ", verifies: { valid: true }, hasToken: false, tokenOutcome: "absent" },
      { name: "another auth scheme", header: "Bearer some-token", verifies: { valid: true }, hasToken: false, tokenOutcome: "absent" },
    ];
    for (const auth of AUTH_CASES) {
      for (const method of ["GET", "HEAD"]) {
        for (const mode of MODES) {
          it(`allows ${auth.name} unverified: ${method} ${path} in ${mode} mode`, async () => {
            verifySpy.mockResolvedValue(auth.verifies as never);
            const fetchSpy = vi.spyOn(globalThis, "fetch");
            const { sdk, transport, botDetector } = setup(mode);
            const req = new Request(`https://example.com${path}`, {
              method,
              headers: { "User-Agent": "SupertabBot/1.0", Authorization: auth.header },
            });

            const result = await sdk.handleRequest(req);

            expect(result).toEqual({ action: HandlerAction.ALLOW });
            expect(verifySpy).not.toHaveBeenCalled();
            expect(botDetector).not.toHaveBeenCalled();
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(transport.events).toHaveLength(1);
            expect(transport.events[0]).toMatchObject({
              path,
              method,
              has_token: auth.hasToken,
              token_outcome: auth.tokenOutcome,
              final_action: "allow",
              enforcement_mode: mode,
            });
          });
        }
      }
    }

    it(`still verifies a token when context.forwardedPath does not match: GET ${path}`, async () => {
      const { sdk, transport } = setup();

      const result = await sdk.handleRequest(request(`https://example.com${path}`, { token: "any-token" }), {
        forwardedPath: "/article",
      });

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(result.action).toBe(HandlerAction.BLOCK);
      expect(transport.events[0]).toMatchObject({ has_token: true, token_outcome: "expired", final_action: "block" });
    });

    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      it(`still blocks a bot without a token: ${method} ${path}`, async () => {
        const { sdk, transport } = setup();
        const result = await sdk.handleRequest(request(`https://example.com${path}`, { method }));
        expect(result.action).toBe(HandlerAction.BLOCK);
        expect(transport.events[0]).toMatchObject({ final_action: "block", token_outcome: "absent" });
      });
    }

    it(`still verifies a token on other methods: POST ${path}`, async () => {
      const { sdk } = setup();
      const result = await sdk.handleRequest(
        request(`https://example.com${path}`, { method: "POST", token: "any-token" })
      );
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(result.action).toBe(HandlerAction.BLOCK);
    });
  }

  // Only the exact, case-sensitive path at the site root counts.
  const NOT_PUBLIC = [
    "/",
    "/article",
    "/blog/robots.txt",
    "/blog/license.xml",
    "/robots.txt/",
    "/license.xml/",
    "/Robots.txt",
    "/ROBOTS.TXT",
    "/License.xml",
    "/robots.txt.bak",
    "/license.xml.gz",
    "/xrobots.txt",
    "//robots.txt",
    "/robots%2Etxt",
    "/article?next=/robots.txt",
    "/article?file=/license.xml",
  ];
  for (const path of NOT_PUBLIC) {
    it(`still blocks a bot without a token on ${path}`, async () => {
      const { sdk, transport } = setup();

      const result = await sdk.handleRequest(request(`https://example.com${path}`));

      expect(result.action).toBe(HandlerAction.BLOCK);
      if (result.action === HandlerAction.BLOCK) expect(result.status).toBe(401);
      expect(transport.events).toHaveLength(1);
      expect(transport.events[0].final_action).toBe("block");
    });
  }

  // A Request's URL is already normalised by the Request constructor, so dot segments
  // (plain or percent-encoded) that resolve to a public file count as that file.
  const NORMALISED_TO_PUBLIC = [
    "/static/../robots.txt",
    "/%2e%2e/robots.txt",
    "/a/%2E%2E/robots.txt",
    "/static/.%2e/license.xml",
    "/./license.xml",
  ];
  for (const path of NORMALISED_TO_PUBLIC) {
    it(`allows a direct caller's Request for ${path}, whose URL is already normalised`, async () => {
      const { sdk } = setup();
      const req = request(`https://example.com${path}`);
      expect(PUBLIC_PATHS).toContain(new URL(req.url).pathname);
      const result = await sdk.handleRequest(req);
      expect(result).toEqual({ action: HandlerAction.ALLOW });
    });
  }

  it("blocks when context.forwardedPath is not exactly a public file, whatever the URL says", async () => {
    const { sdk, transport } = setup();
    for (const forwardedPath of ["/article", "/static/../robots.txt", "/%2e%2e/robots.txt"]) {
      const result = await sdk.handleRequest(request("https://example.com/robots.txt"), { forwardedPath });
      expect(result.action).toBe(HandlerAction.BLOCK);
    }
    expect(transport.events.map((e) => e.final_action)).toEqual(["block", "block", "block"]);
  });

  it("blocks when the URL is not a public file, whatever context.forwardedPath says", async () => {
    const { sdk } = setup();
    const result = await sdk.handleRequest(request("https://example.com/article"), {
      forwardedPath: "/robots.txt",
    });
    expect(result.action).toBe(HandlerAction.BLOCK);
  });

  // The URL and context.forwardedPath must name the same public file: each being one of the
  // two is not enough, so the request is handled as any other.
  const MISMATCHED = [
    { url: "/robots.txt", forwardedPath: "/license.xml" },
    { url: "/license.xml", forwardedPath: "/robots.txt" },
  ];
  for (const { url, forwardedPath } of MISMATCHED) {
    it(`blocks a bot without a token when the URL is ${url} but context.forwardedPath is ${forwardedPath}`, async () => {
      const { sdk, transport, botDetector } = setup();

      const result = await sdk.handleRequest(request(`https://example.com${url}`), { forwardedPath });

      expect(result.action).toBe(HandlerAction.BLOCK);
      if (result.action === HandlerAction.BLOCK) expect(result.status).toBe(401);
      expect(botDetector).toHaveBeenCalledTimes(1);
      expect(verifySpy).not.toHaveBeenCalled();
      expect(transport.events).toHaveLength(1);
      expect(transport.events[0]).toMatchObject({ has_token: false, token_outcome: "absent", final_action: "block" });
    });

    it(`verifies a token when the URL is ${url} but context.forwardedPath is ${forwardedPath}`, async () => {
      const { sdk, transport } = setup();

      const result = await sdk.handleRequest(request(`https://example.com${url}`, { token: "any-token" }), {
        forwardedPath,
      });

      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(result.action).toBe(HandlerAction.BLOCK);
      if (result.action === HandlerAction.BLOCK) expect(result.status).toBe(401);
      expect(transport.events).toHaveLength(1);
      expect(transport.events[0]).toMatchObject({ has_token: true, token_outcome: "expired", final_action: "block" });
    });
  }

  it("still blocks an invalid token on other paths", async () => {
    const { sdk } = setup();
    const result = await sdk.handleRequest(request("https://example.com/article", { token: "any-token" }));
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(result.action).toBe(HandlerAction.BLOCK);
  });
});

// The CDN adapters check one request and forward another: Fastly and CloudFront build the
// checked URL from X-Original-Request-URL when present, and CloudFront forwards its raw URI.
// The exemption must follow the request the origin actually receives, byte for byte.
describe("CDN adapters: the exemption follows the forwarded request", () => {
  // Raw paths no adapter may exempt, though each resolves to a public file once normalised.
  const RAW_DOT_SEGMENTS = [
    "/static/../robots.txt",
    "/%2e%2e/robots.txt",
    "/a/%2E%2E/robots.txt",
    "/static/.%2e/license.xml",
    "/./license.xml",
  ];

  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let verifySpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    SupertabConnect.resetInstance();
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("origin", { status: 200 }));
    // Any verification that does run rejects, so an ALLOW can only mean it was skipped.
    verifySpy = vi.spyOn(license, "verifyAndRecordEvent").mockResolvedValue({
      valid: false,
      reason: LicenseTokenInvalidReason.INVALID_AUDIENCE,
      error: "wrong audience",
    } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    SupertabConnect.resetInstance();
  });

  // A Request-like object whose url keeps dot segments, as a runtime may hand it over;
  // Node's Request would normalise them away.
  function rawRequest(url: string, headers: Record<string, string> = {}): Request {
    return {
      url,
      method: "GET",
      headers: new Headers({ "User-Agent": "SupertabBot/1.0", ...headers }),
    } as unknown as Request;
  }

  describe("Fastly", () => {
    it("blocks when the header says /robots.txt but /article is forwarded", async () => {
      const { sdk } = setup();
      const req = request("https://example.com/article");
      req.headers.set("X-Original-Request-URL", "https://example.com/robots.txt");

      const response = await handleFastlyRequest(sdk, req, "origin", undefined, undefined, undefined, true);

      expect(response.status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("blocks when the header says /article but /robots.txt is forwarded", async () => {
      const { sdk } = setup();
      const req = request("https://example.com/robots.txt");
      req.headers.set("X-Original-Request-URL", "https://example.com/article");

      const response = await handleFastlyRequest(sdk, req, "origin", undefined, undefined, undefined, true);

      expect(response.status).toBe(401);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("forwards /robots.txt with a token for another path, unverified", async () => {
      const { sdk, transport } = setup();
      const req = request("https://example.com/robots.txt", { token: "other-path-token" });

      const response = await handleFastlyRequest(sdk, req, "origin");

      expect(response.status).toBe(200);
      expect(verifySpy).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(transport.events[0]).toMatchObject({ has_token: true, token_outcome: "not_validated", final_action: "allow" });
    });

    it("verifies a token when the header says /robots.txt but /article is forwarded", async () => {
      const { sdk } = setup();
      const req = request("https://example.com/article", { token: "other-path-token" });
      req.headers.set("X-Original-Request-URL", "https://example.com/robots.txt");

      const response = await handleFastlyRequest(sdk, req, "origin", undefined, undefined, undefined, true);

      expect(verifySpy).toHaveBeenCalledTimes(1);
      // An audience mismatch blocks with 403.
      expect(response.status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("allows when the header and the forwarded request agree on /license.xml", async () => {
      const { sdk } = setup();
      const req = request("https://example.com/license.xml?v=1");
      req.headers.set("X-Original-Request-URL", "https://example.com/license.xml");

      const response = await handleFastlyRequest(sdk, req, "origin", undefined, undefined, undefined, true);

      expect(response.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("blocks a forwarded URL whose query merely contains /robots.txt", async () => {
      const { sdk } = setup();
      const req = rawRequest("https://example.com?next=/robots.txt", {
        "X-Original-Request-URL": "https://example.com/robots.txt",
      });

      const response = await handleFastlyRequest(sdk, req, "origin", undefined, undefined, undefined, true);

      expect(response.status).toBe(401);
    });

    for (const path of RAW_DOT_SEGMENTS) {
      it(`blocks a forwarded raw path ${path}`, async () => {
        const { sdk } = setup();

        const response = await handleFastlyRequest(sdk, rawRequest(`https://example.com${path}`), "origin");

        expect(response.status).toBe(401);
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    }
  });

  describe("CloudFront", () => {
    function event(uri: string, originalUrl?: string, token?: string): CloudFrontRequestEvent {
      const headers: Record<string, { key?: string; value: string }[]> = {
        host: [{ key: "Host", value: "example.com" }],
        "user-agent": [{ key: "User-Agent", value: "SupertabBot/1.0" }],
      };
      if (originalUrl) headers["x-original-request-url"] = [{ key: "X-Original-Request-URL", value: originalUrl }];
      if (token !== undefined) headers.authorization = [{ key: "Authorization", value: `License ${token}` }];
      return {
        Records: [{ cf: { config: { requestId: "req-1" }, request: { uri, method: "GET", querystring: "", headers } } }],
      } as unknown as CloudFrontRequestEvent;
    }

    it("blocks when the header says /robots.txt but /article is forwarded", async () => {
      const { sdk } = setup();
      const result: any = await handleCloudfrontRequest(sdk, event("/article", "example.com/robots.txt"));
      expect(result.status).toBe("401");
    });

    it("blocks when the header says /article but /robots.txt is forwarded", async () => {
      const { sdk } = setup();
      const result: any = await handleCloudfrontRequest(sdk, event("/robots.txt", "example.com/article"));
      expect(result.status).toBe("401");
    });

    it("forwards the request when the header and the URI agree on /robots.txt", async () => {
      const { sdk } = setup();
      const ev = event("/robots.txt", "example.com/robots.txt");
      const result = await handleCloudfrontRequest(sdk, ev);
      expect(result).toBe(ev.Records[0].cf.request);
    });

    it("forwards /robots.txt with a token for another path, unverified", async () => {
      const { sdk, transport } = setup();
      const ev = event("/robots.txt", undefined, "other-path-token");

      const result = await handleCloudfrontRequest(sdk, ev);

      expect(result).toBe(ev.Records[0].cf.request);
      expect(verifySpy).not.toHaveBeenCalled();
      expect(transport.events[0]).toMatchObject({ has_token: true, token_outcome: "not_validated", final_action: "allow" });
    });

    it("verifies a token when the header says /robots.txt but /article is forwarded", async () => {
      const { sdk } = setup();
      const result: any = await handleCloudfrontRequest(sdk, event("/article", "example.com/robots.txt", "other-path-token"));
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(result.status).toBe("403");
    });

    it("forwards /license.xml without the header (viewer-request)", async () => {
      const { sdk } = setup();
      const ev = event("/license.xml");
      const result = await handleCloudfrontRequest(sdk, ev);
      expect(result).toBe(ev.Records[0].cf.request);
    });

    for (const path of RAW_DOT_SEGMENTS) {
      it(`blocks a forwarded raw URI ${path}`, async () => {
        const { sdk } = setup();
        const result: any = await handleCloudfrontRequest(sdk, event(path));
        expect(result.status).toBe("401");
      });
    }
  });

  describe("Cloudflare", () => {
    const ctx = { waitUntil: () => {} };

    it("allows /robots.txt and forwards it", async () => {
      const { sdk } = setup();
      const response = await handleCloudflareRequest(sdk, request("https://example.com/robots.txt"), ctx);
      expect(response.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("forwards /license.xml with a token for another path, unverified", async () => {
      const { sdk, transport } = setup();
      const req = request("https://example.com/license.xml", { token: "other-path-token" });

      const response = await handleCloudflareRequest(sdk, req, ctx);

      expect(response.status).toBe(200);
      expect(verifySpy).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(transport.events[0]).toMatchObject({ has_token: true, token_outcome: "not_validated", final_action: "allow" });
    });

    it("verifies a token on a raw dot-segment path", async () => {
      const { sdk } = setup();
      const req = rawRequest("https://example.com/static/../robots.txt", { Authorization: "License other-path-token" });

      const response = await handleCloudflareRequest(sdk, req, ctx);

      expect(verifySpy).toHaveBeenCalledTimes(1);
      // An audience mismatch blocks with 403.
      expect(response.status).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    for (const path of RAW_DOT_SEGMENTS) {
      it(`blocks a request whose raw URL path is ${path}`, async () => {
        const { sdk } = setup();
        const response = await handleCloudflareRequest(sdk, rawRequest(`https://example.com${path}`), ctx);
        expect(response.status).toBe(401);
        expect(fetchSpy).not.toHaveBeenCalled();
      });
    }
  });
});
