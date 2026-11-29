import { loadMovies, createShuffleBag } from './movies.js';

const stage = document.querySelector('.cinema-stage');
const poster = document.querySelector('.movie-poster');
const mount = document.querySelector('.poster-mount');
const title = document.querySelector('.movie-title');
const score = document.querySelector('.movie-score');
const scoreValue = document.querySelector('.score-value');
const ticket = document.querySelector('.ticket-control');
const home = document.querySelector('.home-control');
const status = document.querySelector('.cinema-status');
const mobile = matchMedia('(max-aspect-ratio: 4/5)');
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
const lifetime = new AbortController();
let bag, busy = false, drawGeneration = 0, posterController, pull;
let suppressClickUntil = 0, restoredMovie = null;
let homeTimer;
let homeHovered = false, homeKeyboardFocused = false, homeKeyboardArmed = false;
let homeResetFrame = 0;

const art = {
  desktop: {
    width: 1584, height: 993,
    full: './assets/ticket-window-desktop.png', clean: './assets/ticket-window-desktop-clean.png',
    closed: './assets/ticket-window-desktop-v2-closed.png',
    exit: {
      bounds: [234, 713, 162, 212],
      opening: 'M250 770 C250 747 279 731 315 731 C351 731 380 747 380 770 V909 H250 Z',
      left: 250, right: 380, seam: 315, top: 731, bottom: 909,
    },
    ticketPatch: [655, 714, 305, 221],
    track: [655, 714, 305, 275],
    paper: 'M699 704 L917 704 Q938 783 949 906 Q950 915 944 917 Q935 923 926 914 Q919 910 911 918 Q902 924 893 916 Q885 910 875 918 Q866 924 858 916 Q850 910 840 917 Q831 924 822 916 Q814 910 803 918 Q794 924 786 916 Q778 910 767 918 Q759 924 750 916 Q743 910 732 918 Q724 925 714 917 Q708 911 695 918 Q684 924 678 918 Q665 921 667 905 Q673 792 699 704 Z',
    extension: [699, 594, 218, 111],
    holes: [715, 906], holeY: 615, holeStep: 22,
    print: [682, 725, 252, 177],
    rollPrint: [732, 643, 154, 53],
  },
  mobile: {
    width: 941, height: 1672,
    full: './assets/ticket-window-mobile.png', clean: './assets/ticket-window-mobile-clean.png',
    closed: './assets/ticket-window-mobile-v2-closed.png',
    exit: {
      bounds: [90, 1342, 176, 242],
      opening: 'M109 1403 C109 1378 140 1363 178.5 1363 C217 1363 248 1378 248 1403 V1565 H109 Z',
      left: 109, right: 248, seam: 178.5, top: 1363, bottom: 1565,
    },
    ticketPatch: [365, 1378, 244, 242],
    track: [365, 1378, 244, 292],
    paper: 'M391 1368 L581 1368 Q594 1460 594 1591 Q596 1603 586 1599 Q578 1592 570 1600 Q562 1605 553 1599 Q545 1592 537 1600 Q529 1605 520 1599 Q512 1592 504 1600 Q496 1605 487 1599 Q479 1592 471 1600 Q463 1605 454 1599 Q446 1592 438 1600 Q430 1605 421 1599 Q413 1592 405 1600 Q397 1604 389 1599 Q376 1604 378 1588 Q375 1472 391 1368 Z',
    extension: [391, 1248, 190, 121],
    holes: [403, 571], holeY: 1260, holeStep: 28,
    print: [394, 1393, 185, 190],
    rollPrint: [419, 1295, 136, 61],
  },
};

function position(bounds, layout) {
  const [x, y, w, h] = bounds;
  return `left:${x / layout.width * 100}%;top:${y / layout.height * 100}%;width:${w / layout.width * 100}%;height:${h / layout.height * 100}%;`;
}
function imageMarkup(src, layout) {
  return `<image href="${src}" width="${layout.width}" height="${layout.height}" preserveAspectRatio="none"/>`;
}
function crop(src, bounds, layout) {
  return `<svg viewBox="${bounds.join(' ')}" preserveAspectRatio="none">${imageMarkup(src, layout)}</svg>`;
}

// All the ink belongs to the paper, so it moves with the original painted roll.
// The narrow upper coupon is the next ticket exposed when the paper is pulled.
function ticketInk(bounds) {
  const [x, y, w, h] = bounds;
  return `<g class="ticket-ink" transform="translate(${x} ${y}) scale(${w / 260} ${h / 190})">
    <path d="M30 5 H230 L250 183 H10 Z M36 11 H224 L242 177 H18 Z" fill="none" stroke="currentColor" stroke-width="1.2"/>
    <path d="M24 115 H237" stroke="currentColor" stroke-width="1.4" stroke-dasharray="3.5 4"/>
    <path d="M41 38 H78 M182 38 H219 M34 101 H226" fill="none" stroke="currentColor" stroke-width="1"/>
    <text x="130" y="30" text-anchor="middle" font-size="14" letter-spacing="2.2">THE RAVEN</text>
    <text x="130" y="72" text-anchor="middle" font-size="29" letter-spacing="1.2">ADMIT ONE</text>
    <text x="130" y="92" text-anchor="middle" font-size="11" letter-spacing="1.6">PAPER CINEMA</text>
    <path d="M130 38 l1.7 4.5 4.8.3-3.8 3 1.2 4.7-3.9-2.6-3.9 2.6 1.2-4.7-3.8-3 4.8-.3Z" fill="currentColor"/>
    <text x="130" y="142" text-anchor="middle" font-size="13" letter-spacing="2">TICKET No. 000128</text>
    <text x="130" y="163" text-anchor="middle" font-size="11" letter-spacing="1.9">ONE EVENING · ONE FILM</text>
  </g>`;
}

function rollInk(bounds) {
  const [x, y, w, h] = bounds;
  return `<g class="ticket-ink" transform="translate(${x} ${y}) scale(${w / 160} ${h / 60})">
    <path d="M5 5 Q80 0 155 5 M3 54 Q80 59 157 54" fill="none" stroke="currentColor" stroke-width="1.1"/>
    <text x="80" y="23" text-anchor="middle" font-size="13" letter-spacing="1.9">THE RAVEN</text>
    <text x="80" y="43" text-anchor="middle" font-size="17" letter-spacing="1.2">ADMIT ONE</text>
  </g>`;
}

// Both layouts use the same 768 x 1024 paper artwork. The whole inner arch
// is replaced, including the former fabric canopy; the cabinet wood stays.
// Only the two back leaves move. The cut-paper canopy and side pieces sit
// in front of them as one permanently fixed transparent layer.
function paintedExit(layout) {
  const { bounds, opening, left, right, seam, top, bottom } = layout.exit;
  const width = right - left;
  const height = bottom - top;
  const paperImage = src => `<g transform="translate(${left} ${top}) scale(${width / 768} ${height / 1024})"><image href="${src}" width="768" height="1024" preserveAspectRatio="none"/></g>`;
  const innerPaper = paperImage('./assets/return-paper-inner-v1_4.png');
  const fixedPaper = paperImage('./assets/return-paper-foreground-v1_4.png');
  // Use only the central landscape of the old open painting, excluding its
  // former fabric curtains. This crop is shared by desktop and portrait.
  const sceneryScaleX = width / 94;
  const sceneryScaleY = height / 129;
  const openScene = `<image href="./assets/ticket-window-desktop-v2-open.png" width="1584" height="993" transform="matrix(${sceneryScaleX} 0 0 ${sceneryScaleY} ${left - 272 * sceneryScaleX} ${top - 779 * sceneryScaleY})" preserveAspectRatio="none"/>`;
  const [frameX, frameY, frameWidth, frameHeight] = bounds;
  const frame = `M${frameX} ${frameY}h${frameWidth}v${frameHeight}h${-frameWidth}Z ${opening}`;
  return `<svg viewBox="0 0 ${layout.width} ${layout.height}" preserveAspectRatio="none">
    <defs>
      <clipPath id="cinema-exit-opening"><path d="${opening}"/></clipPath>
      <clipPath id="cinema-exit-left"><rect x="${left}" y="${top}" width="${seam - left + 1}" height="${height}"/></clipPath>
      <clipPath id="cinema-exit-right"><rect x="${seam - 1}" y="${top}" width="${right - seam + 1}" height="${height}"/></clipPath>
      <clipPath id="cinema-exit-fixed-frame"><path d="${frame}" clip-rule="evenodd"/></clipPath>
    </defs>
    <g clip-path="url(#cinema-exit-opening)">
      <path d="${opening}" fill="#9b6574"/>
      <g class="cinema-exit-scene">${openScene}</g>
      <g class="cinema-exit-curtain cinema-exit-curtain-left" style="transform-origin:${left}px ${top}px"><g clip-path="url(#cinema-exit-opening)"><g clip-path="url(#cinema-exit-left)">${innerPaper}</g></g></g>
      <g class="cinema-exit-curtain cinema-exit-curtain-right" style="transform-origin:${right}px ${top}px"><g clip-path="url(#cinema-exit-opening)"><g clip-path="url(#cinema-exit-right)">${innerPaper}</g></g></g>
      <g class="cinema-exit-fixed-sides cinema-exit-fixed-paper">${fixedPaper}</g>
    </g>
    <g class="cinema-exit-fixed-frame" clip-path="url(#cinema-exit-fixed-frame)">${imageMarkup(layout.closed, layout)}</g>
  </svg>`;
}

function buildMotion() {
  const l = mobile.matches ? art.mobile : art.desktop;
  let holes = '';
  for (let y = l.holeY; y < l.extension[1] + l.extension[3]; y += l.holeStep) {
    for (const x of l.holes) holes += `<ellipse cx="${x}" cy="${y}" rx="4" ry="5" fill="#8e6b50"/>`;
  }
  const grainBox = mobile.matches ? '430 1430 60 70' : '750 760 60 70';
  home.style.cssText = position(l.exit.bounds, l);
  document.querySelector('.painted-motion').innerHTML = `
    <div class="motion-patch" style="${position(l.ticketPatch, l)}">${crop(l.clean, l.ticketPatch, l)}</div>
    <div class="cinema-exit">${paintedExit(l)}</div>
    <svg class="roll-print" viewBox="0 0 ${l.width} ${l.height}" preserveAspectRatio="none">${rollInk(l.rollPrint)}</svg>
    <div class="ticket-track" style="${position(l.track, l)}">
      <div class="ticket-paper">
        <svg viewBox="${l.track.join(' ')}" preserveAspectRatio="none">
          <defs>
            <pattern id="ticket-grain" width="60" height="70" patternUnits="userSpaceOnUse" viewBox="${grainBox}">${imageMarkup(l.full, l)}</pattern>
            <clipPath id="ticket-contour"><path d="${l.paper}"/></clipPath>
          </defs>
          <rect x="${l.extension[0]}" y="${l.extension[1]}" width="${l.extension[2]}" height="${l.extension[3]}" fill="url(#ticket-grain)"/>
          ${holes}
          ${rollInk([l.extension[0] + 28, l.extension[1] + 38, l.extension[2] - 56, 60])}
          <g clip-path="url(#ticket-contour)">${imageMarkup(l.full, l)}${ticketInk(l.print)}</g>
        </svg>
      </div>
    </div>`;
}
buildMotion();
mobile.addEventListener('change', () => {
  resetPull(); buildMotion(); fitTitle();
  if (!stage.classList.contains('is-leaving')) resetHomePortal();
});

function lastMovieId() {
  try { return sessionStorage.getItem('raven.cinema.lastMovie'); } catch { return null; }
}
function setLastMovie(movie) {
  try { sessionStorage.setItem('raven.cinema.lastMovie', movie.id); } catch { /* A private browser may disallow storage. */ }
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function fitTitle() {
  title.style.removeProperty('font-size');
  const available = title.parentElement.clientHeight;
  if (!available) return;
  let size = parseFloat(getComputedStyle(title).fontSize);
  const minimum = mobile.matches ? 14 : 16;
  while ((title.scrollHeight > available + 1 || title.scrollWidth > title.parentElement.clientWidth + 1) && size > minimum) {
    size -= .5;
    title.style.fontSize = `${size}px`;
  }
}
new ResizeObserver(fitTitle).observe(document.querySelector('.title-space'));
document.fonts?.ready.then(fitTitle);

function loadImage(url, signal) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.alt = ''; img.draggable = false; img.decoding = 'async'; img.referrerPolicy = 'no-referrer';
    const timeout = setTimeout(() => finish(new Error('Poster timeout')), 8000);
    const abort = () => finish(new DOMException('Cancelled', 'AbortError'));
    function finish(error) {
      clearTimeout(timeout); signal.removeEventListener('abort', abort);
      img.onload = null; img.onerror = null;
      if (error) { img.removeAttribute('src'); reject(error); } else resolve(img);
    }
    img.onload = () => finish();
    img.onerror = () => finish(new Error('Poster unavailable'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    img.src = url;
  });
}

async function paintMovie(movie) {
  posterController?.abort();
  posterController = new AbortController();
  const controller = posterController;
  restoredMovie = movie;
  title.textContent = movie.title;
  title.classList.toggle('is-long', movie.title.length > 38);
  title.classList.toggle('is-very-long', movie.title.length > 77);
  score.hidden = movie.metascore === null;
  scoreValue.textContent = movie.metascore === null ? '' : String(movie.metascore);
  document.title = `${movie.title} · NOW PLAYING`;
  poster.setAttribute('aria-label', `${movie.title}，电影海报`);
  mount.replaceChildren();
  poster.classList.toggle('is-loading', movie.posterCandidates.length > 0);
  setLastMovie(movie);
  fitTitle();
  status.textContent = movie.metascore === null ? movie.title : `${movie.title}，Metascore ${movie.metascore}`;
  for (const candidate of movie.posterCandidates) {
    try {
      const img = await loadImage(candidate, controller.signal);
      if (controller.signal.aborted) return;
      mount.replaceChildren(img);
      poster.classList.remove('is-loading');
      requestAnimationFrame(() => img.classList.add('is-ready'));
      return;
    } catch (error) {
      if (controller.signal.aborted || error.name === 'AbortError') return;
    }
  }
  if (!controller.signal.aborted) {
    poster.classList.remove('is-loading');
    poster.setAttribute('aria-label', `${movie.title}，海报暂不可用`);
  }
}

async function draw({ animate = true } = {}) {
  if (busy) return;
  busy = true;
  const generation = ++drawGeneration;
  stage.setAttribute('aria-busy', 'true');
  ticket.setAttribute('aria-disabled', 'true');
  stage.classList.remove('is-error');
  const moving = animate && !reduceMotion.matches;
  if (moving) stage.classList.add('is-drawing');
  try {
    const wait = moving ? delay(340) : Promise.resolve();
    if (!bag) bag = createShuffleBag(await loadMovies({ signal: lifetime.signal }), { previousId: lastMovieId() });
    await wait;
    if (generation !== drawGeneration || lifetime.signal.aborted) return;
    void paintMovie(bag.next());
    if (moving) await delay(480);
  } catch (error) {
    if (error.name !== 'AbortError') {
      console.warn('The existing movie source could not be read.', error);
      stage.classList.add('is-error');
      status.textContent = '电影数据暂时无法读取，请再次拉出票卷重试。';
    }
  } finally {
    if (generation === drawGeneration) {
      busy = false; stage.setAttribute('aria-busy', 'false');
      ticket.removeAttribute('aria-disabled');
      stage.classList.remove('is-drawing');
      stage.style.removeProperty('--pull');
    }
  }
}

ticket.addEventListener('pointerenter', event => { if (event.pointerType === 'mouse') stage.classList.add('is-ticket-hover'); });
ticket.addEventListener('pointerleave', () => stage.classList.remove('is-ticket-hover'));
ticket.addEventListener('focus', () => { if (ticket.matches(':focus-visible')) stage.classList.add('is-ticket-hover'); });
ticket.addEventListener('blur', () => stage.classList.remove('is-ticket-hover'));
// Keep the portal closed on load and history restoration. CSS :hover or a
// browser-restored focus must not reopen it without a fresh user interaction.
function updateHomePortal() {
  stage.classList.toggle('is-home-open', homeHovered || homeKeyboardFocused || stage.classList.contains('is-leaving'));
}
function resetHomePortal() {
  clearTimeout(homeTimer);
  homeTimer = undefined;
  homeHovered = false;
  homeKeyboardFocused = false;
  homeKeyboardArmed = false;
  stage.classList.add('is-home-reset');
  stage.classList.remove('is-leaving', 'is-home-open');
  cancelAnimationFrame(homeResetFrame);
  homeResetFrame = requestAnimationFrame(() => {
    homeResetFrame = requestAnimationFrame(() => {
      stage.classList.remove('is-home-reset');
      homeResetFrame = 0;
    });
  });
}
home.addEventListener('pointerenter', event => {
  if (event.pointerType !== 'mouse') return;
  homeHovered = true;
  updateHomePortal();
});
home.addEventListener('pointermove', event => {
  if (event.pointerType !== 'mouse' || (!event.movementX && !event.movementY)) return;
  homeHovered = true;
  updateHomePortal();
});
home.addEventListener('pointerleave', () => { homeHovered = false; updateHomePortal(); });
home.addEventListener('focus', () => {
  homeKeyboardFocused = homeKeyboardArmed && home.matches(':focus-visible');
  updateHomePortal();
});
home.addEventListener('blur', () => {
  homeKeyboardFocused = false;
  homeKeyboardArmed = false;
  updateHomePortal();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Tab') homeKeyboardArmed = true;
}, { capture: true });
document.addEventListener('pointerdown', () => {
  homeKeyboardArmed = false;
  homeKeyboardFocused = false;
  updateHomePortal();
}, { capture: true });

ticket.addEventListener('pointerdown', event => {
  if (busy || event.button !== 0 || event.isPrimary === false) return;
  pull = { id: event.pointerId, x: event.clientX, y: event.clientY, distance: 0, dx: 0, moved: false };
  stage.classList.add('is-pulling');
  ticket.setPointerCapture(event.pointerId);
});
ticket.addEventListener('pointermove', event => {
  if (!pull || pull.id !== event.pointerId) return;
  const maxPull = stage.clientWidth * (mobile.matches ? .12 : .05);
  pull.distance = Math.max(0, Math.min(maxPull, event.clientY - pull.y));
  pull.dx = event.clientX - pull.x;
  pull.moved ||= Math.hypot(pull.dx, event.clientY - pull.y) > 5;
  if (!reduceMotion.matches) stage.style.setProperty('--pull', `${pull.distance}px`);
});
function resetPull() {
  const current = pull; pull = null;
  stage.classList.remove('is-pulling');
  stage.style.removeProperty('--pull');
  if (current && ticket.hasPointerCapture(current.id)) ticket.releasePointerCapture(current.id);
}
function endPull(event, cancelled = false) {
  if (!pull || pull.id !== event.pointerId) return;
  const current = pull;
  resetPull();
  if (current.moved) {
    suppressClickUntil = performance.now() + 500;
    if (!cancelled && current.distance >= 14 && Math.abs(current.dx) <= Math.max(30, current.distance * 1.7)) void draw();
  }
}
ticket.addEventListener('pointerup', event => endPull(event));
ticket.addEventListener('pointercancel', event => endPull(event, true));
ticket.addEventListener('lostpointercapture', event => endPull(event, true));
ticket.addEventListener('click', event => {
  if (event.detail && performance.now() < suppressClickUntil) return;
  void draw();
});
ticket.addEventListener('dragstart', event => event.preventDefault());

home.addEventListener('click', event => {
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  if (stage.classList.contains('is-leaving')) return;
  stage.classList.add('is-leaving');
  updateHomePortal();
  homeTimer = setTimeout(() => location.assign(home.href), reduceMotion.matches ? 80 : 500);
});
addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (pull) resetPull();
    else home.click();
  }
});
addEventListener('blur', resetPull);
addEventListener('pagehide', () => {
  resetPull();
  resetHomePortal();
  posterController?.abort();
});
addEventListener('pageshow', event => {
  resetHomePortal();
  if (event.persisted && restoredMovie && !mount.querySelector('img')) void paintMovie(restoredMovie);
});
void draw({ animate: false });
