import { withFastlyBackend } from "./fastly-backend";
import { SDK_USER_AGENT } from "./version";

// Crawlers wait on this file, so a slow API must not hold up the origin's copy.
const ROBOTS_TXT_TIMEOUT_MS = 2000;

/** The robots.txt saved in Supertab Connect, or null when the origin should answer instead. */
export async function fetchHostedRobotsTxt(
  supertabBaseUrl: string,
  merchantSystemUrn: string
): Promise<Response | null> {
  const robotsUrl = `${supertabBaseUrl}/merchants/systems/${merchantSystemUrn}/robots.txt`;

  const load = async (): Promise<Response | null> => {
    const response = await fetch(
      robotsUrl,
      withFastlyBackend({ method: "GET", headers: { "User-Agent": SDK_USER_AGENT } })
    );
    if (!response.ok) {
      console.error(`[SupertabConnect] ${robotsUrl} returned ${response.status}, using the origin's robots.txt`);
      return null;
    }
    return new Response(await response.text(), {
      status: 200,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": response.headers.get("Cache-Control") ?? "public, max-age=300",
      },
    });
  };

  // A race rather than an AbortSignal, which Fastly's fetch does not support.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ROBOTS_TXT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([load(), timeout]);
  } catch (err) {
    console.error(`[SupertabConnect] could not fetch ${robotsUrl}, using the origin's robots.txt:`, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
