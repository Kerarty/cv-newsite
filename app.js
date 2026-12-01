/* ============================================================
   Приёмочный тест — app.js
   Две вещи: счётчик в герое и живой замер этой же страницы.
   Вся разметка читается без него; скрипт только досчитывает числа.
   ============================================================ */

(function () {
  'use strict';

  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  /* ---------- 1. Счётчик в герое: 0 → 16,0 ---------- */
  function animateHeroNumber() {
    var el = document.querySelector('[data-count]');
    if (!el) return;

    var target = parseFloat(el.getAttribute('data-count').replace(',', '.'));
    if (isNaN(target)) return;

    if (reduceMotion.matches) {
      el.textContent = target.toFixed(1).replace('.', ',');
      return;
    }

    var duration = 1400;
    var start = null;

    function step(now) {
      if (start === null) start = now;
      var progress = Math.min((now - start) / duration, 1);
      // ease-out cubic: быстро стартует, мягко останавливается
      var eased = 1 - Math.pow(1 - progress, 3);
      var value = target * eased;
      el.textContent = value.toFixed(1).replace('.', ',');
      if (progress < 1) {
        requestAnimationFrame(step);
      } else {
        el.textContent = target.toFixed(1).replace('.', ',');
      }
    }

    requestAnimationFrame(step);
  }

  /* ---------- 2. Полосы сравнения в герое ---------- */
  function animateBars() {
    var bars = document.querySelectorAll('.scale__bar');
    if (!bars.length) return;

    var apply = function () {
      bars.forEach(function (bar) {
        bar.style.width = bar.classList.contains('scale__bar--theirs') ? '100%' : '2.5%';
      });
    };

    if (reduceMotion.matches) {
      apply();
      return;
    }

    // Дать браузеру отрисовать нулевую ширину, затем анимировать переход.
    requestAnimationFrame(function () {
      setTimeout(apply, 120);
    });
  }

  /* ---------- 3. Живой замер этой страницы ---------- */
  function measureThisPage() {
    var kb = function (bytes) { return Math.round((bytes || 0) / 1024); };

    var out = {};

    // Вес: ресурсы из Performance API плюс сам HTML.
    try {
      var resources = performance.getEntriesByType('resource');
      var transferred = resources.reduce(function (sum, r) {
        return sum + (r.transferSize || 0);
      }, 0);
      var nav = performance.getEntriesByType('navigation')[0];
      if (nav) transferred += nav.transferSize || 0;

      if (transferred > 0) {
        // До 1 МБ показываем килобайты: «131 КБ» точнее и честнее, чем «0,1 МБ».
        out.weight = transferred < 1024 * 1024
          ? Math.round(transferred / 1024) + ' КБ'
          : (transferred / 1024 / 1024).toFixed(1).replace('.', ',') + ' МБ';
      }
      out.requests = String(resources.length + 1);
    } catch (e) { /* останется прочерк */ }

    // Изображения в документе и самое крупное.
    var images = Array.prototype.slice.call(document.images);
    out.images = String(images.length);

    if (images.length === 0) {
      out.biggest = 'нет ни одного';
    } else {
      var biggest = images.map(function (img) {
        return { w: img.naturalWidth, h: img.naturalHeight };
      }).sort(function (a, b) {
        return (b.w * b.h) - (a.w * a.h);
      })[0];
      out.biggest = biggest.w + ' × ' + biggest.h + ' px';
    }

    // Самый тяжёлый ресурс этой страницы.
    try {
      var all = performance.getEntriesByType('resource').map(function (r) {
        return { name: (r.name || '').split('?')[0].split('/').pop(), size: r.transferSize || 0 };
      }).sort(function (a, b) { return b.size - a.size; });
      if (all.length && all[0].size > 0) {
        out.heaviest = kb(all[0].size) + ' КБ — ' + all[0].name;
      } else {
        out.heaviest = '—';
      }
    } catch (e) { /* noop */ }

    // Структура.
    out.h1 = String(document.querySelectorAll('h1').length);

    var noAlt = images.filter(function (img) { return !img.hasAttribute('alt'); }).length;
    out.noalt = noAlt === 0 ? 'нет ни одного' : String(noAlt);

    // Зум.
    var viewport = document.querySelector('meta[name="viewport"]');
    var content = viewport ? viewport.getAttribute('content') || '' : '';
    out.zoom = /user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0)?\b/i.test(content)
      ? 'Заблокирован'
      : 'Разрешён';

    Object.keys(out).forEach(function (key) {
      var targets = document.querySelectorAll('[data-live="' + key + '"]');
      if (!targets.length || !out[key]) return;
      Array.prototype.forEach.call(targets, function (target) {
        target.textContent = out[key];
      });
    });
  }

  /* ---------- запуск ---------- */
  function init() {
    animateHeroNumber();
    animateBars();
    measureThisPage();
  }

  if (document.readyState === 'complete') {
    init();
  } else {
    window.addEventListener('load', init, { once: true });
  }

  // Пересчёт при возврате из back-forward cache.
  window.addEventListener('pageshow', function (e) {
    if (e.persisted) measureThisPage();
  });
})();
