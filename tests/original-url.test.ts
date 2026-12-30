import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { EnforcementMode, SupertabConnect } from "../src/index";
import * as jwks from "../src/jwks";

const ISSUER = "https://api-connect.supertab.co";
const HEADER = "x-original-request-url";

let privateKey: CryptoKey;
let jwk: Record<string, unknown>;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  privateKey = pair.privateKey as CryptoKey;
  jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256" };
});

function mint(audience: string): Promise<string> {
  return new SignJWT({ license_id: "lic" })
    .setProtectedHeader({ alg: "ES256", kid: "k1" })
    .setIssuer(ISSUER)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

let originUrls: string[];

beforeEach(() => {
  SupertabConnect.resetInstance();
  originUrls = [];
  vi.spyOn(jwks, "fetchPlatformJwks").mockResolvedValue({ keys: [jwk] } as never);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    // Only the forwarded viewer request is passed as a Request; SDK calls pass a string.
    if (input instanceof Request) originUrls.push(input.url);
    return new Response("ok", { status: 200 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  SupertabConnect.resetInstance();
});

const OTHER_RESOURCES = [
  { name: "another page", audience: "https://example.com/news", header: "https://example.com/news" },
  { name: "another site", audience: "https://other.example", header: "https://other.example/a" },
];

describe("Fastly", () => {
  async function send(url: string, audience: string, header?: string, behindVcl?: boolean): Promise<Response> {
    const headers = new Headers({ authorization: `License ${await mint(audience)}` });
    if (header) headers.set(HEADER, header);
    return SupertabConnect.fastlyHandleRequests(
      {
        request: new Request(url, { headers }),
        client: { address: "203.0.113.9", geo: null, tlsJA3MD5: null },
        waitUntil: () => {},
      },
      "stc_live_key",
      "origin",
      { enforcement: EnforcementMode.ENFORCE, ...(behindVcl === undefined ? {} : { behindVcl }) }
    );
  }

  for (const { name, audience, header } of OTHER_RESOURCES) {
    for (const behindVcl of [undefined, false]) {
      it(`checks the token against request.url for ${name} (behindVcl: ${behindVcl})`, async () => {
        const response = await send("https://example.com/premium", audience, header, behindVcl);

        expect(response.status).toBe(403);
        expect(originUrls).toEqual([]);
      });
    }
  }

  it("accepts a token for request.url whatever the header says", async () => {
    const response = await send("https://example.com/news", "https://example.com/news", "https://example.com/premium");

    expect(response.status).toBe(200);
    expect(originUrls).toEqual(["https://example.com/news"]);
  });

  it("checks the token against the header when behindVcl is set", async () => {
    const chained = "https://checker.edgecompute.app/news";

    const allowed = await send(chained, "https://example.com/news", "https://example.com/news", true);
    const blocked = await send(chained, "https://example.com/premium", "https://example.com/news", true);

    expect(allowed.status).toBe(200);
    expect(blocked.status).toBe(403);
    expect(originUrls).toEqual([chained]);
  });

  it("falls back to request.url when behindVcl is set but the header is missing", async () => {
    const response = await send("https://example.com/news", "https://example.com/news", undefined, true);

    expect(response.status).toBe(200);
  });
});

describe("CloudFront", () => {
  async function send(eventType: string, host: string, uri: string, audience: string, header: string): Promise<any> {
    const request = {
      uri,
      method: "GET",
      querystring: "",
      clientIp: "203.0.113.9",
      headers: {
        host: [{ key: "Host", value: host }],
        authorization: [{ key: "Authorization", value: `License ${await mint(audience)}` }],
        "x-license-auth": [{ key: "x-license-auth", value: "req-1" }],
        // The CloudFront Function writes this one without a scheme.
        [HEADER]: [{ key: HEADER, value: header.replace("https://", "") }],
      },
    };
    const event = { Records: [{ cf: { config: { requestId: "req-1", eventType }, request } }] };
    return SupertabConnect.cloudfrontHandleRequests(event as never, {
      apiKey: "stc_live_key",
      enforcement: EnforcementMode.ENFORCE,
    });
  }

  for (const { name, audience, header } of OTHER_RESOURCES) {
    it(`ignores the header at viewer-request for ${name}`, async () => {
      const result = await send("viewer-request", "example.com", "/premium", audience, header);

      expect(result.status).toBe("403");
    });
  }

  it("reads the header at origin-request, where host is the origin's", async () => {
    const page = "https://example.com/news";

    const allowed = await send("origin-request", "origin.internal", "/news", page, page);
    const blocked = await send("origin-request", "origin.internal", "/news", "https://example.com/premium", page);

    expect(allowed.uri).toBe("/news");
    expect(blocked.status).toBe("403");
  });
});

describe("Cloudflare", () => {
  it("ignores the header", async () => {
    const request = new Request("https://example.com/premium", {
      headers: {
        authorization: `License ${await mint("https://example.com/news")}`,
        [HEADER]: "https://example.com/news",
      },
    });

    const response = await SupertabConnect.cloudflareHandleRequests(
      request,
      { MERCHANT_API_KEY: "stc_live_key" } as never,
      { waitUntil: () => {} },
      { enforcement: EnforcementMode.ENFORCE }
    );

    expect(response.status).toBe(403);
    expect(originUrls).toEqual([]);
  });
});

describe("a header that is not a URL, on a bot request without a token", () => {
  const botDetector = () => true;

  it("is ignored on Fastly", async () => {
    const response = await SupertabConnect.fastlyHandleRequests(
      {
        request: new Request("https://example.com/premium", { headers: { [HEADER]: "not a url" } }),
        client: { address: "203.0.113.9", geo: null, tlsJA3MD5: null },
        waitUntil: () => {},
      },
      "stc_live_key",
      "origin",
      { enforcement: EnforcementMode.ENFORCE, botDetector }
    );

    expect(response.status).toBe(401);
    expect(originUrls).toEqual([]);
  });

  it("is ignored at CloudFront viewer-request", async () => {
    const request = {
      uri: "/premium",
      method: "GET",
      querystring: "",
      clientIp: "203.0.113.9",
      headers: {
        host: [{ key: "Host", value: "example.com" }],
        [HEADER]: [{ key: HEADER, value: "not a url" }],
      },
    };
    const event = { Records: [{ cf: { config: { requestId: "req-1", eventType: "viewer-request" }, request } }] };

    const result: any = await SupertabConnect.cloudfrontHandleRequests(event as never, {
      apiKey: "stc_live_key",
      enforcement: EnforcementMode.ENFORCE,
      botDetector,
    });

    expect(result.status).toBe("401");
  });
});
