import type { JSONWebKeySet } from "jose";
import { FetchOptions } from "./types";
import { withFastlyBackend } from "./fastly-backend";
import { SDK_USER_AGENT } from "./version";

type JwksCacheEntry = { data: JSONWebKeySet; cachedAt: number };
const jwksCache = new Map<string, JwksCacheEntry>();
const JWKS_CACHE_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours

export class JwksKeyNotFoundError extends Error {
  constructor(kid: string | undefined) {
    super(`No matching platform key found: ${kid}`);
    this.name = "JwksKeyNotFoundError";
  }
}

type FetchJwksParams = {
  cacheKey: string;
  url: string;
  debug: boolean;
  failureMessage: string;
  logLabel: string;
};

function buildFetchOptions(): FetchOptions {
  return withFastlyBackend({ method: "GET", headers: { "User-Agent": SDK_USER_AGENT } });
}

async function fetchAndCacheJwks({
  cacheKey,
  url,
  debug,
  failureMessage,
  logLabel,
}: FetchJwksParams): Promise<JSONWebKeySet> {
  const cached = jwksCache.get(cacheKey);
  if (cached && (Date.now() - cached.cachedAt) < JWKS_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    const response = await fetch(url, buildFetchOptions());

    if (!response.ok) {
      throw new Error(`${failureMessage}: ${response.status}`);
    }

    const { keys } = await response.json() as JSONWebKeySet;
    // Set here because newer jose versions otherwise pass `ext: undefined`, which older Fastly runtimes reject.
    const jwksData = { keys: keys.map((key) => ({ ...key, ext: true })) };
    jwksCache.set(cacheKey, { data: jwksData, cachedAt: Date.now() });
    return jwksData;
  } catch (error) {
    if (debug) {
      console.error(logLabel, error);
    }
    throw error;
  }
}

export async function fetchPlatformJwks(
  baseUrl: string,
  debug: boolean
): Promise<JSONWebKeySet> {
  const jwksUrl = `${baseUrl}/.well-known/jwks.json/platform`;
  if (debug) {
    console.debug(`Fetching platform JWKS from URL: ${jwksUrl}`);
  }

  return fetchAndCacheJwks({
    cacheKey: "platform_jwks",
    url: jwksUrl,
    debug,
    failureMessage: "Failed to fetch platform JWKS",
    logLabel: "Error fetching platform JWKS:",
  });
}

export function clearJwksCache(): void {
  jwksCache.clear();
}
