import {
  createNistRandomSource, createWebCryptoRandomSource, shuffledWithSource, RandomSourceError,
} from './tarot-random.js?v=room-1.2';

const DEFAULT_STORAGE_KEY = 'raven.tarot.free-spread.v1';
const DEFAULT_DECK_URL = new URL('../data/tarot-deck.json', import.meta.url);
const CSS_URL = new URL('../styles/tarot.css?v=room-1.4', import.meta.url);
const BACK_URL = new URL('../assets/art/tarot-back.png', import.meta.url);
const DOOR_CLOSED_URL = new URL('../assets/art/return-portals/tarot-closed.png', import.meta.url);
const DOOR_OPEN_URL = new URL('../assets/art/return-portals/tarot-open.png', import.meta.url);
const ROOM_DESKTOP_URL = new URL('../assets/art/tarot-room/moon-room-desktop.png', import.meta.url);
const ROOM_PORTRAIT_URL = new URL('../assets/art/tarot-room/moon-room-mobile.png', import.meta.url);
const MOTH_PLAQUE_URL = new URL('../assets/art/tarot-room/moth-specimen-plaque-v1_4.png', import.meta.url);
let roomArtSequence = 0;

// These paths follow the existing paper silhouettes. Repainting the same
// source pixels in front lets the cloth occlude the door, including its leaf.
const DESKTOP_CURTAINS = 'M0 0H1672V65 Q1639 54 1609 48 Q1580 58 1550 43 Q1518 55 1489 41 Q1452 52 1421 37 Q1389 48 1357 34 Q1325 48 1292 32 Q1260 43 1234 30 Q1200 44 1170 26 Q1138 36 1105 24 Q1075 34 1045 21 Q1016 30 984 15 Q955 24 924 10 Q894 17 866 4 L840 0 L819 0 Q791 14 758 9 Q729 22 696 14 Q665 29 632 20 Q602 32 570 25 Q541 39 510 28 Q479 44 447 34 Q416 49 382 36 Q350 52 319 42 Q288 57 256 45 Q226 60 194 46 Q164 60 134 47 Q102 59 74 49 Q39 63 0 67 Z M0 50 Q36 54 79 43 C74 76 56 123 30 159 L0 193 Z M0 157 C16 151 25 139 32 130 L28 194 L36 242 L29 291 L38 339 L28 387 L40 430 L29 465 L0 489 Z M305 25 L445 26 C443 62 416 89 386 111 C362 127 341 133 321 135 C313 102 308 63 305 25 Z M1225 24 L1363 28 C1366 64 1363 100 1363 137 C1335 135 1309 124 1286 105 C1258 80 1236 53 1225 24 Z M1593 44 Q1627 56 1672 60 V196 C1639 166 1613 110 1593 44 Z M1643 136 L1672 159 V481 L1644 449 L1630 412 L1642 370 L1633 326 L1642 280 L1634 235 Z';
const PORTRAIT_CURTAINS = 'M0 0H1064V88 Q1030 80 999 70 Q965 80 933 66 Q900 75 868 59 Q833 69 802 53 Q767 65 733 48 Q699 58 665 38 L630 0 L609 0 Q579 29 546 27 Q515 42 482 35 Q451 48 418 39 Q383 53 350 45 Q317 62 282 52 Q248 68 215 58 Q179 73 148 63 Q112 77 80 68 Q42 83 0 89 Z M0 76 L231 59 C226 91 207 120 184 137 C155 162 121 174 92 176 C68 199 37 230 0 254 Z M0 224 L42 208 L43 291 L40 387 L31 402 L22 413 L17 429 L0 447 Z M834 58 L1064 78 V257 C1025 237 999 203 978 180 C941 177 914 164 887 144 C858 120 841 91 834 58 Z M1023 211 L1064 235 V447 L1044 426 L1034 412 L1022 389 L1022 286 Z';

function roomArtMarkup() {
  const id = `tarot-room-paper-${++roomArtSequence}`;
  const desktop = `<svg class="tarot-room-foreground__desktop" viewBox="0 0 1672 941" preserveAspectRatio="xMidYMin slice" aria-hidden="true"><defs><clipPath id="${id}-desktop"><path d="${DESKTOP_CURTAINS}"/></clipPath></defs><image href="${ROOM_DESKTOP_URL.href}" width="1672" height="941" clip-path="url(#${id}-desktop)"/></svg>`;
  const portrait = `<svg class="tarot-room-foreground__portrait" viewBox="0 0 1064 450" preserveAspectRatio="none" aria-hidden="true"><defs><clipPath id="${id}-portrait"><path d="${PORTRAIT_CURTAINS}"/></clipPath></defs><image href="${ROOM_PORTRAIT_URL.href}" width="1064" height="1478" clip-path="url(#${id}-portrait)"/></svg>`;
  return desktop + portrait;
}

function portraitSceneryMarkup() {
  // Only the empty floor is lengthened. The complete upper painting retains
  // its original proportions, so portrait cover-cropping cannot remove walls.
  const image = `<image href="${ROOM_PORTRAIT_URL.href}" width="1064" height="1478"/>`;
  return `<svg class="tarot-room-scenery__wall" viewBox="0 0 1064 450" preserveAspectRatio="none" aria-hidden="true">${image}</svg><svg class="tarot-room-scenery__floor" viewBox="0 450 1064 1028" preserveAspectRatio="none" aria-hidden="true">${image}</svg>`;
}

function desktopFloorAt(x) {
  // Measured wall/floor junctions in the original 1672 × 941 painting.
  const points = [[0, 299], [100, 271], [150, 256], [200, 245], [250, 234], [300, 225], [380, 215], [500, 200], [700, 194], [836, 193]];
  const leftX = Math.max(0, Math.min(836, x));
  for (let i = 1; i < points.length; i += 1) {
    const [x1, y1] = points[i - 1], [x2, y2] = points[i];
    if (leftX <= x2) return y1 + (y2 - y1) * (leftX - x1) / (x2 - x1);
  }
  return 193;
}
// Visible card bounds inside all 78 original 240 × 320 PNGs are
// x = 39..199 and y = 0..319. Keep the paper, drag proxy and back this shape.
const CARD_ASPECT = 161 / 320;

const TOUCH_SCRUB_STEP = 12;
const TOUCH_DRAW_DISTANCE = 24;
const TOUCH_PREVIEW_GAP = 18;
const RETURN_DELAY = 360;

function element(tag, className, attributes = {}) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function clamp(value, fallback = 0.5) {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

function singleRowGeometry(width, height, count, maxCardHeight, preferredLift) {
  const lift = Math.min(preferredLift, height * 0.28);
  const cardHeight = Math.max(1, Math.min(maxCardHeight, height - lift - 10, width / CARD_ASPECT));
  const cardWidth = cardHeight * CARD_ASPECT;
  return {
    cardWidth, cardHeight, lift,
    top: Math.max(0, height - cardHeight - 5),
    step: count > 1 ? Math.max(0, (width - cardWidth) / (count - 1)) : 0,
  };
}

function touchIntent(dx, dy) {
  if (dy <= -TOUCH_DRAW_DISTANCE && -dy > Math.abs(dx) * 1.25) return { draw: true, steps: 0 };
  if (Math.abs(dx) >= TOUCH_SCRUB_STEP && Math.abs(dx) >= Math.abs(dy) * 0.7) {
    return { draw: false, steps: Math.trunc(dx / TOUCH_SCRUB_STEP) };
  }
  return { draw: false, steps: 0 };
}

function ensureStyles() {
  if (document.querySelector('link[data-raven-tarot-style]')) return;
  const link = element('link', '', { rel: 'stylesheet', href: CSS_URL.href });
  link.dataset.ravenTarotStyle = '';
  document.head.append(link);
}

/**
 * Mount a free-form, upright-only tarot table.
 *
 * The returned API is immediate. Await `ready` for the deck result. `destroy()`
 * removes listeners and the mounted DOM; state is retained in localStorage.
 * `onClose` is optional and handles Escape and the miniature theatre door.
 * Pass `showClose: false` only when the host supplies another return control.
 * NIST's published physical-entropy pulses are the default random source.
 * `randomMode: 'webcrypto'` explicitly selects the local CSPRNG instead.
 * `shuffle()` is asynchronous and replaces the current table only on success.
 */
export function mountTarot(container, options = {}) {
  if (!(container instanceof Element)) throw new TypeError('A tarot container is required.');
  ensureStyles();

  const onClose = typeof options.onClose === 'function' ? options.onClose : null;
  const storageKey = options.storageKey || DEFAULT_STORAGE_KEY;
  const deckURL = new URL(options.deckUrl || DEFAULT_DECK_URL.href, document.baseURI);
  const controller = new AbortController();
  const { signal } = controller;
  const randomMode = options.randomMode ?? 'nist-beacon';
  if (!['nist-beacon', 'webcrypto'].includes(randomMode)) throw new TypeError('Unknown tarot random mode.');
  const randomSource = options.randomSource || (randomMode === 'webcrypto'
    ? createWebCryptoRandomSource()
    : createNistRandomSource({ signal }));
  if (typeof randomSource.intBelow !== 'function') throw new TypeError('A tarot random source must provide intBelow.');
  let deck = [];
  let byId = new Map();
  let state = { version: 1, order: [], drawn: [] };
  let stateReady = false;
  let pending = null;
  let destroyed = false;
  let loading = false;
  let randomizing = false;
  let leaving = false;
  let shuffleTimer = null;
  let leaveTimer = null;
  let suppressClickUntil = 0;
  let suppressClickId = null;
  let loadPromise;
  let candidate = null;
  let deckFocusId = null;
  let placedFocusId = null;
  let deckGeometry = null;
  let layoutSize = '';
  const slotNodes = new Map();

  const root = element('section', 'tarot-module', {
    'aria-label': '塔罗自由摆牌', tabindex: '-1',
  });
  root.dataset.randomSource = randomSource.kind || 'custom';
  root.dataset.randomState = 'idle';
  const roomScenery = element('div', 'tarot-room-scenery', { 'aria-hidden': 'true' });
  roomScenery.innerHTML = portraitSceneryMarkup();
  const roomForeground = element('div', 'tarot-room-foreground', { 'aria-hidden': 'true' });
  roomForeground.innerHTML = roomArtMarkup();
  const table = element('div', 'tarot-table', { 'aria-label': '自由解牌区' });
  const tableSurface = element('div', 'tarot-table__surface', { 'aria-hidden': 'true' });
  const placedLayer = element('div', 'tarot-table__cards', { role: 'group', 'aria-label': '已抽出的牌' });
  table.append(tableSurface, placedLayer);

  const controls = element('div', 'tarot-controls');
  const shuffleButton = element('button', 'tarot-moth', {
    type: 'button', 'aria-label': '重新洗牌并清空桌面',
  });
  shuffleButton.dataset.action = 'shuffle';
  const specimen = element('span', 'tarot-moth__specimen', { 'aria-hidden': 'true' });
  const plaque = element('span', 'tarot-moth__plaque');
  // Crop transparent export margins in SVG, keeping the original paper art.
  plaque.innerHTML = `<svg viewBox="86 115 1338 809" aria-hidden="true"><image href="${MOTH_PLAQUE_URL.href}" width="1510" height="1041"/><text x="754" y="838" text-anchor="middle" fill="#795b59" font-family="Georgia, serif" font-size="48" font-weight="600" letter-spacing="2">NOCTURNE</text></svg>`;
  const moth = element('span', 'tarot-moth__insect');
  moth.append(
    element('span', 'tarot-moth__wing tarot-moth__wing--left', { 'aria-hidden': 'true' }),
    element('span', 'tarot-moth__wing tarot-moth__wing--right', { 'aria-hidden': 'true' }),
    element('span', 'tarot-moth__body', { 'aria-hidden': 'true' }),
  );
  specimen.append(plaque, moth);
  shuffleButton.append(specimen);
  controls.append(shuffleButton);
  let returnButton = null;
  if (onClose && options.showClose !== false) {
    returnButton = element('button', 'tarot-return-door', {
      type: 'button', 'aria-label': '返回纸剧场主页并保留桌面',
    });
    const doorBase = element('img', 'tarot-return-door__base', {
      src: DOOR_CLOSED_URL.href, alt: '', draggable: 'false', 'aria-hidden': 'true',
    });
    const doorInterior = element('img', 'tarot-return-door__interior', {
      src: DOOR_OPEN_URL.href, alt: '', draggable: 'false', 'aria-hidden': 'true',
    });
    const revealDoorArt = () => {
      if (!destroyed && doorBase.complete && doorBase.naturalWidth > 0
        && doorInterior.complete && doorInterior.naturalWidth > 0) {
        returnButton.classList.add('is-art-ready');
      }
    };
    doorBase.addEventListener('load', revealDoorArt, { signal });
    doorInterior.addEventListener('load', revealDoorArt, { signal });
    returnButton.append(doorBase, doorInterior,
      element('span', 'tarot-return-door__leaf', { 'aria-hidden': 'true' }));
    revealDoorArt();
    returnButton.addEventListener('click', requestClose, { signal });
    controls.append(returnButton);
  }

  const deckDock = element('div', 'tarot-dock');
  const deckLayout = element('div', 'tarot-deck-layout', {
    role: 'group', 'aria-label': '单排待选牌，左右方向键选择，回车抽出；触屏按住横向滑选后向上拖出',
  });
  const deckTrack = element('div', 'tarot-deck-track');
  deckLayout.append(deckTrack);
  deckDock.append(deckLayout);
  const status = element('p', 'tarot-sr-only', { 'aria-live': 'polite', 'aria-atomic': 'true' });
  root.append(roomScenery, table, deckDock, controls, roomForeground, status);
  container.replaceChildren(root);

  function announce(message) {
    status.textContent = message;
  }

  function reducedMotion() {
    return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
  }

  function requestClose() {
    if (!onClose || destroyed || leaving) return;
    clearPointer(true);
    setCandidate(null);
    save();
    leaving = true;
    root.classList.add('is-leaving');
    shuffleButton.disabled = true;
    if (returnButton) returnButton.disabled = true;
    if (reducedMotion()) onClose();
    else leaveTimer = setTimeout(() => { if (!destroyed) onClose(); }, RETURN_DELAY);
  }

  function save() {
    if (!deck.length || !stateReady) return;
    try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch { /* Private browsing can disable storage. */ }
  }

  function clearRandomError() {
    root.classList.remove('has-random-error', 'has-load-error');
    root.dataset.randomState = 'ready';
    delete root.dataset.randomError;
    shuffleButton.dataset.action = 'shuffle';
    shuffleButton.setAttribute('aria-label', '重新洗牌并清空桌面');
  }

  function showRandomError(error, action) {
    root.classList.add('has-random-error', 'has-load-error');
    root.dataset.randomState = 'error';
    root.dataset.randomError = error.code || 'random-source-unavailable';
    shuffleButton.dataset.action = action;
    shuffleButton.setAttribute('aria-label', stateReady
      ? '随机数据暂不可用，桌面已保留，重试洗牌'
      : '随机数据暂不可用，重试准备牌组');
    announce(stateReady
      ? '随机数据暂时无法准备，原有桌面已保留。可以点击夜蛾重试。'
      : '随机数据暂时无法准备。可以点击夜蛾重试。');
  }

  async function restore() {
    const all = deck.map(card => card.id);
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(storageKey) || 'null'); } catch { /* A fresh table remains usable. */ }
    if (!saved || saved.version !== 1 || !Array.isArray(saved.order) || !Array.isArray(saved.drawn)) {
      return { version: 1, order: await shuffledWithSource(all, randomSource), drawn: [] };
    }
    const known = new Set(all);
    const seen = new Set();
    const order = saved.order.filter(id => {
      if (typeof id !== 'string' || !known.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    order.push(...await shuffledWithSource(all.filter(id => !seen.has(id)), randomSource));
    const drawnIds = new Set();
    const drawn = saved.drawn.filter(card => {
      if (!card || !known.has(card.id) || drawnIds.has(card.id)) return false;
      drawnIds.add(card.id);
      return true;
    }).map((card, index) => ({
      id: card.id,
      x: clamp(card.x),
      y: clamp(card.y),
      flipped: card.flipped === true,
      z: Number.isFinite(card.z) ? card.z : index + 1,
    }));
    drawn.sort((a, b) => a.z - b.z).forEach((card, index) => { card.z = index + 1; });
    return { version: 1, order, drawn };
  }

  function makeCard(id, kind, index) {
    const card = element('button', `tarot-card tarot-card--${kind}`, {
      type: 'button', tabindex: '-1',
      'aria-label': kind === 'deck'
        ? `第 ${index + 1} 张背面牌，左右键选择，回车抽出，或向上拖到桌面`
        : `已抽出的第 ${index + 1} 张牌，点击翻面，方向键移动，PageUp和PageDown选择其他牌`,
    });
    card.dataset.cardId = id;
    card.dataset.kind = kind;
    const inner = element('span', 'tarot-card__inner', { 'aria-hidden': 'true' });
    const back = element('span', 'tarot-card__back');
    const artwork = element('img', 'tarot-card__back-art', { src: BACK_URL.href, alt: '', draggable: 'false' });
    artwork.decoding = 'async';
    back.append(artwork);
    const front = element('span', 'tarot-card__front');
    inner.append(back, front);
    card.append(inner);
    if (kind === 'deck') {
      card.dataset.slot = String(index);
      card.style.zIndex = String(index + 1);
    }
    return card;
  }

  function applyFace(cardElement, card) {
    cardElement.classList.toggle('is-face-up', card.flipped);
    cardElement.setAttribute('aria-pressed', String(card.flipped));
    cardElement.setAttribute('aria-label', card.flipped
      ? '正位牌面，点击或回车翻回背面，方向键移动，PageUp和PageDown选择其他牌'
      : '背面牌，点击或回车翻开，方向键移动，PageUp和PageDown选择其他牌');
    if (!card.flipped) return;
    const front = cardElement.querySelector('.tarot-card__front');
    if (!front.firstChild) {
      const img = element('img', '', { src: byId.get(card.id).url, alt: '', draggable: 'false' });
      img.decoding = 'async';
      front.append(img);
    }
  }

  function positionCard(cardElement, card) {
    const availableWidth = Math.max(0, placedLayer.clientWidth - cardElement.offsetWidth);
    const availableHeight = Math.max(0, placedLayer.clientHeight - cardElement.offsetHeight);
    cardElement.style.left = `${clamp(card.x) * availableWidth}px`;
    cardElement.style.top = `${clamp(card.y) * availableHeight}px`;
    cardElement.style.zIndex = String(card.z);
  }

  function layoutPlaced() {
    // The taller card must still fit fully in the reading area on a short
    // viewport. This same measured size is used for pointer drop geometry.
    const maxWidth = Math.max(1, Math.min(placedLayer.clientWidth,
      placedLayer.clientHeight * CARD_ASPECT));
    root.style.setProperty('--tarot-max-card-width', `${maxWidth}px`);
    for (const cardElement of placedLayer.children) {
      const card = state.drawn.find(item => item.id === cardElement.dataset.cardId);
      if (card) positionCard(cardElement, card);
    }
  }

  function layoutDeck() {
    const width = deckTrack.clientWidth;
    if (!width || !root.clientHeight) return;
    const style = getComputedStyle(root);
    const contentHeight = Math.max(1, root.clientHeight - (parseFloat(style.paddingTop) || 0)
      - (parseFloat(style.paddingBottom) || 0) - (parseFloat(style.rowGap) || 0));
    const narrow = width < 580;
    const maxCardHeight = Math.max(1, parseFloat(style.getPropertyValue('--tarot-deck-max-height')) || (narrow ? 128 : 180));
    const preferredLift = Math.max(0, parseFloat(style.getPropertyValue('--tarot-deck-lift')) || (narrow ? 32 : 44));
    const dockHeight = Math.max(1, Math.round(Math.min(maxCardHeight + preferredLift + 10, contentHeight * 0.42)));
    root.style.setProperty('--tarot-dock-height', `${dockHeight}px`);
    const count = Math.max(1, state.order.length);
    const height = deckTrack.clientHeight || dockHeight;
    deckGeometry = singleRowGeometry(width, height, count, maxCardHeight, preferredLift);
    const { cardWidth, cardHeight, step, top, lift } = deckGeometry;
    for (const card of deckTrack.children) {
      const slot = Number(card.dataset.slot);
      // A stable narrow hit strip belongs to each card. Raised artwork cannot
      // steal adjacent targets. The full original order determines every slot,
      // including the empty holes left by drawn cards.
      card.style.left = `${slot * step}px`;
      card.style.top = `${top}px`;
      card.style.width = `${slot === count - 1 ? cardWidth : Math.min(cardWidth, step)}px`;
      card.style.height = `${cardHeight}px`;
      card.style.setProperty('--deck-card-width', `${cardWidth}px`);
      card.style.setProperty('--deck-card-height', `${cardHeight}px`);
      card.style.setProperty('--deck-card-lift', `${lift}px`);
    }
    root.dataset.deckRows = '1';
    root.dataset.deckColumns = String(state.order.length);
  }

  function layoutRoomDecorations() {
    const width = root.clientWidth, height = root.clientHeight;
    if (!width || !height) return;
    const portrait = width / height < 1.22;
    root.classList.toggle('is-portrait-room', portrait);
    const scale = portrait ? width / 1064 : Math.max(width / 1672, height / 941);
    const offset = portrait ? 0 : (width - 1672 * scale) / 2;
    root.style.setProperty('--portrait-art-height', `${450 * width / 1064}px`);
    const centerX = portrait ? 96 : Math.max(202, -offset / scale + 120);
    const doorWidth = portrait ? 180 * scale : Math.min(186, 188 * scale);
    const floor = portrait ? 323 : desktopFloorAt(centerX);
    const footHalfWidth = doorWidth * .39 / scale;
    const slope = portrait ? -.075
      : (desktopFloorAt(centerX + footHalfWidth) - desktopFloorAt(centerX - footHalfWidth)) / (2 * footHalfWidth);
    if (returnButton) {
      const doorHeight = doorWidth * 1226 / 1283;
      returnButton.style.width = `${doorWidth}px`;
      returnButton.style.left = `${offset + centerX * scale - doorWidth * .5}px`;
      // The real painted sill, rather than the transparent PNG canvas,
      // touches the junction. Its bottom edge takes the local wall slope.
      returnButton.style.top = `${floor * scale - doorHeight * .92}px`;
      returnButton.style.transform = `matrix(.95, ${slope}, 0, 1, 0, 0)`;
    }
    const mothWidth = portrait ? 186 * scale : Math.min(124, 124 * scale);
    const mothCenterX = portrait ? 964 : Math.min(1480, (width - offset) / scale - 132);
    const mothCenterY = portrait ? 240 : 158;
    shuffleButton.style.width = `${mothWidth}px`;
    shuffleButton.style.left = `${offset + mothCenterX * scale - mothWidth * .5}px`;
    shuffleButton.style.top = `${mothCenterY * scale - Math.max(44, mothWidth * 809 / 1338) * .5}px`;
    shuffleButton.style.transform = `matrix(.97, ${portrait ? .07 : .13}, 0, 1, 0, 0)`;
  }

  function layout() {
    const measure = () => [root.clientWidth, root.clientHeight, deckTrack.clientWidth,
      placedLayer.clientWidth, placedLayer.clientHeight].join(':');
    if (pending && layoutSize && measure() !== layoutSize) clearPointer(true);
    layoutRoomDecorations();
    layoutDeck();
    layoutPlaced();
    const nextSize = measure();
    if (pending && layoutSize && nextSize !== layoutSize) clearPointer(true);
    layoutSize = nextSize;
  }

  function syncTabStops() {
    const deckCards = [...deckTrack.children];
    if (!deckCards.some(node => node.dataset.cardId === deckFocusId)) deckFocusId = deckCards[0]?.dataset.cardId || null;
    for (const node of deckCards) node.tabIndex = node.dataset.cardId === deckFocusId ? 0 : -1;
    const placedCards = [...placedLayer.children];
    if (!placedCards.some(node => node.dataset.cardId === placedFocusId)) placedFocusId = placedCards.at(-1)?.dataset.cardId || null;
    for (const node of placedCards) node.tabIndex = node.dataset.cardId === placedFocusId ? 0 : -1;
  }

  function setCandidate(node) {
    if (candidate === node) return;
    candidate?.classList.remove('is-candidate');
    candidate = node || null;
    if (candidate) {
      candidate.classList.add('is-candidate');
      deckFocusId = candidate.dataset.cardId;
      syncTabStops();
    }
  }

  function handleFocus(event) {
    const node = event.target.closest?.('.tarot-card');
    if (!node || !root.contains(node)) return;
    if (node.dataset.kind === 'deck') {
      deckFocusId = node.dataset.cardId;
      if (!pending && node.matches(':focus-visible')) setCandidate(node);
    } else placedFocusId = node.dataset.cardId;
    syncTabStops();
  }

  function deckCardAt(clientX, clientY, nearest = false) {
    if (!deckGeometry || !slotNodes.size) return null;
    const bounds = deckTrack.getBoundingClientRect();
    const scaleX = bounds.width / deckTrack.clientWidth || 1;
    const scaleY = bounds.height / deckTrack.clientHeight || 1;
    const x = (clientX - bounds.left) / scaleX;
    const y = (clientY - bounds.top) / scaleY;
    const { top, cardHeight, lift, step } = deckGeometry;
    if (x < 0 || x > deckTrack.clientWidth || y < top - lift || y > top + cardHeight) return null;
    const slot = Math.max(0, Math.min(state.order.length - 1, step ? Math.floor(x / step) : 0));
    if (slotNodes.has(slot) || !nearest) return slotNodes.get(slot) || null;
    for (let distance = 1; distance < state.order.length; distance += 1) {
      if (slotNodes.has(slot + distance)) return slotNodes.get(slot + distance);
      if (slotNodes.has(slot - distance)) return slotNodes.get(slot - distance);
    }
    return null;
  }

  function hoverPointer(event) {
    if (event.pointerType === 'touch' || destroyed || loading || randomizing || leaving) return;
    if (!root.contains(event.target) || event.target.closest?.('.tarot-controls')) {
      setCandidate(null);
      return;
    }
    setCandidate(deckCardAt(event.clientX, event.clientY));
  }

  function render() {
    setCandidate(null);
    slotNodes.clear();
    const drawnIds = new Set(state.drawn.map(card => card.id));
    const backs = document.createDocumentFragment();
    // Keep the original slot after drawing. The hole shows where that paper
    // card was pulled out; other cards never slide under the pointer.
    state.order.forEach((id, index) => {
      if (!drawnIds.has(id)) {
        const node = makeCard(id, 'deck', index);
        slotNodes.set(index, node);
        backs.append(node);
      }
    });
    deckTrack.replaceChildren(backs);
    const placed = document.createDocumentFragment();
    state.drawn.forEach((card, index) => {
      const node = makeCard(card.id, 'placed', index);
      applyFace(node, card);
      placed.append(node);
    });
    placedLayer.replaceChildren(placed);
    syncTabStops();
    layout();
  }

  function nextZ() {
    return state.drawn.reduce((max, card) => Math.max(max, card.z), 0) + 1;
  }

  function cardNode(id) {
    return [...placedLayer.children].find(node => node.dataset.cardId === id);
  }

  function drawCard(id, position = { x: 0.5, y: 0.5 }, keyboard = false) {
    if (!byId.has(id) || state.drawn.some(card => card.id === id)) return false;
    const keepFocus = keyboard || document.activeElement?.dataset.cardId === id;
    state.drawn.push({ id, x: clamp(position.x), y: clamp(position.y), flipped: false, z: nextZ() });
    placedFocusId = id;
    render();
    save();
    announce(`一张背面牌已放入解牌区，共 ${state.drawn.length} 张。`);
    if (keepFocus) cardNode(id)?.focus({ preventScroll: true });
    return true;
  }

  function placedSize() {
    const existing = placedLayer.firstElementChild;
    if (existing) return existing.getBoundingClientRect();
    const measure = element('span', 'tarot-card tarot-card--placed', { 'aria-hidden': 'true' });
    measure.style.visibility = 'hidden';
    measure.style.pointerEvents = 'none';
    placedLayer.append(measure);
    const size = measure.getBoundingClientRect();
    measure.remove();
    return size;
  }

  function beginPointer(event) {
    if (pending || destroyed || loading || randomizing || leaving || event.button > 0 || event.isPrimary === false) return;
    if (event.target.closest?.('.tarot-controls')) return;
    const touch = event.pointerType === 'touch';
    let source = event.target.closest?.('.tarot-card');
    if (!source && deckLayout.contains(event.target)) source = deckCardAt(event.clientX, event.clientY, touch);
    if (!source || !root.contains(source)) return;
    // Only suppress the click emitted by the completed drag. A deliberate new
    // press, even immediately after dropping, must be able to flip the card.
    suppressClickUntil = 0;
    suppressClickId = null;
    const touchDeck = touch && source.dataset.kind === 'deck';
    if (touchDeck) setCandidate(null);
    else if (source.dataset.kind === 'deck') setCandidate(source);
    const rect = (source.dataset.kind === 'deck'
      ? source.querySelector('.tarot-card__inner') : source).getBoundingClientRect();
    const target = source.dataset.kind === 'deck' ? placedSize() : rect;
    const tableBounds = placedLayer.getBoundingClientRect();
    const tableScaleX = tableBounds.width / placedLayer.clientWidth || 1;
    const tableScaleY = tableBounds.height / placedLayer.clientHeight || 1;
    pending = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      source,
      id: source.dataset.cardId,
      kind: source.dataset.kind,
      downX: event.clientX,
      downY: event.clientY,
      scrubAnchorX: event.clientX,
      liftAnchorY: event.clientY,
      offsetX: event.clientX - rect.left,
      offsetY: event.clientY - rect.top,
      width: rect.width,
      height: rect.height,
      targetWidth: target.width / tableScaleX,
      targetHeight: target.height / tableScaleY,
      started: false,
      phase: touchDeck ? 'select' : 'press',
      ghost: null,
      ghostHost: root,
      captureTarget: touchDeck ? root : source,
    };
    if (touchDeck) {
      // The initial touch selects one card without drawing. Horizontal motion
      // chooses by relative steps, so a 78-card row remains usable on a phone.
      event.preventDefault();
      pending.width = target.width;
      pending.height = target.height;
      pending.offsetX = target.width / 2;
      pending.offsetY = target.height + TOUCH_PREVIEW_GAP;
      deckFocusId = source.dataset.cardId;
      syncTabStops();
      root.classList.add('is-touch-selecting');
      makeGhost(pending, true);
      positionGhost(pending, event.clientX, event.clientY);
    } else if (!touch) source.focus({ preventScroll: true });
    // Touch deck selection changes its source, so it captures on the root.
    // Other cards capture themselves to preserve their native click target.
    try { pending.captureTarget.setPointerCapture(event.pointerId); } catch { /* Window handlers remain available. */ }
  }

  function makeGhost(drag, preview = false) {
    drag.ghost?.remove();
    const ghost = drag.source.cloneNode(true);
    ghost.classList.add('tarot-card--ghost');
    ghost.classList.remove('is-candidate', 'is-preview-origin', 'is-drag-origin');
    ghost.classList.toggle('is-touch-preview', preview);
    ghost.removeAttribute('aria-label');
    ghost.setAttribute('aria-hidden', 'true');
    ghost.tabIndex = -1;
    ghost.style.zIndex = '2147483000';
    drag.ghostHost.append(ghost);
    drag.ghost = ghost;
    drag.source.classList.add(preview ? 'is-preview-origin' : 'is-drag-origin');
  }

  function ghostBounds(drag, clientX, clientY) {
    let left = clientX - drag.offsetX;
    let top = clientY - drag.offsetY;
    if (drag.pointerType === 'touch' && drag.kind === 'deck') {
      const host = drag.ghostHost.getBoundingClientRect();
      // Keep the full candidate visible above the finger near either edge.
      left = Math.max(host.left + 5, Math.min(left, host.right - drag.width - 5));
      top = Math.max(host.top + 5, top);
    }
    return { left, top, width: drag.width, height: drag.height };
  }

  function dropPosition(drag, clientX, clientY) {
    const paper = ghostBounds(drag, clientX, clientY);
    const bounds = placedLayer.getBoundingClientRect();
    const centerX = paper.left + paper.width / 2;
    const centerY = paper.top + paper.height / 2;
    if (centerX < bounds.left || centerX > bounds.right || centerY < bounds.top || centerY > bounds.bottom) return null;
    const targetWidth = drag.targetWidth * (bounds.width / placedLayer.clientWidth || 1);
    const targetHeight = drag.targetHeight * (bounds.height / placedLayer.clientHeight || 1);
    const availableWidth = Math.max(0, bounds.width - targetWidth);
    const availableHeight = Math.max(0, bounds.height - targetHeight);
    return {
      x: availableWidth ? clamp((centerX - bounds.left - targetWidth / 2) / availableWidth) : 0,
      y: availableHeight ? clamp((centerY - bounds.top - targetHeight / 2) / availableHeight) : 0,
    };
  }

  function positionGhost(drag, clientX, clientY) {
    const host = drag.ghostHost;
    const bounds = host.getBoundingClientRect();
    const style = getComputedStyle(host);
    // Convert viewport coordinates through the same animated dialog scale.
    const scaleX = bounds.width / (host.offsetWidth || bounds.width) || 1;
    const scaleY = bounds.height / (host.offsetHeight || bounds.height) || 1;
    const paper = ghostBounds(drag, clientX, clientY);
    drag.ghost.style.left = `${(paper.left - bounds.left) / scaleX - (parseFloat(style.borderLeftWidth) || 0) + host.scrollLeft}px`;
    drag.ghost.style.top = `${(paper.top - bounds.top) / scaleY - (parseFloat(style.borderTopWidth) || 0) + host.scrollTop}px`;
    drag.ghost.style.width = `${paper.width / scaleX}px`;
    drag.ghost.style.height = `${paper.height / scaleY}px`;
  }

  function startDrag(drag) {
    drag.started = true;
    drag.phase = 'drag';
    setCandidate(null);
    drag.source.classList.remove('is-preview-origin');
    drag.source.classList.add('is-drag-origin');
    if (drag.ghost) drag.ghost.classList.remove('is-touch-preview');
    else makeGhost(drag);
    root.classList.remove('is-touch-selecting');
    root.classList.add('is-dragging');
  }

  function selectTouchCard(drag, steps) {
    const available = [...slotNodes.values()];
    const index = available.indexOf(drag.source);
    const next = available[Math.max(0, Math.min(available.length - 1, index + steps))];
    if (!next || next === drag.source) return;
    drag.source.classList.remove('is-preview-origin');
    drag.source = next;
    drag.id = next.dataset.cardId;
    deckFocusId = drag.id;
    syncTabStops();
    makeGhost(drag, true);
  }

  function movePointer(event) {
    if (!pending) { hoverPointer(event); return; }
    if (pending.pointerId !== event.pointerId) return;
    if (pending.phase === 'select') {
      event.preventDefault();
      const dx = event.clientX - pending.scrubAnchorX;
      const dy = event.clientY - pending.liftAnchorY;
      const intent = touchIntent(dx, dy);
      if (intent.draw) startDrag(pending);
      else if (intent.steps) {
        selectTouchCard(pending, intent.steps);
        pending.scrubAnchorX += intent.steps * TOUCH_SCRUB_STEP;
        // Reset upward intent after a deliberate horizontal selection. A long
        // diagonal sweep must not unexpectedly turn into drawing a card.
        pending.liftAnchorY = event.clientY;
      }
      positionGhost(pending, event.clientX, event.clientY);
      if (!pending.started) return;
    }
    const dx = event.clientX - pending.downX;
    const dy = event.clientY - pending.downY;
    if (!pending.started) {
      if (Math.hypot(dx, dy) < 7) return;
      startDrag(pending);
    }
    event.preventDefault();
    positionGhost(pending, event.clientX, event.clientY);
    table.classList.toggle('is-drop-ready', Boolean(dropPosition(pending, event.clientX, event.clientY)));
  }

  function clearPointer(suppress = false) {
    if (!pending) return;
    const drag = pending;
    pending = null;
    if (suppress || drag.started) {
      suppressClickUntil = performance.now() + 500;
      suppressClickId = drag.id;
    }
    drag.ghost?.remove();
    drag.source.classList.remove('is-drag-origin', 'is-preview-origin');
    try { drag.captureTarget.releasePointerCapture(drag.pointerId); } catch { /* Capture may already be released. */ }
    root.classList.remove('is-dragging', 'is-touch-selecting');
    table.classList.remove('is-drop-ready');
    setCandidate(null);
  }

  function endPointer(event) {
    if (!pending || pending.pointerId !== event.pointerId) return;
    if (!pending.started) {
      const restoreHover = pending.pointerType === 'mouse' && pending.kind === 'deck';
      clearPointer(pending.phase === 'select');
      if (restoreHover) setCandidate(deckCardAt(event.clientX, event.clientY));
      return;
    }
    event.preventDefault();
    const drag = pending;
    const position = dropPosition(drag, event.clientX, event.clientY);
    clearPointer(true);
    if (!position) return;
    if (drag.kind === 'deck') drawCard(drag.id, position);
    else {
      const card = state.drawn.find(item => item.id === drag.id);
      if (!card) return;
      Object.assign(card, position, { z: nextZ() });
      const node = cardNode(card.id);
      if (node) positionCard(node, card);
      save();
    }
  }

  function handleClick(event) {
    if (loading || randomizing || leaving || destroyed) return;
    const node = event.target.closest?.('.tarot-card');
    if (!node || !root.contains(node)) return;
    if (performance.now() < suppressClickUntil && node.dataset.cardId === suppressClickId) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (node.dataset.kind !== 'placed') return;
    const card = state.drawn.find(item => item.id === node.dataset.cardId);
    if (!card) return;
    placedFocusId = card.id;
    syncTabStops();
    card.flipped = !card.flipped;
    card.z = nextZ();
    applyFace(node, card);
    node.style.zIndex = String(card.z);
    save();
    announce(card.flipped ? '牌面已翻开，保持正位。' : '牌已翻回背面。');
  }

  function handleKey(event) {
    suppressClickUntil = 0;
    suppressClickId = null;
    if (event.key === 'Escape') {
      if (pending) { clearPointer(true); event.preventDefault(); event.stopPropagation(); }
      else if (onClose) { requestClose(); event.preventDefault(); event.stopPropagation(); }
      return;
    }
    if (loading || randomizing || leaving || destroyed) return;
    const node = event.target.closest?.('.tarot-card');
    if (!node || !root.contains(node)) return;
    if (node.dataset.kind === 'deck' && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      // This is only a convenient initial position for keyboard users, not a
      // second random draw. Card identities already come from the shuffled row.
      const offset = state.drawn.length % 9;
      drawCard(node.dataset.cardId, {
        x: 0.35 + (offset % 3) * 0.15,
        y: 0.35 + Math.floor(offset / 3) * 0.15,
      }, true);
      return;
    }
    if (node.dataset.kind === 'deck') {
      const nodes = [...slotNodes.values()];
      const index = nodes.indexOf(node);
      const targets = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: nodes.length - 1 };
      if (Object.hasOwn(targets, event.key)) {
        event.preventDefault();
        const target = nodes[Math.max(0, Math.min(nodes.length - 1, targets[event.key]))];
        if (target) {
          setCandidate(target);
          target.focus({ preventScroll: true });
        }
      }
      return;
    }
    if (node.dataset.kind !== 'placed') return;
    if (event.key === 'PageUp' || event.key === 'PageDown') {
      event.preventDefault();
      const nodes = [...placedLayer.children];
      const index = nodes.indexOf(node) + (event.key === 'PageUp' ? -1 : 1);
      const target = nodes[Math.max(0, Math.min(nodes.length - 1, index))];
      if (target) {
        placedFocusId = target.dataset.cardId;
        syncTabStops();
        target.focus({ preventScroll: true });
      }
      return;
    }
    const movement = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (!movement) return;
    event.preventDefault();
    const card = state.drawn.find(item => item.id === node.dataset.cardId);
    if (!card) return;
    const step = event.shiftKey ? 0.1 : 0.025;
    card.x = clamp(card.x + movement[0] * step);
    card.y = clamp(card.y + movement[1] * step);
    card.z = nextZ();
    positionCard(node, card);
    save();
  }

  async function reshuffle() {
    if (loading || randomizing || !deck.length || destroyed || leaving) return { ok: false, reason: 'busy' };
    clearPointer(true);
    setCandidate(null);
    randomizing = true;
    root.classList.add('is-loading');
    root.classList.remove('is-shuffling');
    root.dataset.randomState = 'loading';
    root.setAttribute('aria-busy', 'true');
    shuffleButton.disabled = true;
    clearTimeout(shuffleTimer);
    try {
      const order = await shuffledWithSource(deck.map(card => card.id), randomSource);
      if (destroyed || leaving) return { ok: false, reason: 'cancelled' };
      // Commit only a complete permutation. Failed or cancelled entropy reads
      // must leave the current cards, faces, positions and saved game intact.
      state = { version: 1, order, drawn: [] };
      stateReady = true;
      deckFocusId = null;
      placedFocusId = null;
      render();
      save();
      clearRandomError();
      if (!reducedMotion()) {
        requestAnimationFrame(() => { if (!destroyed && !leaving) root.classList.add('is-shuffling'); });
        shuffleTimer = setTimeout(() => root.classList.remove('is-shuffling'), 660);
      }
      announce('已重新洗牌，所有牌均回到下方，保持正位。');
      return { ok: true, count: deck.length };
    } catch (error) {
      if (!destroyed && !leaving && error.name !== 'AbortError') showRandomError(error, 'shuffle');
      return { ok: false, reason: error.code || 'random-source-unavailable' };
    } finally {
      randomizing = false;
      if (!destroyed) {
        root.classList.remove('is-loading');
        root.setAttribute('aria-busy', 'false');
        shuffleButton.disabled = leaving || loading;
      }
    }
  }

  async function loadDeck() {
    if (destroyed || loading || leaving) return { ok: false, count: 0 };
    loading = true;
    root.classList.add('is-loading');
    root.classList.remove('has-load-error', 'has-random-error');
    root.dataset.loadState = 'loading';
    root.dataset.randomState = 'loading';
    root.setAttribute('aria-busy', 'true');
    shuffleButton.disabled = true;
    try {
      const response = await fetch(deckURL, { signal, cache: 'force-cache' });
      if (!response.ok) throw new Error('Deck unavailable');
      const json = await response.json();
      const cards = Array.isArray(json) ? json : json.cards;
      if (!Array.isArray(cards) || !cards.length) throw new Error('Deck empty');
      const seen = new Set();
      const validatedDeck = cards.map(card => {
        if (!card || typeof card.id !== 'string' || typeof card.src !== 'string' || seen.has(card.id)) throw new Error('Invalid deck');
        seen.add(card.id);
        const url = new URL(card.src, deckURL);
        if (url.origin !== deckURL.origin) throw new Error('Unexpected card origin');
        return { ...card, url: url.href };
      });
      if (destroyed) return { ok: false, count: 0 };
      deck = validatedDeck;
      byId = new Map(deck.map(card => [card.id, card]));
      const restored = await restore();
      if (destroyed || leaving) return { ok: false, count: 0 };
      state = restored;
      stateReady = true;
      render();
      save();
      root.dataset.loadState = 'ready';
      clearRandomError();
      shuffleButton.disabled = leaving;
      announce(`牌组已准备好，共 ${deck.length} 张，解牌区保留 ${state.drawn.length} 张。`);
      return { ok: true, count: deck.length };
    } catch (error) {
      if (!destroyed && error.name !== 'AbortError') {
        root.classList.add('has-load-error');
        root.dataset.loadState = 'error';
        if (error instanceof RandomSourceError) showRandomError(error, 'retry');
        else {
          shuffleButton.dataset.action = 'retry';
          shuffleButton.setAttribute('aria-label', '牌组未能载入，重新载入牌组');
          announce('牌组未能载入，请选择月蛾重新载入。');
        }
        shuffleButton.disabled = leaving;
      }
      return { ok: false, count: 0 };
    } finally {
      loading = false;
      root.classList.remove('is-loading');
      root.setAttribute('aria-busy', 'false');
    }
  }

  shuffleButton.addEventListener('click', () => {
    if (shuffleButton.dataset.action === 'retry') loadPromise = loadDeck();
    else reshuffle();
  }, { signal });
  root.addEventListener('pointerdown', beginPointer, { signal });
  root.addEventListener('click', handleClick, { signal });
  root.addEventListener('keydown', handleKey, { signal });
  root.addEventListener('focusin', handleFocus, { signal });
  root.addEventListener('focusout', event => {
    if (!pending && candidate === event.target) setCandidate(null);
  }, { signal });
  root.addEventListener('pointerleave', event => {
    if (!pending && event.pointerType !== 'touch') setCandidate(null);
  }, { signal });
  root.addEventListener('lostpointercapture', event => {
    if (pending?.pointerId === event.pointerId) clearPointer(true);
  }, { signal });
  window.addEventListener('pointermove', movePointer, { passive: false, signal });
  window.addEventListener('pointerup', endPointer, { passive: false, signal });
  window.addEventListener('pointercancel', event => {
    if (pending?.pointerId === event.pointerId) clearPointer(true);
  }, { signal });
  window.addEventListener('blur', () => { clearPointer(true); setCandidate(null); }, { signal });
  window.addEventListener('pagehide', save, { signal });
  const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(layout) : null;
  observer?.observe(root);
  observer?.observe(placedLayer);
  window.addEventListener('resize', layout, { signal });
  layoutRoomDecorations();
  loadPromise = loadDeck();

  return {
    get ready() { return loadPromise; },
    shuffle: reshuffle,
    getState() { return JSON.parse(JSON.stringify(state)); },
    getRandomInfo() { return randomSource.getInfo?.() || { kind: randomSource.kind || 'custom' }; },
    destroy() {
      if (destroyed) return;
      save();
      destroyed = true;
      clearPointer(true);
      clearTimeout(shuffleTimer);
      clearTimeout(leaveTimer);
      randomSource.dispose?.();
      observer?.disconnect();
      controller.abort();
      root.remove();
    },
  };
}

export default mountTarot;
