import { describe, it, expect, vi, afterEach } from "vitest";
import {
  parseContentElements,
  findBestMatchingContent,
  parseRobotsLicenseDirectives,
  obtainLicenseToken,
  ContentBlock,
  UsageType,
} from "../src/customer";

const sampleXml = `
<rsl xmlns="https://rslstandard.org/rsl">
  <content url="http://127.0.0.1:7676/*" server="http://127.0.0.1:8787">
    <license type="application/vnd.readium.license.status.v1.0+json">
      <link rel="self" href="http://127.0.0.1:8787/license" />
    </license>
  </content>
  <content url="http://127.0.0.1:7676/article/*" server="http://127.0.0.1:8787">
    <license type="application/vnd.readium.license.status.v1.0+json">
      <link rel="self" href="http://127.0.0.1:8787/license" />
    </license>
  </content>
  <content url="http://127.0.0.1:7676/content" server="http://127.0.0.1:8787">
    <license type="application/vnd.readium.license.status.v1.0+json">
      <link rel="self" href="http://127.0.0.1:8787/license" />
    </license>
  </content>
</rsl>
`;

describe("parseContentElements", () => {
  it("parses multiple content blocks", () => {
    const blocks = parseContentElements(sampleXml);
    expect(blocks).toHaveLength(3);

    expect(blocks[0].urlPattern).toBe("http://127.0.0.1:7676/*");
    expect(blocks[0].server).toBe("http://127.0.0.1:8787");
    expect(blocks[0].licenseXml).toContain("<license");

    expect(blocks[1].urlPattern).toBe("http://127.0.0.1:7676/article/*");
    expect(blocks[1].server).toBe("http://127.0.0.1:8787");
    expect(blocks[1].licenseXml).toContain("<license");

    expect(blocks[2].urlPattern).toBe("http://127.0.0.1:7676/content");
    expect(blocks[2].server).toBe("http://127.0.0.1:8787");
    expect(blocks[2].licenseXml).toContain("<license");
  });

  it("skips content missing <license>", () => {
    const xml = `
      <content url="http://example.com/*" server="http://example.com">
        <p>No license here</p>
      </content>
    `;
    expect(parseContentElements(xml)).toEqual([]);
  });

  it("skips content missing url attribute", () => {
    const xml = `
      <content server="http://example.com">
        <license type="test"><link /></license>
      </content>
    `;
    expect(parseContentElements(xml)).toEqual([]);
  });

  it("keeps serverless content when license exists", () => {
    const xml = `
      <content url="http://example.com/*">
        <license type="test"><link /></license>
      </content>
    `;
    expect(parseContentElements(xml)).toEqual([
      {
        urlPattern: "http://example.com/*",
        server: undefined,
        licenseXml: '<license type="test"><link /></license>',
      },
    ]);
  });

  it("returns empty array for XML with no content elements", () => {
    const xml = `<root><other>stuff</other></root>`;
    expect(parseContentElements(xml)).toEqual([]);
  });
});

describe("findBestMatchingContent", () => {
  const blocks: ContentBlock[] = parseContentElements(sampleXml);

  it("exact path match wins", () => {
    const result = findBestMatchingContent(
      blocks,
      "http://127.0.0.1:7676/article/"
    );
    expect(result).not.toBeNull();
  });

  it("more-specific wildcard wins", () => {
    const result = findBestMatchingContent(
      blocks,
      "http://127.0.0.1:7676/article/foo"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("http://127.0.0.1:7676/article/*");
  });

  it("falls back to broader wildcard", () => {
    const result = findBestMatchingContent(
      blocks,
      "http://127.0.0.1:7676/other"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("http://127.0.0.1:7676/*");
  });

  it("no match for different host", () => {
    const result = findBestMatchingContent(
      blocks,
      "http://other-host:7676/article/foo"
    );
    expect(result).toBeNull();
  });

  it("prefix match without wildcard", () => {
    const result = findBestMatchingContent(
      blocks,
      "http://127.0.0.1:7676/content/article"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("http://127.0.0.1:7676/content");
  });

  it("does not match non-segment prefix (falls back to catch-all)", () => {
    const result = findBestMatchingContent(
      blocks,
      "http://127.0.0.1:7676/content-other"
    );
    // /content pattern should NOT match /content-other, but /* catch-all does
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("http://127.0.0.1:7676/*");
  });
  
  it("mid-path wildcard is more specific than bare prefix", () => {
    const blocksWithMidWildcard: ContentBlock[] = [
      ...blocks,
      {
        urlPattern: "http://127.0.0.1:7676/content/*/article",
        server: "http://127.0.0.1:8787",
        licenseXml: "<license/>",
      },
    ];
    const result = findBestMatchingContent(
      blocksWithMidWildcard,
      "http://127.0.0.1:7676/content/news/article"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("http://127.0.0.1:7676/content/*/article");
  });

  it("matches path-only pattern (no host)", () => {
    const pathBlocks: ContentBlock[] = [
      { urlPattern: "/article/*", server: "http://127.0.0.1:8787", licenseXml: "<license/>" },
    ];
    const result = findBestMatchingContent(
      pathBlocks,
      "http://127.0.0.1:7676/article/foo"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("/article/*");
  });

  it("exact path-only match wins over wildcard", () => {
    const pathBlocks: ContentBlock[] = [
      { urlPattern: "/*", server: "http://127.0.0.1:8787", licenseXml: "<license/>" },
      { urlPattern: "/article/foo", server: "http://127.0.0.1:8787", licenseXml: "<license/>" },
    ];
    const result = findBestMatchingContent(
      pathBlocks,
      "http://127.0.0.1:7676/article/foo"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("/article/foo");
  });

  it("path-only patterns match any host", () => {
    const pathBlocks: ContentBlock[] = [
      { urlPattern: "/article/*", server: "http://127.0.0.1:8787", licenseXml: "<license/>" },
    ];
    const result = findBestMatchingContent(
      pathBlocks,
      "http://totally-different-host.com/article/foo"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("/article/*");
  });

  it("mixes full-URL and path-only blocks", () => {
    const mixedBlocks: ContentBlock[] = [
      { urlPattern: "http://127.0.0.1:7676/*", server: "http://127.0.0.1:8787", licenseXml: "<license/>" },
      { urlPattern: "/article/*", server: "http://127.0.0.1:8787", licenseXml: "<license/>" },
    ];
    const result = findBestMatchingContent(
      mixedBlocks,
      "http://127.0.0.1:7676/article/foo"
    );
    expect(result).not.toBeNull();
    // /article/* is more specific than /*
    expect(result!.urlPattern).toBe("/article/*");
  });

  it("skips invalid URL patterns gracefully", () => {
    const blocksWithBad: ContentBlock[] = [
      { urlPattern: "not-a-valid-url", server: "http://x", licenseXml: "<license/>" },
      ...blocks,
    ];
    const result = findBestMatchingContent(
      blocksWithBad,
      "http://127.0.0.1:7676/article/foo"
    );
    expect(result).not.toBeNull();
    expect(result!.urlPattern).toBe("http://127.0.0.1:7676/article/*");
  });
});

// ---------------------------------------------------------------------------
// obtainLicenseToken caching
// ---------------------------------------------------------------------------
// Each test uses a unique origin/clientId so module-level caches don't bleed
// between tests without needing module resets.

// A merchant's token server on the default Supertab Connect API base.
const CONNECT = "https://api-connect.supertab.co";
const CONNECT_SERVER = `${CONNECT}/urn:sys:1`;

describe("obtainLicenseToken caching", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  /** Minimal license.xml with one <content> entry per supplied pattern. */
  function makeLicenseXml(
    entries: Array<{ url: string; server?: string }>
  ): string {
    return `<rsl>${entries
      .map(
        ({ url, server = CONNECT_SERVER }) =>
          `<content url="${url}" server="${server}">` +
          `<license type="test"><link rel="self" href="${server}/license"/></license>` +
          `</content>`
      )
      .join("")}</rsl>`;
  }

  /**
   * Build a base64url-decodable (unsigned) JWT with the given exp.
   * jose's decodeJwt only parses the payload — no signature verification.
   */
  function makeJwt(exp: number): string {
    const b64url = (obj: object) =>
      btoa(JSON.stringify(obj))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=/g, "");
    return [b64url({ alg: "ES256", typ: "JWT" }), b64url({ exp, iss: "test" }), "fakesig"].join(".");
  }

  /** Stub globalThis.fetch to serve license.xml and token responses. */
  function mockFetch(licenseXml: string, accessToken: string) {
    const mock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith("/license.xml")) {
        return Promise.resolve({ ok: true, text: () => Promise.resolve(licenseXml) });
      }
      if (url.endsWith("/token")) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ access_token: accessToken }) });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  function xmlFetches(mock: ReturnType<typeof vi.fn>) {
    return mock.mock.calls.filter(([url]) => typeof url === "string" && url.endsWith("/license.xml"));
  }

  function tokenFetches(mock: ReturnType<typeof vi.fn>) {
    return mock.mock.calls.filter(([url]) => typeof url === "string" && url.endsWith("/token"));
  }

  it("fetches license.xml only once per origin across multiple calls", async () => {
    const origin = "http://cachetest-xml-once.com";
    const xml = makeLicenseXml([{ url: `${origin}/articles/*` }, { url: `${origin}/news/*` }]);
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    await obtainLicenseToken({ clientId: "c1", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });
    await obtainLicenseToken({ clientId: "c1", clientSecret: "s", resourceUrl: `${origin}/news/bar` });

    // Two different patterns → two token fetches, but only one license.xml fetch
    expect(xmlFetches(mock)).toHaveLength(1);
    expect(tokenFetches(mock)).toHaveLength(2);
  });

  it("returns the same token for different resourceUrls matching the same urlPattern", async () => {
    const origin = "http://cachetest-token-reuse.com";
    const xml = makeLicenseXml([{ url: `${origin}/articles/*` }]);
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    const t1 = await obtainLicenseToken({ clientId: "c2", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });
    const t2 = await obtainLicenseToken({ clientId: "c2", clientSecret: "s", resourceUrl: `${origin}/articles/bar` });

    expect(t1).toBe(t2);
    expect(tokenFetches(mock)).toHaveLength(1);
  });

  it("fetches separate tokens for different urlPatterns on the same origin", async () => {
    const origin = "http://cachetest-two-patterns.com";
    const xml = makeLicenseXml([{ url: `${origin}/articles/*` }, { url: `${origin}/news/*` }]);
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    await obtainLicenseToken({ clientId: "c3", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });
    await obtainLicenseToken({ clientId: "c3", clientSecret: "s", resourceUrl: `${origin}/news/bar` });

    expect(tokenFetches(mock)).toHaveLength(2);
  });

  it("does not share tokens across different clientIds", async () => {
    const origin = "http://cachetest-client-isolation.com";
    const xml = makeLicenseXml([{ url: `${origin}/articles/*` }]);
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    await obtainLicenseToken({ clientId: "client-x", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });
    await obtainLicenseToken({ clientId: "client-y", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });

    expect(tokenFetches(mock)).toHaveLength(2);
  });

  it("does not share tokens across different servers for the same path-only pattern", async () => {
    // Two merchants use the same path-only pattern with their own token servers.
    const serverFor = (n: string) => `${CONNECT}/urn:sys:${n}`;
    const mock = vi.fn().mockImplementation((url: string) => {
      if (url.endsWith("/license.xml")) {
        const n = url.startsWith("http://origin-one") ? "one" : "two";
        return Promise.resolve({ ok: true, text: () => Promise.resolve(makeLicenseXml([{ url: "/articles/*", server: serverFor(n) }])) });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ access_token: makeJwt(Math.floor(Date.now() / 1000) + 900) }) });
    });
    vi.stubGlobal("fetch", mock);

    await obtainLicenseToken({ clientId: "c-shared", clientSecret: "s", resourceUrl: "http://origin-one.com/articles/foo" });
    await obtainLicenseToken({ clientId: "c-shared", clientSecret: "s", resourceUrl: "http://origin-two.com/articles/foo" });

    expect(tokenFetches(mock).map(([url]) => url)).toEqual([`${serverFor("one")}/token`, `${serverFor("two")}/token`]);
  });

  it("re-fetches license.xml after the 15-minute TTL expires", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const origin = "http://cachetest-xml-ttl.com";
    const xml = makeLicenseXml([{ url: `${origin}/articles/*` }]);
    // Token also expires within the window so the second call isn't served from token cache
    const mock = mockFetch(xml, makeJwt(now + 900));

    await obtainLicenseToken({ clientId: "c5", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });

    vi.advanceTimersByTime(16 * 60 * 1000); // advance past 15-min TTL

    await obtainLicenseToken({ clientId: "c5", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });

    expect(xmlFetches(mock)).toHaveLength(2);
  });

  it("does not re-fetch license.xml before the TTL expires", async () => {
    vi.useFakeTimers();
    const now = Math.floor(Date.now() / 1000);
    const origin = "http://cachetest-xml-no-refetch.com";
    const xml = makeLicenseXml([{ url: `${origin}/articles/*` }]);
    const mock = mockFetch(xml, makeJwt(now + 900));

    await obtainLicenseToken({ clientId: "c6", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });

    vi.advanceTimersByTime(14 * 60 * 1000); // still within TTL

    await obtainLicenseToken({ clientId: "c6-b", clientSecret: "s", resourceUrl: `${origin}/articles/foo` });

    expect(xmlFetches(mock)).toHaveLength(1);
  });

  it("returns undefined for search usage when a matching serverless usage grant exists", async () => {
    const origin = "http://search-serverless-match.com";
    const xml = `<rsl>
      <content url="/articles/*">
        <license type="test">
          <permits type="usage">search</permits>
        </license>
      </content>
      <content url="/*" server="${CONNECT_SERVER}">
        <license type="test"><link rel="self" href="${CONNECT_SERVER}/license"/></license>
      </content>
    </rsl>`;
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    const token = await obtainLicenseToken({
      clientId: "c-search",
      clientSecret: "s",
      resourceUrl: `${origin}/articles/foo`,
      usage: UsageType.SEARCH,
    });

    expect(token).toBeUndefined();
    expect(xmlFetches(mock)).toHaveLength(1);
    expect(tokenFetches(mock)).toHaveLength(0);
  });

  it("still requests a token for search usage when no matching serverless usage grant exists", async () => {
    const origin = "http://search-serverless-miss.com";
    const xml = `<rsl>
      <content url="/news/*">
        <license type="test">
          <permits type="usage">search</permits>
        </license>
      </content>
      <content url="/articles/*" server="${CONNECT_SERVER}">
        <license type="test"><link rel="self" href="${CONNECT_SERVER}/license"/></license>
      </content>
    </rsl>`;
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    const token = await obtainLicenseToken({
      clientId: "c-search-fallback",
      clientSecret: "s",
      resourceUrl: `${origin}/articles/foo`,
      usage: UsageType.SEARCH,
    });

    expect(token).toBeDefined();
    expect(xmlFetches(mock)).toHaveLength(1);
    expect(tokenFetches(mock)).toHaveLength(1);
  });

  it("returns undefined for ai-train usage when a matching serverless usage grant exists", async () => {
    const origin = "http://ai-train-serverless-match.com";
    const xml = `<rsl>
      <content url="/articles/*">
        <license type="test">
          <permits type="usage">ai-train</permits>
        </license>
      </content>
      <content url="/*" server="${CONNECT_SERVER}">
        <license type="test"><link rel="self" href="${CONNECT_SERVER}/license"/></license>
      </content>
    </rsl>`;
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    const token = await obtainLicenseToken({
      clientId: "c-ai-train",
      clientSecret: "s",
      resourceUrl: `${origin}/articles/foo`,
      usage: UsageType.AI_TRAIN,
    });

    expect(token).toBeUndefined();
    expect(xmlFetches(mock)).toHaveLength(1);
    expect(tokenFetches(mock)).toHaveLength(0);
  });

  it("requests a token when the matching serverless usage grant explicitly prohibits the chosen usage", async () => {
    const origin = "http://usage-prohibited-fallback.com";
    const xml = `<rsl>
      <content url="/articles/*">
        <license type="test">
          <permits type="usage">ai-train search</permits>
          <prohibits type="usage">ai-train</prohibits>
        </license>
      </content>
      <content url="/*" server="${CONNECT_SERVER}">
        <license type="test"><link rel="self" href="${CONNECT_SERVER}/license"/></license>
      </content>
    </rsl>`;
    const mock = mockFetch(xml, makeJwt(Math.floor(Date.now() / 1000) + 900));

    const token = await obtainLicenseToken({
      clientId: "c-usage-prohibited",
      clientSecret: "s",
      resourceUrl: `${origin}/articles/foo`,
      usage: UsageType.AI_TRAIN,
    });

    expect(token).toBeDefined();
    expect(xmlFetches(mock)).toHaveLength(1);
    expect(tokenFetches(mock)).toHaveLength(1);
  });
});

describe("obtainLicenseToken (STC-808: license-less mint)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const makeJwt = (exp: number) => {
    const b64url = (o: object) =>
      btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
    return [b64url({ alg: "ES256", typ: "JWT" }), b64url({ exp, iss: "test" }), "sig"].join(".");
  };

  const BASE = "http://supertab-api.test";  // Supertab Connect API base — host of the generic /token
  const SERVER = `${BASE}/urn:sys:123`;     // a merchant's URN-scoped RSL License endpoint
  const GENERIC = `${BASE}/token`;          // the generic license-less Agreement endpoint
  const lic = (extra = "") =>
    `<license type="t"><link rel="self" href="${SERVER}/license"/>${extra}</license>`;

  /** Stub fetch: serve `xml` at origin /license.xml, capture every /token POST body. */
  function stub(xml: string, opts?: { tokenStatus?: number }) {
    const tokenBodies: string[] = [];
    const token = makeJwt(Math.floor(Date.now() / 1000) + 900);
    const mock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith("/license.xml")) {
        return Promise.resolve({ ok: true, text: () => Promise.resolve(xml) });
      }
      if (url.endsWith("/token")) {
        tokenBodies.push(String(init?.body ?? ""));
        const status = opts?.tokenStatus ?? 200;
        if (status >= 400) {
          return Promise.resolve({
            ok: false, status, statusText: "Error", text: () => Promise.resolve("denied"),
          });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ access_token: token }) });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", mock);
    return { mock, tokenBodies };
  }

  const tokenFetches = (mock: ReturnType<typeof vi.fn>) =>
    mock.mock.calls.filter(([u]) => typeof u === "string" && u.endsWith("/token"));
  const calledUrl = (mock: ReturnType<typeof vi.fn>, url: string) =>
    mock.mock.calls.some(([u]) => u === url);

  it("sends the license chunk to the URN-scoped endpoint on a match (RSL License path)", async () => {
    const origin = "http://stc808-wire.com";
    const xml = `<rsl><content url="${origin}/articles/*" server="${SERVER}">${lic()}</content></rsl>`;
    const { mock, tokenBodies } = stub(xml);

    const resourceUrl = `${origin}/articles/foo`;
    const token = await obtainLicenseToken({ clientId: "c", clientSecret: "s", resourceUrl }, BASE);

    expect(token).toBeDefined();
    expect(tokenBodies).toHaveLength(1);
    expect(calledUrl(mock, `${SERVER}/token`)).toBe(true); // block's own URN-scoped endpoint
    const p = new URLSearchParams(tokenBodies[0]);
    expect(p.get("grant_type")).toBe("client_credentials");
    expect(p.get("resource")).toBe(resourceUrl); // raw URL, not the matched urlPattern
    expect(p.has("license")).toBe(true); // chunk kept when a <content> block matches
    expect(p.get("license")).toBe(lic()); // the matched block's <license>
    const init = mock.mock.calls.find(([u]) => u.endsWith("/token"))?.[1] as any;
    expect(init.headers.Authorization).toBe("Basic " + btoa("c:s"));
  });

  it("mints license-less via the generic /token when no <content> block matches (Agreement path)", async () => {
    // Live license only covers /other/*, but the entitled customer requests /premium/article.
    // Agreement path: request goes license-less to the generic {base}/token, not the URN endpoint.
    const origin = "http://stc808-diverged.com";
    const xml = `<rsl><content url="${origin}/other/*" server="${SERVER}">${lic()}</content></rsl>`;
    const { mock, tokenBodies } = stub(xml);

    const resourceUrl = `${origin}/premium/article`;
    const token = await obtainLicenseToken({ clientId: "c", clientSecret: "s", resourceUrl }, BASE);

    expect(token).toBeDefined();
    expect(tokenFetches(mock)).toHaveLength(1);
    expect(calledUrl(mock, GENERIC)).toBe(true);            // generic Agreement endpoint
    expect(calledUrl(mock, `${SERVER}/token`)).toBe(false); // not the URN-scoped endpoint
    const p = new URLSearchParams(tokenBodies[0]);
    expect(p.get("resource")).toBe(resourceUrl);
    expect(p.has("license")).toBe(false);
  });

  it("still mints when the live license prohibits the usage but a mint block matches the resource", async () => {
    // Serverless block prohibits ai-train (diverged); a separate server-bearing block matches.
    const origin = "http://stc808-prohibits.com";
    const xml =
      `<rsl>` +
      `<content url="/articles/*"><license type="t"><prohibits type="usage">ai-train</prohibits></license></content>` +
      `<content url="${origin}/*" server="${SERVER}">${lic()}</content>` +
      `</rsl>`;
    const { mock } = stub(xml);

    const token = await obtainLicenseToken({
      clientId: "c", clientSecret: "s", resourceUrl: `${origin}/articles/foo`, usage: UsageType.AI_TRAIN,
    }, BASE);

    expect(token).toBeDefined();
    expect(tokenFetches(mock)).toHaveLength(1);
  });

  it("shares one generic Agreement token across resources on the same origin", async () => {
    const origin = "http://stc808-endpoint-cache.com";
    const xml = `<rsl><content url="${origin}/other/*" server="${SERVER}">${lic()}</content></rsl>`;
    const { mock } = stub(xml);

    await obtainLicenseToken({ clientId: "cc", clientSecret: "s", resourceUrl: `${origin}/premium/a` }, BASE);
    await obtainLicenseToken({ clientId: "cc", clientSecret: "s", resourceUrl: `${origin}/news/b` }, BASE);

    // Both fall to the Agreement path (scope = origin) → single mint, cached and shared.
    expect(tokenFetches(mock)).toHaveLength(1);
    expect(calledUrl(mock, GENERIC)).toBe(true);
  });

  it("surfaces a backend rejection instead of vetoing client-side", async () => {
    const origin = "http://stc808-denied.com";
    const xml = `<rsl><content url="${origin}/*" server="${SERVER}">${lic()}</content></rsl>`;
    stub(xml, { tokenStatus: 403 });

    await expect(
      obtainLicenseToken({ clientId: "c", clientSecret: "s", resourceUrl: `${origin}/x` }, BASE)
    ).rejects.toThrow(/403/);
  });

  it("mints via the generic /token even when no <content> block has a server", async () => {
    // No server-bearing block anywhere: previously this threw; now the Agreement path still mints.
    const origin = "http://stc808-noserver.com";
    const xml = `<rsl><content url="${origin}/*"><license type="t"><link rel="self" href="http://x/l"/></license></content></rsl>`;
    const { mock, tokenBodies } = stub(xml);

    const token = await obtainLicenseToken({ clientId: "c", clientSecret: "s", resourceUrl: `${origin}/x` }, BASE);

    expect(token).toBeDefined();
    expect(calledUrl(mock, GENERIC)).toBe(true);
    expect(new URLSearchParams(tokenBodies[0]).has("license")).toBe(false);
  });
});

describe("parseRobotsLicenseDirectives", () => {
  it("extracts a single License directive", () => {
    expect(parseRobotsLicenseDirectives("License: https://x.com/license.xml")).toEqual([
      "https://x.com/license.xml",
    ]);
  });

  it("preserves document order for multiple directives", () => {
    const robots = ["License: https://a.com/attribution.xml", "License: https://b.com/license.xml"].join("\n");
    expect(parseRobotsLicenseDirectives(robots)).toEqual([
      "https://a.com/attribution.xml",
      "https://b.com/license.xml",
    ]);
  });

  it("is case-insensitive on the directive name", () => {
    expect(parseRobotsLicenseDirectives("license: https://x.com/l.xml")).toEqual(["https://x.com/l.xml"]);
  });

  it("ignores blank lines, comments, and unrelated directives", () => {
    const robots = ["# comment", "User-agent: *", "Disallow: /private", "", "License: https://x.com/l.xml"].join("\n");
    expect(parseRobotsLicenseDirectives(robots)).toEqual(["https://x.com/l.xml"]);
  });

  it("returns an empty array when no License directive is present", () => {
    expect(parseRobotsLicenseDirectives("User-agent: *\nDisallow: /")).toEqual([]);
  });

  it("skips malformed URLs", () => {
    expect(parseRobotsLicenseDirectives("License: not-a-url")).toEqual([]);
  });

  it("keeps valid directives while dropping malformed ones", () => {
    const robots = ["License: not-a-url", "License: https://x.com/l.xml"].join("\n");
    expect(parseRobotsLicenseDirectives(robots)).toEqual(["https://x.com/l.xml"]);
  });

  it("drops non-http(s) schemes", () => {
    const robots = ["License: ftp://x.com/l.xml", "License: data:application/xml,<rsl/>", "License: https://x.com/l.xml"].join("\n");
    expect(parseRobotsLicenseDirectives(robots)).toEqual(["https://x.com/l.xml"]);
  });
});

describe("license discovery (robots.txt)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const makeJwt = (exp: number) => {
    const b64url = (o: object) =>
      btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
    return [b64url({ alg: "ES256", typ: "JWT" }), b64url({ exp, iss: "test" }), "sig"].join(".");
  };

  // A content block; omit `server` to make it non-mintable.
  const block = (url: string, server?: string) =>
    server
      ? `<content url="${url}" server="${server}"><license type="t"><link rel="self" href="${server}/license"/></license></content>`
      : `<content url="${url}"><license type="t"/></content>`;
  const rsl = (...blocks: string[]) => `<rsl>${blocks.join("")}</rsl>`;

  type Route = { ok?: boolean; status?: number; body?: string };

  /** Stub fetch with exact-URL routing; unmatched `/token` URLs return a valid JWT. */
  function mockRoutes(routes: Record<string, Route>) {
    const mock = vi.fn().mockImplementation((url: string) => {
      const r = routes[url];
      if (r) {
        const ok = r.ok ?? true;
        return Promise.resolve({
          ok,
          status: r.status ?? (ok ? 200 : 404),
          text: () => Promise.resolve(r.body ?? ""),
        });
      }
      if (typeof url === "string" && url.endsWith("/token")) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ access_token: makeJwt(Math.floor(Date.now() / 1000) + 900) }),
        });
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });
    vi.stubGlobal("fetch", mock);
    return mock;
  }

  const called = (mock: ReturnType<typeof vi.fn>, url: string) =>
    mock.mock.calls.some(([u]) => u === url);

  it("uses origin /license.xml and never fetches robots.txt when origin serves it", async () => {
    const origin = "http://disc-origin-served.com";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { body: rsl(block(`${origin}/articles/*`, CONNECT_SERVER)) },
    });

    const token = await obtainLicenseToken({ clientId: "d1", clientSecret: "s", resourceUrl: `${origin}/articles/x` });

    expect(token).toBeDefined();
    expect(called(mock, `${origin}/robots.txt`)).toBe(false);
    expect(called(mock, `${CONNECT_SERVER}/token`)).toBe(true);
  });

  it("falls back to a robots.txt License directive when origin returns 404", async () => {
    const origin = "http://disc-fallback.com";
    const licUrl = "https://api.test/systems/abc/license.xml";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: `License: ${licUrl}` },
      [licUrl]: { body: rsl(block(`${origin}/articles/*`, CONNECT_SERVER)) },
    });

    const token = await obtainLicenseToken({ clientId: "d2", clientSecret: "s", resourceUrl: `${origin}/articles/x` });

    expect(token).toBeDefined();
    expect(called(mock, `${origin}/robots.txt`)).toBe(true);
    expect(called(mock, licUrl)).toBe(true);
  });

  it("skips a non-mintable directive and selects the first mintable one", async () => {
    const origin = "http://disc-first-mintable.com";
    const attrUrl = "https://attr.test/attribution.xml";
    const paidUrl = "https://api.test/license.xml";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: [`License: ${attrUrl}`, `License: ${paidUrl}`].join("\n") },
      [attrUrl]: { body: rsl(block(`${origin}/articles/*`)) }, // no server -> non-mintable
      [paidUrl]: { body: rsl(block(`${origin}/articles/*`, CONNECT_SERVER)) },
    });

    const token = await obtainLicenseToken({ clientId: "d3", clientSecret: "s", resourceUrl: `${origin}/articles/x` });

    expect(token).toBeDefined();
    expect(called(mock, attrUrl)).toBe(true); // tried first, in order
    expect(called(mock, paidUrl)).toBe(true);
  });

  it("early-returns on the first mintable directive without fetching later ones", async () => {
    const origin = "http://disc-early-return.com";
    const paidUrl = "https://api.test/license.xml";
    const laterUrl = "https://later.test/license.xml";
    const supertabServer = "http://mint.test";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: [`License: ${paidUrl}`, `License: ${laterUrl}`].join("\n") },
      [paidUrl]: { body: rsl(block(`${origin}/articles/*`, supertabServer)) },
      [laterUrl]: { body: rsl(block(`${origin}/articles/*`, "http://mint2.test")) },
    });

    await obtainLicenseToken(
      { clientId: "d4", clientSecret: "s", resourceUrl: `${origin}/articles/x` },
      supertabServer
    );

    expect(called(mock, paidUrl)).toBe(true);
    expect(called(mock, laterUrl)).toBe(false); // never fetched
  });

  it("prefers the Supertab-hosted license over another provider's, even when the other is listed first", async () => {
    const origin = "http://disc-multi-provider.com";
    const otherUrl = "https://attr.example/attribution.xml";
    const supertabUrl = "https://api.example/license.xml";
    const otherServer = "https://api.rslcollective.example";
    const supertabServer = "https://api.example"; // == supertabBaseUrl host
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: [`License: ${otherUrl}`, `License: ${supertabUrl}`].join("\n") },
      [otherUrl]: { body: rsl(block(`${origin}/*`, otherServer)) },
      [supertabUrl]: { body: rsl(block(`${origin}/*`, supertabServer)) },
    });

    const token = await obtainLicenseToken(
      { clientId: "dm", clientSecret: "s", resourceUrl: `${origin}/x` },
      supertabServer
    );

    expect(token).toBeDefined();
    expect(called(mock, `${supertabServer}/token`)).toBe(true);
    expect(called(mock, `${otherServer}/token`)).toBe(false);
  });

  it.each([
    ["another provider", "https://api.rslcollective.example"],
    ["the same host over http", "http://api.example"],
    ["the same host on another port", "https://api.example:8443"],
    ["a host that starts the same", "https://api.example.other.example"],
    ["the API host as userinfo", "https://api.example@other.example"],
  ])("uses the Agreement path when the only matching block names %s", async (label, otherServer) => {
    const base = "https://api.example";
    const origin = `http://disc-other-${label.toLowerCase().replace(/ /g, "-")}.com`;
    const mock = mockRoutes({
      [`${origin}/license.xml`]: {
        body: rsl(block(`${origin}/blog/*`, `${base}/urn:sys:1`), block(`${origin}/videos/*`, otherServer)),
      },
    });

    await obtainLicenseToken({ clientId: "do", clientSecret: "s", resourceUrl: `${origin}/videos/x` }, base);

    const posts = mock.mock.calls.filter(([, init]) => init?.headers?.Authorization);
    expect(posts.map(([url]) => url)).toEqual([`${base}/token`]);
    expect(new URLSearchParams(posts[0][1].body).has("license")).toBe(false);
  });

  it("throws and requests no token when robots.txt offers only another provider's license", async () => {
    const origin = "http://disc-single-other-provider.com";
    const licUrl = "https://api.rslcollective.example/attribution.xml";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: `License: ${licUrl}` },
      [licUrl]: { body: rsl(block(`${origin}/*`, "https://api.rslcollective.example")) },
    });

    await expect(
      obtainLicenseToken({ clientId: "d8", clientSecret: "s", resourceUrl: `${origin}/x` })
    ).rejects.toThrow(/No mintable RSL license/);
    expect(mock.mock.calls.some(([, init]) => init?.headers?.Authorization)).toBe(false);
  });

  it("does not follow a redirect from the token endpoint", async () => {
    const origin = "http://disc-token-redirect.com";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { body: rsl(block(`${origin}/*`, CONNECT_SERVER)) },
      [`${CONNECT_SERVER}/token`]: { ok: false, status: 307 },
    });

    await expect(
      obtainLicenseToken({ clientId: "d9", clientSecret: "s", resourceUrl: `${origin}/x` })
    ).rejects.toThrow(/307/);
    const post = mock.mock.calls.find(([url]) => url === `${CONNECT_SERVER}/token`);
    expect(post?.[1].redirect).toBe("manual");
  });

  it("throws a non-mintable error when directives offer only non-mintable licenses", async () => {
    const origin = "http://disc-nonmintable.com";
    const attrUrl = "https://attr.test/attribution.xml";
    mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: `License: ${attrUrl}` },
      [attrUrl]: { body: rsl(block(`${origin}/articles/*`)) }, // no server
    });

    await expect(
      obtainLicenseToken({ clientId: "d5", clientSecret: "s", resourceUrl: `${origin}/articles/x` })
    ).rejects.toThrow(/No mintable RSL license/);
  });

  it("throws a discovery error when origin fails and robots.txt has no License directive", async () => {
    const origin = "http://disc-nothing.com";
    mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: "User-agent: *\nDisallow: /" },
    });

    await expect(
      obtainLicenseToken({ clientId: "d6", clientSecret: "s", resourceUrl: `${origin}/articles/x` })
    ).rejects.toThrow(/No RSL license discoverable/);
  });

  it("caches the discovered license.xml by origin (no re-discovery on second call)", async () => {
    const origin = "http://disc-cache.com";
    const licUrl = "https://api.test/cache/license.xml";
    const mock = mockRoutes({
      [`${origin}/license.xml`]: { ok: false, status: 404 },
      [`${origin}/robots.txt`]: { body: `License: ${licUrl}` },
      [licUrl]: { body: rsl(block(`${origin}/articles/*`, CONNECT_SERVER)) },
    });

    await obtainLicenseToken({ clientId: "d7", clientSecret: "s", resourceUrl: `${origin}/articles/x` });
    await obtainLicenseToken({ clientId: "d7", clientSecret: "s", resourceUrl: `${origin}/articles/y` });

    const robotsCalls = mock.mock.calls.filter(([u]) => u === `${origin}/robots.txt`);
    expect(robotsCalls).toHaveLength(1); // discovery ran once, then served from cache
  });
});
