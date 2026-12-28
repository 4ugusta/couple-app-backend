// Google Analytics 4 with Google's own tag (Augusta, 28 Dec 2026: the standard tag, simple cookie notes).
// Loaded beside <script async src="https://www.googletagmanager.com/gtag/js?id=G-..."></script>; this file
// is the config half, kept in a file so a site with a security policy needs no inline script. The id is
// read from this script tag's data-ga. Advertising features stay off: no Google Signals, no ad
// personalisation. A data-ga-manual tag means the site sends page views itself (a Next.js site sends one
// per route change from its public layout only, so a signed-in console is never counted).
//
// The address recorded is the page's origin and path plus campaign parameters only (utm_*, the click ids).
// Everything else in the query and the whole part after # is dropped: Oto's reserved page carries the
// payment reference in its query, and the Pulse games page packs a person's answers into the fragment.
(() => {
  const me = document.currentScript;
  const id = me && me.dataset && me.dataset.ga;
  if (!id) return;
  const keep = /^(utm_[a-z]+|gclid|gbraid|wbraid|fbclid|msclkid|li_fat_id|ttclid|dclid)$/;
  const clean = (u) => {
    if (!u) return "";
    try {
      const x = new URL(u, location.href);
      const q = new URLSearchParams();
      for (const [k, v] of x.searchParams) if (keep.test(k)) q.append(k, v);
      x.search = q.toString();
      x.hash = "";
      return x.href;
    } catch (e) { return ""; }
  };
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };
  window.gaClean = clean;
  window.gtag("js", new Date());
  window.gtag("config", id, {
    page_location: clean(location.href),
    page_referrer: clean(document.referrer),
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    send_page_view: !(me.dataset.gaManual === "true"),
  });
})();
