/** Connect the existing pigeon to the exhibition calendar without replacing app.js. */
(() => {
  'use strict';
  const script = document.currentScript;
  if (!script?.src) return;
  const destination = new URL('../exhibitions/index.html', script.src);
  const homeFile = location.pathname.split('/').pop();
  if (homeFile && homeFile !== 'index.html' && /^[A-Za-z0-9_-]+\.html$/.test(homeFile)) {
    destination.searchParams.set('home', homeFile);
  }
  const label = '浦东展会';
  let leaving = false;
  const legacyRoute = () => /^(?:#inspiration|#exhibitions|#exhibition)$/i.test(location.hash);

  function openCalendar(replace = false) {
    if (leaving) return;
    leaving = true;
    const oldDialog = document.querySelector('#tool-dialog');
    if (oldDialog?.dataset.tool === 'inspiration') {
      if (oldDialog.open) oldDialog.close();
      oldDialog.removeAttribute('data-tool');
    }
    if (legacyRoute()) history.replaceState(history.state, '', location.pathname + location.search);
    if (replace) location.replace(destination.href);
    else location.assign(destination.href);
  }

  function relabel() {
    document.querySelectorAll('#theatre [data-tool="inspiration"], #theatre [data-tool="exhibitions"]').forEach(button => {
      button.setAttribute('aria-label', label);
      button.dataset.exhibitionsEntry = '';
    });
    const dialog = document.querySelector('#tool-dialog');
    if (dialog?.dataset.tool === 'directory') {
      document.querySelectorAll('#tool-content .directory-button[aria-label="生活灵感"]').forEach(button => {
        button.setAttribute('aria-label', label);
        button.dataset.exhibitionsEntry = '';
      });
    }
    // Some theatre-motion versions invoke the old tool directly on pointer release.
    // Redirect that known route too, before its dialog can become a competing UI.
    if (dialog?.dataset.tool === 'inspiration' && dialog.open) openCalendar();
  }

  if (legacyRoute()) {
    history.replaceState(history.state, '', location.pathname + location.search);
    openCalendar(true);
    return;
  }

  document.addEventListener('click', event => {
    const button = event.target?.closest?.('button, a');
    if (!button || button.disabled || event.defaultPrevented) return;
    const stageEntry = button.matches('#theatre [data-tool="inspiration"], #theatre [data-tool="exhibitions"]');
    const directoryEntry = button.matches('#tool-content .directory-button[data-exhibitions-entry], #tool-content .directory-button[aria-label="生活灵感"], #tool-content .directory-button[aria-label="浦东展会"]')
      && document.querySelector('#tool-dialog')?.dataset.tool === 'directory';
    if (!stageEntry && !directoryEntry) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    openCalendar();
  }, { capture: true });

  window.addEventListener('hashchange', () => { if (legacyRoute()) openCalendar(); });
  const observer = new MutationObserver(relabel);
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-tool', 'open'] });
  relabel();
  window.addEventListener('pagehide', () => observer.disconnect(), { once: true });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    leaving = false;
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-tool', 'open'] });
    relabel();
  });
})();
