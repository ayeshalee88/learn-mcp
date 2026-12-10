/**
 * Serializes a value for an inline <script> element.
 *
 * `JSON.stringify` escapes quotes and backslashes but not `<`, so a value such
 * as `</script><script>…` would close the element early and turn the rest into
 * markup: an XSS on our own origin. Escaping the HTML-sensitive characters,
 * and the two JavaScript line separators, keeps the value a string.
 *
 * The sign-in and consent pages embed the signed OAuth query this way. That
 * query is URL-encoded by `URLSearchParams`, which already hides `<`, but the
 * consent page also embeds a decoded `scope`, and this keeps every path safe.
 */
export function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
