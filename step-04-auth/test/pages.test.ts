import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { makeSignature } from "better-auth/crypto";
import { describe, expect, it } from "vitest";
import { auth } from "../src/auth";
import { signInPage } from "../src/auth/pages";
import { scriptJson } from "../src/auth/script-json";

/**
 * The sign-in page embeds the signed OAuth query in an inline script. The query
 * includes client-supplied values (OAuth `state` is one), so the page must
 * serialize it without letting it close the script element.
 */

/** Signs a query the way Better Auth's authorize endpoint does. */
async function signOAuthQuery(params: Array<[string, string]>): Promise<string> {
  const search = new URLSearchParams();
  for (const [name, value] of params) search.append(name, value);

  // Everything the page may keep must be listed in `ba_param`, or the page
  // drops it before verifying the signature.
  for (const [name] of params) search.append("ba_param", name);

  const canonical = [...search.entries()]
    .sort(([keyA, valueA], [keyB, valueB]) =>
      keyA < keyB ? -1 : keyA > keyB ? 1 : valueA < valueB ? -1 : valueA > valueB ? 1 : 0,
    )
    .map(([name, value]) => [name, value]);

  const canonicalQuery = new URLSearchParams(canonical).toString();
  const { secret } = await auth.$context;
  search.append("sig", await makeSignature(canonicalQuery, secret));

  return search.toString();
}

describe("scriptJson", () => {
  it("escapes the characters that can end a script element", () => {
    const value = "</script><script>alert(1)</script>";

    const json = scriptJson(value);

    expect(json).not.toContain("<");
    expect(json).not.toContain(">");
    expect(JSON.parse(json)).toBe(value);
  });

  it("escapes ampersands and the JavaScript line separators", () => {
    expect(scriptJson("a&b\u2028c\u2029d")).toBe('"a\\u0026b\\u2028c\\u2029d"');
  });
});

describe("the sign-in page", () => {
  it("keeps a client-supplied state from closing the script element", async () => {
    const state = "</script><script>alert(document.domain)</script>";
    const query = await signOAuthQuery([
      ["client_id", "https://client.example/client.json"],
      ["redirect_uri", "https://client.example/callback"],
      ["state", state],
      ["exp", String(Math.floor(Date.now() / 1000) + 300)],
    ]);

    // The page only renders a query whose signature it can verify, so the test
    // first proves the helper produced a real one.
    const { secret } = await auth.$context;
    expect(await verifyOAuthQueryParams(query, secret)).toBe(true);

    const response = await signInPage(
      new Request(`https://example.com/sign-in?${query}`),
    );
    const html = await response.text();

    expect(html).not.toContain(state);
    expect(html).not.toContain("</script><script>");

    // The query still reaches the script intact: the escaping changes how it
    // is written, not what the page reads.
    const literal = (html.match(/const oauthQuery = (".*?");/) ?? [])[1];
    expect(literal).toBeDefined();
    expect(JSON.parse(literal as string)).toBe(query);
  });

  it("drops a query whose signature does not match", async () => {
    const query = await signOAuthQuery([
      ["client_id", "https://client.example/client.json"],
      ["state", "original"],
      ["exp", String(Math.floor(Date.now() / 1000) + 300)],
    ]);
    const tampered = query.replace("state=original", "state=tampered");

    const response = await signInPage(
      new Request(`https://example.com/sign-in?${tampered}`),
    );
    const html = await response.text();

    expect(html).toContain("const oauthQuery = \"\";");
    expect(html).not.toContain("state=tampered");
  });
});
