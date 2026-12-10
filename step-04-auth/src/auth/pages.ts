import { verifyOAuthQueryParams } from "@better-auth/oauth-provider";
import { auth } from "../auth";
import { scriptJson } from "./script-json";

/**
 * The two pages OAuth needs, served by this Worker as plain HTML.
 *
 * A remote MCP server is its own identity provider, so the browser that arrives
 * from Claude or ChatGPT must be able to sign in and approve the client here.
 * The pages are deliberately small: there is no bundler in this step, so each
 * one posts JSON to Better Auth's own endpoints and follows the `url` it gets
 * back. Step 9 is where real UI (widgets) arrives.
 */

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // The pages carry one small inline script, so `script-src` allows inline.
  // Everything else is locked to this origin.
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * The signed part of the current URL.
 *
 * Better Auth passes the original authorize parameters between our pages as a
 * signed query, so a page can neither add nor change one. We hand it back
 * unchanged as `oauth_query`. Our own page parameters are left out, or they
 * would break the signature.
 */
async function signedQuery(request: Request): Promise<string> {
  const params = new URL(request.url).searchParams;
  const keep = new Set(["sig", "ba_param", ...params.getAll("ba_param")]);
  const query = new URLSearchParams(
    [...params].filter(([key]) => keep.has(key)),
  ).toString();

  if (query === "") {
    return "";
  }

  const { secret } = await auth.$context;
  return (await verifyOAuthQueryParams(query, secret)) ? query : "";
}

function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh; }
  main { width: min(26rem, 90vw); padding: 1.5rem; }
  h1 { font-size: 1.25rem; margin: 0 0 0.25rem; }
  p { margin: 0 0 1rem; }
  label { display: block; margin: 0.75rem 0 0.25rem; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; padding: 0.5rem; font: inherit; }
  .row { display: flex; gap: 0.5rem; margin-top: 1rem; }
  button { flex: 1; padding: 0.6rem 1rem; font: inherit; font-weight: 600; cursor: pointer; }
  .muted { opacity: 0.75; font-size: 0.875rem; }
  .error { color: #b3261e; }
  code { font-size: 0.875rem; }
</style>
</head>
<body><main>${body}</main></body>
</html>`,
    { headers: HTML_HEADERS },
  );
}

export function errorPage(
  title: string,
  message: string,
  status = 400,
): Response {
  const response = page(
    title,
    `<h1>${escapeHtml(title)}</h1><p class="muted">${escapeHtml(message)}</p>`,
  );

  return new Response(response.body, { status, headers: response.headers });
}

/**
 * `/sign-in`: create an account or sign in, then continue the OAuth request.
 *
 * The `oauth_query` is posted with the credentials so Better Auth resumes the
 * authorize flow once the session exists, instead of leaving the user on a
 * dead end.
 */
export async function signInPage(request: Request): Promise<Response> {
  const oauthQuery = await signedQuery(request);

  return page(
    "Sign in to Stockroom",
    `<h1>Sign in to Stockroom</h1>
<p class="muted">Use your email address. Signing in lets Claude or ChatGPT act for you, and you will approve that access on the next screen.</p>
<form id="form">
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="username" required>
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required>
  <div id="name-row" hidden>
    <label for="name">Your name</label>
    <input id="name" name="name" type="text" autocomplete="name">
  </div>
  <div class="row">
    <button type="submit" id="submit">Sign in</button>
    <button type="button" id="switch">Create an account</button>
  </div>
</form>
<p id="message" class="error" role="alert"></p>
<script>
  const oauthQuery = ${scriptJson(oauthQuery)};
  const form = document.getElementById("form");
  const message = document.getElementById("message");
  const submit = document.getElementById("submit");
  const switcher = document.getElementById("switch");
  const nameRow = document.getElementById("name-row");
  let mode = "sign-in";

  switcher.addEventListener("click", () => {
    mode = mode === "sign-in" ? "sign-up" : "sign-in";
    const creating = mode === "sign-up";
    submit.textContent = creating ? "Create account" : "Sign in";
    switcher.textContent = creating ? "I already have an account" : "Create an account";
    nameRow.hidden = !creating;
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    message.textContent = "";

    const body = {
      email: document.getElementById("email").value,
      password: document.getElementById("password").value,
    };
    if (mode === "sign-up") body.name = document.getElementById("name").value;
    if (oauthQuery) body.oauth_query = oauthQuery;

    const response = await fetch(
      mode === "sign-up" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      message.textContent = data.message || "That did not work. Check your details and try again.";
      return;
    }
    if (data.url) {
      window.location.href = data.url;
      return;
    }
    message.textContent = "";
    document.querySelector("main").innerHTML =
      "<h1>You are signed in</h1><p>You can close this tab and return to Claude or ChatGPT.</p>";
  });
</script>`,
  );
}

/**
 * `/consent`: show what the client is asking for, and let the user approve it.
 *
 * The signed query is verified before anything from it is shown, and the client
 * record is loaded by its `client_id`. A Client ID Metadata Document's name and
 * links are claims the client makes about itself, so the page shows the host of
 * the ID and of the redirect URI as the facts a user can actually check.
 */
export async function consentPage(request: Request): Promise<Response> {
  const oauthQuery = await signedQuery(request);

  if (oauthQuery === "") {
    return errorPage(
      "This sign-in link is not valid",
      "It may have expired. Start again from Claude or ChatGPT.",
    );
  }

  const query = new URLSearchParams(oauthQuery);
  const clientId = query.get("client_id");

  if (clientId === null) {
    return errorPage("This sign-in link is not valid", "It names no client.");
  }

  let client: { client_name?: string | null; client_id: string };
  try {
    client = await auth.api.getOAuthClientPublic({
      query: { client_id: clientId },
      headers: request.headers,
    });
  } catch {
    return errorPage(
      "This app is not available",
      "The client is unknown, disabled, or this page was opened without signing in.",
    );
  }

  const name = client.client_name || "This app";
  const scope = query.get("scope") ?? "";
  const redirectUri = query.get("redirect_uri") ?? "";

  const hostOf = (value: string): string => {
    try {
      return new URL(value).host;
    } catch {
      return value;
    }
  };

  // A CIMD client's ID is a URL, so its host is something a user can check.
  const clientHost = clientId.startsWith("https://") ? hostOf(clientId) : "";

  const scopeList =
    scope === ""
      ? ""
      : `<p class="muted">It is asking for: <code>${escapeHtml(scope)}</code></p>`;

  return page(
    `Allow ${name}?`,
    `<h1>Allow ${escapeHtml(name)}?</h1>
<p>${escapeHtml(name)} wants to use Stockroom as you.</p>
${scopeList}
<p class="muted">${clientHost === "" ? "" : `The app identifies itself as <code>${escapeHtml(clientHost)}</code>. `}${
      redirectUri === ""
        ? ""
        : `The answer goes to <code>${escapeHtml(hostOf(redirectUri))}</code>.`
    }</p>
<p class="muted">Only allow an app you recognise. You can remove access later by signing in again and declining.</p>
<div class="row">
  <button type="button" id="allow">Allow</button>
  <button type="button" id="deny">Deny</button>
</div>
<p id="message" class="error" role="alert"></p>
<script>
  const oauthQuery = ${scriptJson(oauthQuery)};
  const scope = ${scriptJson(scope)};
  const message = document.getElementById("message");

  async function decide(accept) {
    message.textContent = "";
    const body = { accept, oauth_query: oauthQuery };
    if (accept && scope) body.scope = scope;

    const response = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      message.textContent = data.message || "That did not work. Start again from the app.";
      return;
    }
    window.location.href = data.url;
  }

  document.getElementById("allow").addEventListener("click", () => decide(true));
  document.getElementById("deny").addEventListener("click", () => decide(false));
</script>`,
  );
}
