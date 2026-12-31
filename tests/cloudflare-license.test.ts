import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { SupertabConnect, EnforcementMode, Env } from "../src/index";

const URN = "urn:stc:merchant:system:abc";
const LICENSE_URL = `https://api-connect.supertab.co/merchants/systems/${URN}/license.xml`;
const env: Env = { MERCHANT_API_KEY: "test" };
const ctx = { waitUntil: () => {} };

/** Answer the license URL with `license`, and everything else as the origin. */
function stubFetch(license: () => Response = () => new Response("<rsl />")) {
  const mock = vi.fn(async (input: string | Request) =>
    input === LICENSE_URL ? license() : new Response("origin")
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

beforeEach(() => SupertabConnect.resetInstance());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("cloudflareHandleRequests enableRSL", () => {
  const rsl = { enableRSL: true, merchantSystemUrn: URN } as const;

  it("serves the merchant's license at /license.xml", async () => {
    const mock = stubFetch();

    const response = await SupertabConnect.cloudflareHandleRequests(
      new Request("https://example.com/license.xml?v=1"), env, ctx, { ...rsl, enforcement: EnforcementMode.ENFORCE }
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/rsl+xml");
    expect(await response.text()).toBe("<rsl />");
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("serves HEAD requests too", async () => {
    stubFetch();

    const response = await SupertabConnect.cloudflareHandleRequests(
      new Request("https://example.com/license.xml", { method: "HEAD" }), env, ctx, rsl
    );

    expect(response.headers.get("Content-Type")).toBe("application/rsl+xml");
  });

  it.each(["POST", "PUT", "DELETE", "OPTIONS"])("blocks a tokenless bot's %s in enforce mode", async (method) => {
    const mock = stubFetch();
    const request = new Request("https://example.com/license.xml", { method });
    const options = { ...rsl, enforcement: EnforcementMode.ENFORCE, botDetector: () => true };

    const cloudflare = await SupertabConnect.cloudflareHandleRequests(request, env, ctx, options);
    const fastly = await SupertabConnect.fastlyHandleRequests(
      { request, client: { address: "192.0.2.1", geo: null, tlsJA3MD5: null }, waitUntil: () => {} },
      "test", "origin", options
    );

    expect([cloudflare.status, fastly.status]).toEqual([401, 401]);
    expect(mock).not.toHaveBeenCalled();
  });

  it("answers 404 when the API has no license, without asking the origin", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const mock = stubFetch(() => new Response("nope", { status: 404 }));

    const response = await SupertabConnect.cloudflareHandleRequests(
      new Request("https://example.com/license.xml"), env, ctx, rsl
    );

    expect(response.status).toBe(404);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it.each(["/", "/license.xml/", "/blog/license.xml"])("forwards %s to the origin", async (path) => {
    const mock = stubFetch();

    const response = await SupertabConnect.cloudflareHandleRequests(
      new Request(`https://example.com${path}`), env, ctx, rsl
    );

    expect(await response.text()).toBe("origin");
    expect(mock).not.toHaveBeenCalledWith(LICENSE_URL, expect.anything());
  });

  it.each([undefined, {}, { merchantSystemUrn: URN }])("leaves /license.xml to the origin when off (%o)", async (options) => {
    const mock = stubFetch();

    const response = await SupertabConnect.cloudflareHandleRequests(
      new Request("https://example.com/license.xml"), env, ctx, options
    );

    expect(await response.text()).toBe("origin");
    expect(mock).not.toHaveBeenCalledWith(LICENSE_URL, expect.anything());
  });
});
