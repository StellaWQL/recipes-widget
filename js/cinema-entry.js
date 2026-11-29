/** The cinema owns its own page. Keep the existing tools and reader untouched. */
(() => {
  'use strict';
  const script = document.currentScript;
  if (!script?.src) return;
  const cinemaPage = new URL('../cinema-room/index.html', script.src);
  const cinemaHash = () => /^(?:#movie|#cinema)$/i.test(location.hash);

  if (cinemaHash()) {
    // Remove the old modal route before the deferred app module evaluates.
    history.replaceState(history.state, '', location.pathname + location.search);
    location.replace(cinemaPage.href);
    return;
  }

  document.addEventListener('click', event => {
    const button = event.target?.closest?.('button');
    if (!button || button.disabled) return;
    const onStage = button.matches('#theatre [data-tool="movie"]');
    const inDirectory = button.matches('#tool-content .directory-button[aria-label="电影"]')
      && document.querySelector('#tool-dialog')?.dataset.tool === 'directory';
    if (!onStage && !inDirectory) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    location.assign(cinemaPage.href);
  }, { capture: true });

  window.addEventListener('hashchange', () => {
    if (cinemaHash()) location.assign(cinemaPage.href);
  });

  const query = new URLSearchParams(location.search);
  if (query.get('from') === 'cinema') {
    query.delete('from');
    history.replaceState(history.state, '', location.pathname
      + (query.size ? '?' + query.toString() : '') + location.hash);
    // A new visit starts closed. A real Tab focus still opens the curtains;
    // restoring focus here would open them before any deliberate interaction.
  }
})();
