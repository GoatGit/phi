(function () {
  var root = document.documentElement;
  try {
    var saved = localStorage.getItem('phi-theme');
    if (saved === 'dark' || saved === 'light') {
      root.setAttribute('data-theme', saved);
    }
  } catch (e) {}

  var themeBtn = document.getElementById('theme-toggle');
  var sunIcon =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>';
  var moonIcon =
    '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';

  function syncThemeIcon() {
    if (!themeBtn) return;
    var isDark = root.getAttribute('data-theme') === 'dark';
    themeBtn.innerHTML = isDark ? sunIcon : moonIcon;
    themeBtn.setAttribute('aria-pressed', isDark ? 'true' : 'false');
  }

  syncThemeIcon();
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try {
        localStorage.setItem('phi-theme', next);
      } catch (e) {}
      syncThemeIcon();
    });
  }

  var langSelect = document.querySelector('.lang-select');
  if (langSelect) {
    langSelect.addEventListener('change', function () {
      if (this.value) window.location.href = this.value;
    });
  }

  var reducedMotion =
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var heroCaption = document.getElementById('hero-shot-caption');
  var heroTabs = Array.prototype.slice.call(document.querySelectorAll('.hero-shot-tab'));

  if (reducedMotion) {
    document.querySelectorAll('[data-shot-panel]').forEach(function (p) {
      if (p.tagName === 'VIDEO' && p.pause) p.pause();
    });
  }

  function activateHeroTab(btn, focusTab) {
    var target = btn.getAttribute('data-shot');
    heroTabs.forEach(function (b) {
      var selected = b === btn;
      b.setAttribute('aria-selected', selected ? 'true' : 'false');
      b.setAttribute('tabindex', selected ? '0' : '-1');
    });
    if (focusTab && btn.focus) btn.focus();
    document.querySelectorAll('[data-shot-panel]').forEach(function (p) {
      var active = p.getAttribute('data-shot-panel') === target;
      p.classList.toggle('active', active);
      if (active && heroCaption) {
        var nextCap = p.getAttribute('data-caption');
        if (nextCap) heroCaption.textContent = nextCap;
      }
      if (p.tagName === 'VIDEO') {
        if (active && !reducedMotion) p.play && p.play().catch(function () {});
        else p.pause && p.pause();
      }
    });
  }

  heroTabs.forEach(function (btn, idx) {
    btn.setAttribute('tabindex', btn.getAttribute('aria-selected') === 'true' ? '0' : '-1');
    btn.addEventListener('click', function () {
      activateHeroTab(btn, false);
    });
    btn.addEventListener('keydown', function (e) {
      if (!heroTabs.length) return;
      var nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % heroTabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + heroTabs.length) % heroTabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = heroTabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        activateHeroTab(heroTabs[nextIdx], true);
      }
    });
  });

  var reveals = document.querySelectorAll('.reveal');
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add('in');
            io.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: '0px 0px -30px 0px' },
    );
    reveals.forEach(function (el) {
      io.observe(el);
    });
  } else {
    reveals.forEach(function (el) {
      el.classList.add('in');
    });
  }
  setTimeout(function () {
    reveals.forEach(function (el) {
      el.classList.add('in');
    });
  }, 1200);
})();
