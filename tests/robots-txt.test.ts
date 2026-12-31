import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { SupertabConnect, EnforcementMode } from "../src/index";
import type { CloudflareHandlerOptions } from "../src/index";

const URN = "urn:stc:merchant:system:abc";
const ROBOTS_URL = `https://api-connect.supertab.co/merchants/systems/${URN}/robots.txt`;
const SAVED = "User-agent: *\nDisallow: /private\n";

const saved = () => new Response(SAVED, { headers: { "Cache-Control": "public, max-age=60" } });

/** Answer the robots.txt URL with `robots`, and everything else as the origin. */
function stubFetch(robots: () => Response | Promise<Response> = saved) {
  const mock = vi.fn(async (input: string | Request, _init?: RequestInit) =>
    input === ROBOTS_URL ? robots() : new Response("origin")
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

beforeEach(() => SupertabConnect.resetInstance());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const handlers = {
  cloudflare: (request: Request, options?: CloudflareHandlerOptions) =>
    SupertabConnect.cloudflareHandleRequests(request, { MERCHANT_API_KEY: "test" }, { waitUntil: () => {} }, options),
  fastly: (request: Request, options?: CloudflareHandlerOptions) =>
    SupertabConnect.fastlyHandleRequests(
      { request, client: { address: "192.0.2.1", geo: null, tlsJA3MD5: null }, waitUntil: () => {} },
      "test", "origin", options
    ),
};

describe.each(["cloudflare", "fastly"] as const)("%s enableRobotsTxt", (cdn) => {
  const handle = handlers[cdn];
  const on = { enableRobotsTxt: true, merchantSystemUrn: URN } as const;
  const robotsRequest = (init?: RequestInit) => new Request("https://example.com/robots.txt", init);

  it("serves the saved robots.txt to a tokenless bot in enforce mode", async () => {
    const mock = stubFetch();

    const response = await handle(robotsRequest(), {
      ...on, enforcement: EnforcementMode.ENFORCE, botDetector: () => true,
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(await response.text()).toBe(SAVED);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("serves HEAD requests too", async () => {
    const mock = stubFetch();

    const response = await handle(robotsRequest({ method: "HEAD" }), on);

    expect(response.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["none is saved", () => new Response("nope", { status: 404 })],
    ["the API fails", () => new Response("down", { status: 503 })],
    ["the API is unreachable", () => { throw new Error("unreachable"); }],
  ])("serves the origin's file when %s", async (_, robots) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(robots);

    const response = await handle(robotsRequest(), on);

    expect(await response.text()).toBe("origin");
  });

  it("serves the origin's file when the API is slow", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    stubFetch(() => new Promise<Response>(() => {}));

    const pending = handle(robotsRequest(), on);
    await vi.advanceTimersByTimeAsync(2000);

    expect(await (await pending).text()).toBe("origin");
  });

  it("records the visit in analytics", async () => {
    const mock = stubFetch();

    await handle(robotsRequest(), { ...on, analyticsEnabled: true });

    const bodies = mock.mock.calls.map(([, init]) => init?.body).filter(Boolean);
    expect(bodies).toHaveLength(1);
    expect(String(bodies[0])).toContain("/robots.txt");
    expect(String(bodies[0])).toContain('"status_code":200');
  });

  it("blocks a tokenless bot's POST in enforce mode", async () => {
    const mock = stubFetch();

    const response = await handle(robotsRequest({ method: "POST" }), {
      ...on, enforcement: EnforcementMode.ENFORCE, botDetector: () => true,
    });

    expect(response.status).toBe(401);
    expect(mock).not.toHaveBeenCalled();
  });

  it.each(["/", "/robots.txt/", "/blog/robots.txt"])("forwards %s to the origin", async (path) => {
    const mock = stubFetch();

    const response = await handle(new Request(`https://example.com${path}`), on);

    expect(await response.text()).toBe("origin");
    expect(mock).not.toHaveBeenCalledWith(ROBOTS_URL, expect.anything());
  });

  it.each([undefined, { merchantSystemUrn: URN }, { enableRSL: true, merchantSystemUrn: URN } as const])(
    "leaves /robots.txt to the origin when off (%o)", async (options) => {
      const mock = stubFetch();

      const response = await handle(robotsRequest(), options);

      expect(await response.text()).toBe("origin");
      expect(mock).not.toHaveBeenCalledWith(ROBOTS_URL, expect.anything());
    }
  );
});
