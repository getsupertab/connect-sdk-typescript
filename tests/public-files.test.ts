import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { SupertabConnect, HandlerAction, EnforcementMode, LicenseTokenInvalidReason } from "../src/index";
import { AnalyticsEvent, AnalyticsTransport } from "../src/analytics/types";
import * as license from "../src/license";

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

    it(`allows ${path} without verifying a token that is present`, async () => {
      const { sdk, transport } = setup();

      const result = await sdk.handleRequest(request(`https://example.com${path}`, { token: "any-token" }));

      expect(result).toEqual({ action: HandlerAction.ALLOW });
      expect(verifySpy).not.toHaveBeenCalled();
      expect(transport.events).toHaveLength(1);
      expect(transport.events[0]).toMatchObject({
        has_token: true,
        token_outcome: "not_validated",
        final_action: "allow",
        enforcement_mode: "enforce",
      });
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

  it("still blocks an invalid token on other paths", async () => {
    const { sdk } = setup();
    const result = await sdk.handleRequest(request("https://example.com/article", { token: "any-token" }));
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(result.action).toBe(HandlerAction.BLOCK);
  });
});
