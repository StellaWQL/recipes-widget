/* THE RAVEN: reveal the original base and all revision layers together. */
(function () {
  'use strict';
  if (window.RavenFirstPaint) return;
  var script = document.currentScript;
  var configuredTimeout = Number(script && script.getAttribute('data-timeout-ms'));
  var timeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout >= 1000 ? configuredTimeout : 20000;
  var state = { phase: 'waiting', resources: [], failed: [], initialized: false };
  window.RavenFirstPaint = Object.freeze({
    version: '1.0.0',
    getState: function () { return { phase: state.phase, resources: state.resources.slice(), failed: state.failed.slice(), initialized: state.initialized }; }
  });

  function start() {
    var stage = document.querySelector('.stage-frame[data-raven-first-paint-guard]');
    if (!stage) { document.documentElement.setAttribute('data-raven-first-paint', 'ready'); return; }
    var previousInert = stage.hasAttribute('inert');
    var previousBusy = stage.getAttribute('aria-busy');
    var assetsReady = false;
    var revealing = false;
    var panel = null;
    var heading = null;
    var text = null;
    var timer = null;
    var remaining = 0;
    var queued = new Set();
    stage.setAttribute('inert', '');
    stage.setAttribute('aria-busy', 'true');
    stage.setAttribute('data-raven-scene-state', 'loading');

    function showStatus(failed) {
      if (state.phase === 'ready') return;
      state.phase = failed ? 'error' : 'slow';
      stage.setAttribute('data-raven-scene-state', state.phase);
      if (!panel) {
        panel = document.createElement('aside');
        panel.id = 'raven-first-paint-status';
        panel.setAttribute('role', 'status');
        panel.setAttribute('aria-live', 'polite');
        panel.style.cssText = 'position:fixed;inset:0;z-index:2000;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;color:#f3e7dc;background:transparent;font-family:HuiwenMincho,serif;font-size:16px;line-height:1.8;';
        heading = document.createElement('p');
        heading.style.margin = '0 0 8px';
        text = document.createElement('p');
        text.style.cssText = 'margin:0 0 12px;font-size:14px;';
        var retry = document.createElement('button');
        retry.type = 'button';
        retry.textContent = '重新加载';
        retry.style.cssText = 'font:inherit;color:inherit;background:transparent;border:0;border-bottom:1px solid currentColor;padding:4px 12px;cursor:pointer;';
        retry.addEventListener('click', function () { window.location.reload(); });
        panel.append(heading, text, retry);
        document.body.appendChild(panel);
      }
      heading.textContent = failed ? '画面暂时未能完整打开' : '画面还在准备中';
      text.textContent = failed ? '请重新加载后再试。' : '可以稍等片刻，或重新加载。';
    }

    function collect() {
      var result = new Set();
      var base = stage.querySelector('.stage-art');
      if (base) {
        var source = base.currentSrc || base.getAttribute('src');
        if (source) result.add(new URL(source, document.baseURI).href);
      }
      stage.querySelectorAll('.scene-overlay image').forEach(function (image) {
        var source = image.getAttribute('href') || image.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || image.getAttribute('xlink:href');
        if (source && source.charAt(0) !== '#') result.add(new URL(source, document.baseURI).href);
      });
      return Array.from(result);
    }

    function decode(url) {
      return new Promise(function (resolve, reject) {
        var image = new Image();
        image.onload = function () {
          if (typeof image.decode !== 'function') resolve();
        };
        image.onerror = function () { reject(new Error('Image failed: ' + url)); };
        image.src = url;
        if (typeof image.decode === 'function') image.decode().then(resolve, reject);
      });
    }

    function tryReveal() {
      state.initialized = stage.getAttribute('data-raven-scene-initialized') === 'true';
      if (state.phase === 'ready' || revealing || !state.initialized || !assetsReady || state.failed.length) return;
      revealing = true;
      // Give SVG references and the initialized paper props one full frame to settle.
      stage.classList.add('is-art-ready');
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          state.phase = 'ready';
          stage.setAttribute('data-raven-scene-state', 'ready');
          document.documentElement.setAttribute('data-raven-first-paint', 'ready');
          if (!previousInert) stage.removeAttribute('inert');
          if (previousBusy === null) stage.removeAttribute('aria-busy');
          else stage.setAttribute('aria-busy', previousBusy);
          if (panel) panel.remove();
          clearTimeout(timer);
          document.removeEventListener('raven:scene-initialized', onInitialized);
          stage.dispatchEvent(new CustomEvent('raven:scene-painted', { bubbles: true }));
        });
      });
    }

    function queueActualImages() {
      var urls;
      try { urls = collect(); }
      catch (error) {
        state.failed.push('Invalid image URL');
        console.error('[Raven first paint]', error);
        showStatus(true);
        return;
      }
      var pending = urls.filter(function (url) { return !queued.has(url); });
      if (pending.length) assetsReady = false;
      remaining += pending.length;
      pending.forEach(function (url) {
        queued.add(url);
        state.resources.push(url);
        decode(url).catch(function (error) {
          state.failed.push(url);
          console.error('[Raven first paint]', error);
          showStatus(true);
        }).finally(function () {
          remaining -= 1;
          if (remaining === 0) { assetsReady = true; tryReveal(); }
        });
      });
      if (remaining === 0) { assetsReady = true; tryReveal(); }
    }

    function onInitialized(event) {
      if (event.target !== stage) return;
      // Initializers may add artwork. Collect again after they finish.
      queueActualImages();
      tryReveal();
    }
    document.addEventListener('raven:scene-initialized', onInitialized);
    timer = setTimeout(function () {
      if (state.phase !== 'ready' && state.phase !== 'error') showStatus(false);
    }, timeoutMs);
    state.phase = 'loading';
    queueActualImages();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
