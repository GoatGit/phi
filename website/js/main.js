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
    themeBtn.innerHTML = root.getAttribute('data-theme') === 'dark' ? sunIcon : moonIcon;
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

  var heroCaption = document.getElementById('hero-shot-caption');
  document.querySelectorAll('.hero-shot-tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = btn.getAttribute('data-shot');
      document.querySelectorAll('.hero-shot-tab').forEach(function (b) {
        b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
      });
      document.querySelectorAll('[data-shot-panel]').forEach(function (p) {
        var active = p.getAttribute('data-shot-panel') === target;
        p.classList.toggle('active', active);
        if (active && heroCaption) {
          var nextCap = p.getAttribute('data-caption');
          if (nextCap) heroCaption.textContent = nextCap;
        }
        if (p.tagName === 'VIDEO') {
          if (active) p.play && p.play().catch(function () {});
          else p.pause && p.pause();
        }
      });
    });
  });

  document.querySelectorAll('.m-tab-btn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var target = btn.getAttribute('data-pane');
      document.querySelectorAll('.m-tab-btn').forEach(function (b) {
        b.setAttribute('aria-selected', b === btn ? 'true' : 'false');
      });
      document.querySelectorAll('[data-pane-panel]').forEach(function (p) {
        p.classList.toggle('active', p.getAttribute('data-pane-panel') === target);
      });
    });
  });

  var arenaCards = document.querySelectorAll('[data-arena-card]');
  var arenaReply = document.getElementById('arena-reply');
  arenaCards.forEach(function (card) {
    var pickBtn = card.querySelector('.m-pick-btn');
    if (!pickBtn) return;
    pickBtn.addEventListener('click', function () {
      var pickedLabel = pickBtn.getAttribute('data-picked-label') || pickBtn.textContent;
      var optionLabel = pickBtn.getAttribute('data-option-label') || pickBtn.textContent;
      var tagPicked = pickBtn.getAttribute('data-tag-picked') || '';
      var tagOption = pickBtn.getAttribute('data-tag-option') || '';
      var replyTpl = arenaReply ? arenaReply.getAttribute('data-reply-template') || '' : '';

      arenaCards.forEach(function (c) {
        var active = c === card;
        c.classList.toggle('picked', active);
        var tag = c.querySelector('[data-pick-tag]');
        if (tag) {
          if (tagPicked && tagOption) tag.textContent = active ? tagPicked : tagOption;
          tag.classList.toggle('hot', active);
        }
        var b = c.querySelector('.m-pick-btn');
        if (b) {
          b.textContent = active ? (b.getAttribute('data-picked-label') || pickedLabel) : (b.getAttribute('data-option-label') || optionLabel);
        }
      });
      var title = card.querySelector('b span');
      if (arenaReply && title && replyTpl) {
        arenaReply.textContent = replyTpl.replace('{title}', title.textContent);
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
