/**
 * Which URLs a campaign may put in a DM. If the dashboard password leaks, this
 * is what stops an attacker turning a campaign into a phishing sender: the
 * check is on the domain, not the page, so legitimate pages need no listing.
 */

/** Entries are bare domains; each allows exactly that host and its www. host. */
function parseDomains(domains: string | undefined): string[] {
  return (domains ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^www\./, ""))
    .filter(Boolean);
}

export function isAllowedUrl(url: string, domains: string | undefined): boolean {
  const allowed = parseDomains(domains);
  if (allowed.length === 0) return false;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  // hostname is already lowercased and punycoded by the URL parser, so a
  // look-alike Unicode host never equals an ASCII entry.
  return (
    u.protocol === "https:" &&
    u.username === "" &&
    u.password === "" &&
    u.port === "" &&
    allowed.some((d) => u.hostname === d || u.hostname === `www.${d}`)
  );
}

const SCHEME_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+/giu;
// Instagram auto-links bare domains, so "evil.io/plan" is a link even with no
// scheme. The optional prefix catches user@host forms; the tail catches paths
// and a "@evil.io" smuggled after an allowed-looking host.
const BARE_DOMAIN =
  /(?:[\p{L}\p{N}._+-]+@)?[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}(?:[:/?#@][^\s]*)?/giu;

/** First URL that isn't allowed, as found, or null. */
export function findDisallowedUrl(
  texts: (string | null | undefined)[],
  linkTarget: string | null | undefined,
  domains: string | undefined,
): string | null {
  if (linkTarget && !isAllowedUrl(linkTarget, domains)) return linkTarget;

  for (const text of texts) {
    if (!text) continue;
    const covered: Array<[number, number]> = [];
    for (const m of text.matchAll(SCHEME_URL)) {
      covered.push([m.index, m.index + m[0].length]);
      const found = m[0].replace(/[.,;:!?)]+$/, "");
      if (!isAllowedUrl(found, domains)) return found;
    }
    for (const m of text.matchAll(BARE_DOMAIN)) {
      if (covered.some(([a, b]) => m.index >= a && m.index < b)) continue;
      const found = m[0].replace(/[.,;:!?)]+$/, "");
      // "name@host" is an email-style link: judge the host after the last "@" in
      // the authority, so contact@allowed.com passes and allowed.com@evil.io doesn't.
      const authEnd = found.search(/[/?#]/);
      const auth = authEnd === -1 ? found : found.slice(0, authEnd);
      const at = auth.lastIndexOf("@");
      if (!isAllowedUrl(`https://${found.slice(at + 1)}`, domains)) return found;
      // ...but a local part that is itself a domain ("evil.io@allowed.com") could be
      // linked on its own, so it has to pass too.
      const local = at === -1 ? "" : auth.slice(0, at);
      if (/\.\p{L}{2,}$/u.test(local) && !isAllowedUrl(`https://${local}`, domains)) return found;
    }
  }
  return null;
}
