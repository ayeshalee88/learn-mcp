import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/auth/cimd-transport";

/**
 * The CIMD transport is the one place our Worker fetches a URL a client chose,
 * so its rules are worth pinning down with tests:
 *
 *   - a redirect is never followed (the document must live at the URL the
 *     client claims), and
 *   - 304 Not Modified is allowed through, because the plugin revalidates a
 *     cached document with If-None-Match and treats 304 as "still current".
 *
 * Each test replaces the global fetch, so no test reaches the network.
 */

const METADATA_URL = "https://client.example/client.json";

/** Replaces global fetch with one that records the request it was given. */
function stubFetch(status: number, headers?: HeadersInit): Request[] {
  const seen: Request[] = [];

  vi.stubGlobal("fetch", async (input: Request) => {
    seen.push(input);
    return new Response(null, { status, headers });
  });

  return seen;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the CIMD transport", () => {
  for (const status of [301, 302, 303, 307, 308]) {
    it(`refuses a ${status} redirect instead of following it`, async () => {
      stubFetch(status, { location: "https://elsewhere.example/client.json" });

      await expect(fetchClientMetadataResource(METADATA_URL)).rejects.toThrow(
        /redirect/,
      );
    });
  }

  it("lets 304 Not Modified through for a revalidation", async () => {
    stubFetch(304, { etag: '"v1"' });

    const response = await fetchClientMetadataResource(METADATA_URL, {
      headers: { "If-None-Match": '"v1"' },
    });

    expect(response.status).toBe(304);
  });

  it("passes the conditional headers through and asks for manual redirects", async () => {
    const seen = stubFetch(200, { "content-type": "application/json" });

    await fetchClientMetadataResource(METADATA_URL, {
      // A caller cannot make the transport follow redirects by asking.
      redirect: "follow",
      headers: { "If-None-Match": '"v1"', "If-Modified-Since": "Wed, 09 Dec 2026 00:00:00 GMT" },
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(METADATA_URL);
    expect(seen[0]?.redirect).toBe("manual");
    expect(seen[0]?.headers.get("if-none-match")).toBe('"v1"');
    expect(seen[0]?.headers.get("if-modified-since")).toBe(
      "Wed, 09 Dec 2026 00:00:00 GMT",
    );
  });

  it("returns an ordinary successful response unchanged", async () => {
    stubFetch(200, { "content-type": "application/json" });

    const response = await fetchClientMetadataResource(METADATA_URL);

    expect(response.status).toBe(200);
  });

  it("refuses plain HTTP, even for a public host", async () => {
    stubFetch(200);

    await expect(
      fetchClientMetadataResource("http://client.example/client.json"),
    ).rejects.toThrow(/HTTPS/);
  });

  it("refuses a URL carrying credentials", async () => {
    stubFetch(200);

    await expect(
      fetchClientMetadataResource(
        "https://user:secret@client.example/client.json",
      ),
    ).rejects.toThrow(/credentials/);
  });
});
