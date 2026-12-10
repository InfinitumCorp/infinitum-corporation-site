/* Ads and analytics stay on the site, but they are not part of the first paint.
   The loader waits until the page has loaded and the browser is idle, then
   injects the same AdSense and Amplitude scripts the pages used to request
   up front. There is no ad unit in the markup, so nothing visible moves. */
(function () {
  var el = document.querySelector("script[data-defer-extras]");
  if (!el || el.getAttribute("data-started") === "1") return;
  el.setAttribute("data-started", "1");
  var ads = el.hasAttribute("data-ads");
  var amp = el.hasAttribute("data-amplitude");

  function load(src, opts) {
    var s = document.createElement("script");
    s.src = src;
    s.async = true;
    if (opts && opts.cross) s.crossOrigin = "anonymous";
    if (opts && opts.onload) s.onload = opts.onload;
    document.head.appendChild(s);
  }

  function run() {
    if (ads) {
      load(
        "https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-7308175971826620",
        { cross: true }
      );
    }
    if (amp) {
      load("/assets/amplitude.vendor.js?v=fd9592dd", {
        onload: function () {
          load("/assets/amplitude-boot.js?v=333b677e");
        },
      });
    }
  }

  function start() {
    if ("requestIdleCallback" in window) requestIdleCallback(run, { timeout: 2000 });
    else setTimeout(run, 1);
  }

  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
})();
