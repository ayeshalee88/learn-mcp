/**
 * The network transport the CIMD plugin uses to fetch a client's metadata
 * document (and any key set that document names).
 *
 * A Client ID Metadata Document lets a client identify itself with a URL
 * instead of registering first. That means our server fetches a URL the client
 * chose, which is a server-side request forgery risk unless the fetch is
 * locked down. Better Auth ships a hardened version for Node
 * (`@better-auth/cimd/node`), but it uses Node's DNS resolver, which Workers
 * do not have. So Workers deployments provide their own, and this is ours.
 *
 * What this function does itself:
 *   - HTTPS only, and no credentials in the URL.
 *   - Refuses every redirect (301, 302, 303, 307, 308). A document that moves
 *     must be re-registered under its new URL, not followed silently.
 *   - Lets 304 Not Modified through, because the plugin revalidates a cached
 *     document with If-None-Match and treats 304 as "still current".
 *   - Passes the caller's method, headers and abort signal straight through.
 *
 * What the platform does for us: Cloudflare Workers can only reach public
 * internet addresses. A Worker has no route to loopback, link-local or private
 * (RFC 1918) space unless a VPC binding is attached, and this Worker has none.
 * That is the same guarantee the Node transport gets by resolving the hostname
 * once and pinning the approved address, so we do not pretend to re-implement
 * DNS pinning that Workers cannot expose.
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  // Build one Request so the method, headers, body and signal come along, and
  // so `redirect: "manual"` cannot be overridden by a caller.
  const request = new Request(input, { ...init, redirect: "manual" });
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new TypeError(
      `Client ID Metadata Documents must be fetched over HTTPS, not ${url.protocol}`,
    );
  }

  if (url.username !== "" || url.password !== "") {
    throw new TypeError(
      "A Client ID Metadata Document URL must not contain credentials.",
    );
  }

  const response = await fetch(request);

  // 304 is a successful revalidation, so it is not a redirect here.
  if (response.status >= 300 && response.status < 400 && response.status !== 304) {
    throw new TypeError(
      `Client ID Metadata Document fetch refused a ${response.status} redirect; the document must be served from its own URL.`,
    );
  }

  return response;
}
