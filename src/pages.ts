/**
 * Static policy pages. Meta requires a reachable privacy policy URL before an app
 * can be published, and a data-deletion URL for the Instagram permissions.
 * Serving them from the Worker keeps them on the same domain as the webhook.
 */
import { htmlHeaders } from "./headers";

const STYLE = `
  :root { color-scheme: light dark; }
  body {
    max-width: 42rem; margin: 0 auto; padding: 3rem 1.25rem 6rem;
    font: 16px/1.65 ui-sans-serif, system-ui, -apple-system, sans-serif;
  }
  h1 { font-size: 1.6rem; margin-bottom: .25rem; }
  h2 { font-size: 1.1rem; margin-top: 2.25rem; }
  .sub { opacity: .65; margin-top: 0; }
  code { font-size: .9em; }
  footer { margin-top: 3rem; font-size: .875rem; opacity: .65; }
`;

function page(title: string, body: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${title}</title><style>${STYLE}</style></head><body>${body}</body></html>`,
    { headers: htmlHeaders({}) },
  );
}

// `host` comes from the request's Host header, so nothing interpolated is trusted.
function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function privacyPage(operator: string, host: string, sitePrivacyUrl = ""): Response {
  const url = esc(sitePrivacyUrl);
  const site = sitePrivacyUrl
    ? `\nThis page covers only that tool. The operator's main privacy policy, which also applies, is at <a href="${url}">${url}</a>.`
    : "";
  return page(
    "Privacy Policy",
    `<h1>Privacy Policy</h1>
<p class="sub">For the Freeply instance at ${esc(host)}</p>

<p>This is a self-hosted, single-operator installation of
<a href="https://github.com/stephabauva/freeply">Freeply</a>, an open-source tool that sends an
Instagram private reply when someone comments a keyword on the operator's own posts.
It is not a service offered to the public and does not accept sign-ups.${site}</p>

<h2>What Instagram sends</h2>
<p>When you comment on a post of an Instagram account connected here (or reply to its
story, or tap one of its conversation starters), Instagram notifies this instance with
your Instagram user ID, your username, the text of your comment or message, and the ID
of the post. The text is read only to check it against the configured keywords and is
not stored.</p>

<h2>What is kept</h2>
<p>If a reply is sent to you (or attempted), this instance records your Instagram user
ID, your username, the IDs of your comment and of the post, the time, and whether the
reply went through. That record exists so you are never messaged twice for the same
campaign, and so the operator can count replies.</p>

<h2>How long</h2>
<p>Every one of those records is deleted automatically after 30 days.</p>

<h2>What is not collected</h2>
<p>No comment or message text, no browser or device information, no tracking pixels,
advertising identifiers or analytics, and no third-party sharing. Your data is never
sold, never used to build a profile of you, and your contact is never reused for
marketing. If a reply contains a tracked short link from this instance, only an
aggregate click count per link is recorded — not who clicked. Untracked links go
straight to their destination and nothing is recorded.</p>

<h2>Where it lives</h2>
<p>On Cloudflare infrastructure controlled by the operator. Nothing is sent to any other
processor apart from Meta, which is the source of the data. Technical logs record event
types, outcomes and IDs only — never text or usernames. Access tokens for the
operator's own Instagram accounts are stored encrypted.</p>

<h2>Your rights</h2>
<p>You can request access to or deletion of any data this instance holds about you.
See the <a href="/data-deletion">data deletion instructions</a>.</p>

<footer>Contact: ${esc(operator)}</footer>`,
  );
}

export function dataDeletionPage(operator: string, host: string, sitePrivacyUrl = ""): Response {
  const url = esc(sitePrivacyUrl);
  const site = sitePrivacyUrl
    ? `\n<p>The operator's main privacy policy is at <a href="${url}">${url}</a>.</p>\n`
    : "";
  return page(
    "Data Deletion Instructions",
    `<h1>Data Deletion Instructions</h1>
<p class="sub">For the Freeply instance at ${esc(host)}</p>

<p>To have any data this instance holds about you deleted, email
<strong>${esc(operator)}</strong> from any address and include the Instagram username
you commented from.</p>

<p>The only data held about you is your Instagram user ID, your username, the IDs of
your comment and of the post, the time, and whether a reply was sent. All of it is
deleted on request, and automatically after 30 days regardless.</p>
${site}
<h2>If you are the operator</h2>
<p>Disconnecting an Instagram account removes its stored access token. Deleting a
campaign removes its send history.</p>

<footer>Requests are handled by a person, not automatically. Expect a reply within
a few days.</footer>`,
  );
}
