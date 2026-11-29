/**
 * Security headers for every HTML response.
 *
 * The CSP is what makes the rest worth having: with no 'unsafe-inline' for
 * scripts, an escaping slip that lets markup through still can't run code. Pages
 * that need a script pass its SHA-256 instead of loosening that — which is why
 * those scripts are static constants and any data they need rides in a
 * non-executing JSON block.
 */

const BASE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  // Dashboard thumbnails come straight from Instagram's CDNs.
  "img-src https://*.cdninstagram.com https://*.fbcdn.net",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
];

export function htmlHeaders(opts: {
  scriptHashes?: string[];
  connectSelf?: boolean;
  noStore?: boolean;
}): Headers {
  const csp = [...BASE_CSP];
  if (opts.scriptHashes?.length) {
    csp.push(`script-src ${opts.scriptHashes.map((h) => `'sha256-${h}'`).join(" ")}`);
  }
  // navigator.sendBeacon on the hand-off page counts as a connection.
  if (opts.connectSelf) csp.push("connect-src 'self'");

  const headers = new Headers({
    "content-type": "text/html; charset=utf-8",
    "content-security-policy": csp.join("; "),
    // Older browsers ignore frame-ancestors' CSP sibling.
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "strict-transport-security": "max-age=31536000",
  });
  if (opts.noStore) headers.set("cache-control", "no-store");
  return headers;
}

/** Base64 SHA-256, the form CSP hashes take. Used by tests to pin the constants. */
export async function sha256Base64(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}
