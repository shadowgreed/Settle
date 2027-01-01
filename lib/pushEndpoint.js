// ─────────────────────────────────────────────────────────────────────────────
// Which hosts we are willing to send Web Push requests to.
//
// A subscription's `endpoint` comes from the client, and the server later POSTs
// to it. Unchecked, a signed-in user could point it at any host (SSRF, or using
// our server to flood a third party) or at a deliberately slow one that stalls
// the daily cron. Real endpoints only ever live on the browser vendors' push
// services, so anything else is refused, both on save and again on send (which
// also neutralises entries stored before this check existed).
//
// If a browser vendor introduces a new push host, add it here.
// ─────────────────────────────────────────────────────────────────────────────

const EXACT_HOSTS = new Set([
  'fcm.googleapis.com',      // Chrome, Edge (Android), Samsung Internet, Brave, Opera
  'android.googleapis.com',  // legacy Chrome
  'jmt17.google.com',        // newer FCM host used by some Chrome channels
]);
const HOST_SUFFIXES = [
  '.push.services.mozilla.com', // Firefox
  '.push.apple.com',            // Safari
  '.notify.windows.com',        // Edge on Windows
];

const MAX_ENDPOINT_LENGTH = 1024;
// Abort a push request whose connection goes idle for this long.
const PUSH_SEND_OPTIONS = { timeout: 5000 };

function isAllowedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  let url;
  try { url = new URL(endpoint); } catch { return false; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  return EXACT_HOSTS.has(url.hostname)
    || HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
}

module.exports = { isAllowedPushEndpoint, PUSH_SEND_OPTIONS };
