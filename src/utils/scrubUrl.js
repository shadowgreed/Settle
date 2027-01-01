// Analytics must never see what's in a query string: email sign-in links carry
// one-time codes, and shared pick links can carry partner names. Only campaign
// tags survive.
const KEEP = ['utm_source', 'utm_medium', 'utm_campaign'];

export function scrubUrl(value) {
  if (typeof value !== 'string' || !/^(https?|capacitor):\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    const kept = new URLSearchParams();
    KEEP.forEach(k => { if (url.searchParams.has(k)) kept.set(k, url.searchParams.get(k)); });
    url.search = kept.toString();
    url.hash = '';
    return url.toString();
  } catch {
    return value.split(/[?#]/)[0];
  }
}

/** Copy of `props` with every top-level URL value scrubbed. */
export function scrubProps(props) {
  if (!props) return props;
  return Object.fromEntries(Object.entries(props).map(([k, v]) => [k, scrubUrl(v)]));
}
