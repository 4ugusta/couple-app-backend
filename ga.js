// Google Analytics 4 with Google's own tag (Augusta, 28 Dec 2026: the standard tag, simple cookie notes).
// Loaded beside <script async src="https://www.googletagmanager.com/gtag/js?id=G-..."></script>; this file
// is the config half, kept in a file so a site with a security policy needs no inline script. The id is
// read from this script tag's data-ga. Advertising features stay off: no Google Signals, no ad
// personalisation. A data-ga-manual tag means the site sends page views itself (a Next.js site sends one
// per route change from its public layout only, so a signed-in console is never counted).
(() => {
  const me = document.currentScript;
  const id = me && me.dataset && me.dataset.ga;
  if (!id) return;
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };
  window.gtag("js", new Date());
  // The address recorded never carries the part after #: a page may keep private state there
  // (the Pulse games page packs a person's answers into the link it shares).
  window.gtag("config", id, {
    page_location: location.href.split("#")[0],
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    send_page_view: !(me.dataset.gaManual === "true"),
  });
})();
