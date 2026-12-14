/* A new homepage entry. Existing theatre art and other tools stay in their own layers. */
(function () {
  'use strict';
  const ownScript = document.currentScript;
  const assetRoot = new URL('./', ownScript ? ownScript.src : location.href);
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const BELL_PATH = 'M1554.2 568.4 C1546.5 567.1 1537.7 569.1 1532.1 574.8 C1527.2 580.1 1526.4 586.8 1526.2 594 C1526 599.1 1524.4 602.8 1521.5 604.5 C1519.4 605.4 1517.9 604.2 1516.8 602.6 C1516.6 606.1 1518.7 609.3 1522.2 610.2 C1527 612.3 1532.5 609.1 1534.2 605.3 L1535.1 602.7 C1534.4 607.4 1535 612.1 1538.4 614.8 C1541.6 618.3 1545 620.1 1548.5 619.6 C1552.7 619.5 1556.3 616.8 1558.1 613.2 C1559.4 610.8 1559.7 607.3 1560.2 604.5 C1560.2 610.3 1562.5 614.8 1566 617.1 C1570.2 620 1576.9 617.7 1578.8 614.6 L1579.4 612.5 C1577 614.3 1574.5 614.5 1573.2 611.6 C1570.8 606.5 1570.2 602.1 1570.6 596.8 C1571 587.4 1569.7 580.1 1564.5 574.3 C1562 571.1 1558.8 569.8 1554.2 568.4 Z';
  function svgNode(tag, attributes) {
    const node = document.createElementNS(SVG_NS, tag);
    Object.entries(attributes || {}).forEach(([key, value]) => node.setAttribute(key, String(value)));
    return node;
  }
  function setup() {
    const stage = document.querySelector('.stage-frame');
    const original = stage && stage.querySelector('.stage-art');
    if (!stage || !original || !window.RavenHoliday || stage.querySelector('.raven-lily-entry')) return;
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'raven-lily-entry';
    trigger.setAttribute('aria-label', '今日节日');
    trigger.setAttribute('aria-haspopup', 'dialog');
    stage.appendChild(trigger);

    // Read the actual original raster already used by the homepage. No replacement background.
    const sourceURL = original.currentSrc || original.src;
    const underpaintURL = new URL('assets/lily-underpaint.png', assetRoot).href;
    const overlay = svgNode('svg', { class: 'raven-lily-motion', viewBox: '0 0 1672 941', 'aria-hidden': 'true', focusable: 'false' });
    const defs = svgNode('defs');
    const mask = svgNode('mask', { id: 'raven-holiday-bell-mask', maskUnits: 'userSpaceOnUse', x: 1513, y: 565, width: 75, height: 62 });
    mask.appendChild(svgNode('path', { d: BELL_PATH, fill: 'white', stroke: 'white', 'stroke-width': .9, 'stroke-linejoin': 'round' }));
    defs.appendChild(mask);
    const cleanMask = svgNode('mask', { id: 'raven-holiday-bell-clean-mask', maskUnits: 'userSpaceOnUse', x: 1513, y: 565, width: 75, height: 62 });
    cleanMask.appendChild(svgNode('path', { d: BELL_PATH, fill: 'white', stroke: 'white', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
    defs.appendChild(cleanMask);
    const imageAttrs = { width: 1672, height: 941, preserveAspectRatio: 'none', mask: 'url(#raven-holiday-bell-mask)' };
    const clean = svgNode('image', { ...imageAttrs, mask: 'url(#raven-holiday-bell-clean-mask)', href: underpaintURL });
    const bell = svgNode('g');
    bell.appendChild(svgNode('image', { ...imageAttrs, href: sourceURL }));
    overlay.append(defs, clean, bell);
    stage.appendChild(overlay);
    const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
    let ready = false;
    let running = 0;
    let destroyed = false;
    const lifetime = new AbortController();
    const on = (target, type, handler, options) => target.addEventListener(type, handler, { ...options, signal: lifetime.signal });
    const load = url => new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
    Promise.all([load(sourceURL), load(underpaintURL)]).then(() => { ready = !destroyed; }).catch(() => {});
    function stop() {
      cancelAnimationFrame(running);
      running = 0;
      bell.removeAttribute('transform');
      overlay.removeAttribute('data-moving');
    }
    function sway() {
      if (!ready || destroyed || running || reduceMotion.matches) return;
      overlay.setAttribute('data-moving', 'true');
      const start = performance.now();
      const duration = 1050;
      function frame(now) {
        const progress = Math.min(1, (now - start) / duration);
        if (progress >= 1 || destroyed || reduceMotion.matches) { stop(); return; }
        const degrees = -3.2 * Math.sin(progress * Math.PI * 4) * Math.pow(1 - progress, 1.65);
        bell.setAttribute('transform', 'rotate(' + degrees.toFixed(4) + ' 1554.5 569.2)');
        running = requestAnimationFrame(frame);
      }
      running = requestAnimationFrame(frame);
    }
    on(trigger, 'pointerenter', event => { if (event.pointerType !== 'touch') sway(); });
    on(trigger, 'focus', () => { if (trigger.matches(':focus-visible')) sway(); });
    on(trigger, 'click', sway);
    if (reduceMotion.addEventListener) on(reduceMotion, 'change', stop);
    const widget = window.RavenHoliday.mount({
      trigger,
      dataUrl: new URL('data/calendar.json', assetRoot).href,
      timezone: 'Asia/Shanghai',
      dateOverride: stage.hasAttribute('data-holiday-preview-date') ? () => stage.getAttribute('data-holiday-preview-date') || undefined : undefined,
      assetBase: new URL('assets/', assetRoot).href
    });
    window.RavenHolidayEntry = Object.freeze({
      open: () => widget.open(),
      close: () => widget.close(),
      refresh: () => widget.refresh(),
      destroy: () => {
        if (destroyed) return;
        destroyed = true;
        stop();
        lifetime.abort();
        widget.destroy();
        trigger.remove();
        overlay.remove();
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup, { once: true });
  else setup();
})();
