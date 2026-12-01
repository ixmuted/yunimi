/**
 * CSP-safe client behavior matching Krix's docsKit.ts:
 * 1. Smooth WAAPI height animation on <details class="docs-smooth-details">
 * 2. Smooth IntersectionObserver scroll reveals ([data-reveal])
 * 3. Sticky desktop TOC active scroll-spy + mobile TOC auto-close
 */
export function renderLegalScripts(nonce: string): string {
  return `<script nonce="${nonce}">
(function () {
  var prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* 1. Smooth animated <details> accordions (mobile TOC & FAQ) */
  if (!prefersReduced && typeof Element.prototype.animate === 'function') {
    var detailsList = Array.prototype.slice.call(document.querySelectorAll('details.docs-smooth-details'));
    detailsList.forEach(function (el) {
      var summary = el.querySelector('summary');
      var body = el.querySelector('.docs-details-body');
      if (!summary || !body) return;
      var anim = null;
      var isClosing = false;
      var isExpanding = false;

      summary.addEventListener('click', function (e) {
        e.preventDefault();
        el.style.overflow = 'hidden';
        if (isClosing || !el.open) {
          el.style.height = el.offsetHeight + 'px';
          el.open = true;
          window.requestAnimationFrame(function () {
            isExpanding = true;
            var startH = el.offsetHeight + 'px';
            var endH = (summary.offsetHeight + body.offsetHeight) + 'px';
            if (anim) anim.cancel();
            anim = el.animate({ height: [startH, endH] }, { duration: 260, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
            anim.onfinish = function () {
              el.open = true;
              anim = null;
              isClosing = false;
              isExpanding = false;
              el.style.height = '';
              el.style.overflow = '';
            };
          });
        } else if (isExpanding || el.open) {
          isClosing = true;
          var startH = el.offsetHeight + 'px';
          var endH = summary.offsetHeight + 'px';
          if (anim) anim.cancel();
          anim = el.animate({ height: [startH, endH] }, { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
          anim.onfinish = function () {
            el.open = false;
            anim = null;
            isClosing = false;
            isExpanding = false;
            el.style.height = '';
            el.style.overflow = '';
          };
        }
      });
    });
  }

  /* 2. Smooth scroll reveal for cards, flow strip, and sections */
  var revealNodes = Array.prototype.slice.call(document.querySelectorAll('[data-reveal]'));
  if (prefersReduced || typeof IntersectionObserver === 'undefined') {
    revealNodes.forEach(function (n) { n.classList.add('is-visible'); });
  } else {
    var revealIo = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          revealIo.unobserve(entry.target);
        }
      });
    }, { threshold: 0.05, rootMargin: '0px 0px -16px 0px' });
    revealNodes.forEach(function (n) { revealIo.observe(n); });
  }

  /* 3. Desktop TOC active scroll-spy & mobile TOC auto-close */
  var tocLinks = Array.prototype.slice.call(document.querySelectorAll('.docs-toc a[href^="#"]'));
  if (tocLinks.length && 'IntersectionObserver' in window) {
    var map = {};
    tocLinks.forEach(function (a) { map[a.getAttribute('href').slice(1)] = a; });
    var current = null;
    var mark = function (id) {
      if (!map[id] || current === id) return;
      current = id;
      tocLinks.forEach(function (a) { a.removeAttribute('aria-current'); });
      map[id].setAttribute('aria-current', 'true');
    };
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) { if (e.isIntersecting) mark(e.target.id); });
    }, { rootMargin: '-80px 0px -65% 0px', threshold: 0 });
    Object.keys(map).forEach(function (id) {
      var el = document.getElementById(id);
      if (el) io.observe(el);
    });
    mark(tocLinks[0].getAttribute('href').slice(1));
  }

  document.querySelectorAll('.docs-toc-m a').forEach(function (a) {
    a.addEventListener('click', function () {
      var d = a.closest('details');
      if (d) d.removeAttribute('open');
    });
  });

  /* 4. Live Help Center guide filter ("/" to focus, Esc to clear) */
  var search = document.getElementById('helpSearchInput');
  if (search) {
    var cards = Array.prototype.slice.call(document.querySelectorAll('[data-guide]'));
    var empty = document.getElementById('helpSearchEmpty');
    var count = document.getElementById('helpGuideCount');
    var run = function () {
      var q = (search.value || '').trim().toLowerCase();
      var shown = 0;
      cards.forEach(function (card) {
        var hit = !q || (card.getAttribute('data-search') || '').toLowerCase().indexOf(q) !== -1;
        card.hidden = !hit;
        if (hit) shown++;
      });
      if (empty) empty.hidden = shown > 0;
      if (count) count.textContent = shown + ' of ' + cards.length + ' guides';
    };
    search.addEventListener('input', run);
    document.addEventListener('keydown', function (ev) {
      var tag = (ev.target && ev.target.tagName) || '';
      if (ev.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA') { ev.preventDefault(); search.focus(); }
      if (ev.key === 'Escape' && document.activeElement === search) { search.value = ''; run(); search.blur(); }
    });
  }

})();
</script>`;
}
