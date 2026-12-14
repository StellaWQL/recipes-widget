/* THE RAVEN · Every Day Holiday. Standalone, no build step. */
(function () {
  'use strict';

  var script = document.currentScript;
  var scriptURL = script && script.src ? script.src : new URL('./holiday/holiday.js', document.baseURI).href;
  var mounted = new WeakMap();
  var serial = 0;
  var DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

  function validDate(value) {
    if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
    var parts = value.split('-').map(Number);
    var date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2], 12));
    return date.getUTCFullYear() === parts[0] && date.getUTCMonth() === parts[1] - 1 && date.getUTCDate() === parts[2];
  }

  function plain(value, limit) {
    return typeof value === 'string' ? value.trim().slice(0, limit || 6000) : '';
  }

  function node(tag, className, text) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function safeLink(value) {
    try {
      var url = new URL(value, document.baseURI);
      return (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : null;
    } catch (_) { return null; }
  }

  function cleanData(raw) {
    if (!raw || raw.schemaVersion !== 1 || !raw.coverage || !validDate(raw.coverage.start) || !validDate(raw.coverage.end) || raw.coverage.start > raw.coverage.end || !Array.isArray(raw.events) || !raw.days || typeof raw.days !== 'object') {
      throw new Error('Invalid holiday calendar');
    }
    var byId = new Map();
    raw.events.forEach(function (entry) {
      if (!entry || typeof entry.id !== 'string' || !entry.id || !validDate(entry.date) || !plain(entry.name, 160) || byId.has(entry.id)) return;
      byId.set(entry.id, entry);
    });
    return { raw: raw, byId: byId, coverage: raw.coverage, days: raw.days };
  }

  function mount(options) {
    options = options || {};
    var trigger = typeof options.trigger === 'string' ? document.querySelector(options.trigger) : options.trigger;
    if (!trigger || typeof trigger.addEventListener !== 'function') throw new TypeError('RavenHoliday requires a trigger element.');
    if (mounted.has(trigger)) return mounted.get(trigger);

    var timezone = options.timezone || 'Asia/Shanghai';
    var formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
    var weekdayFormatter = new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', weekday: 'long' });
    var dataURL = new URL(options.dataUrl || './data/calendar.json', scriptURL).href;
    var assetsURL = options.assetBase ? new URL(String(options.assetBase).replace(/\/?$/, '/'), document.baseURI).href : new URL('./assets/', scriptURL).href;
    var artURL = new URL('holiday-tin.png', assetsURL).href;
    var cacheKey = 'raven.holiday.calendar.v1:' + dataURL;
    var id = 'raven-holiday-' + (++serial);
    var opened = false;
    var destroyed = false;
    var calendar = null;
    var loading = false;
    var offline = false;
    var failed = false;
    var loadPromise = null;
    var aborter = null;
    var midnightTimer = null;
    var reflowFrame = null;
    var previousFocus = null;
    var shownDate = '';
    var selectedId = '';
    var activeIndex = 0;
    var dayEvents = [];
    var lastFetch = 0;
    var lastDateCheck = 0;
    var originalAttributes = {};
    ['aria-expanded', 'aria-controls', 'aria-haspopup'].forEach(function (name) { originalAttributes[name] = trigger.getAttribute(name); });

    var root = node('div', 'raven-holiday');
    root.hidden = true;
    var panel = node('section', 'rh-panel');
    panel.id = id;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'false');
    panel.setAttribute('aria-labelledby', id + '-title');
    panel.style.setProperty('--rh-art', 'url("' + artURL.replace(/"/g, '%22') + '")');
    var art = node('img', 'rh-art');
    art.addEventListener('error', function () { if (!destroyed) panel.classList.add('rh-art-unavailable'); });
    art.addEventListener('load', function () { if (!destroyed) panel.classList.remove('rh-art-unavailable'); });
    art.src = artURL;
    art.alt = '';
    art.draggable = false;
    art.setAttribute('aria-hidden', 'true');
    panel.appendChild(art);
    var mobileArt = node('div', 'rh-mobile-art');
    mobileArt.setAttribute('aria-hidden', 'true');
    mobileArt.append(node('div', 'rh-mobile-middle'), node('div', 'rh-mobile-lid'), node('div', 'rh-mobile-base'));
    panel.appendChild(mobileArt);

    var closeButton = node('button', 'rh-close');
    closeButton.type = 'button';
    closeButton.title = '收起节日铁盒';
    closeButton.setAttribute('aria-label', '收起节日铁盒');
    panel.appendChild(closeButton);
    var brand = node('div', 'rh-brand', 'EVERY DAY HOLIDAY');
    panel.appendChild(brand);
    var layout = node('div', 'rh-layout');
    var identity = node('div', 'rh-identity');
    identity.tabIndex = 0;
    identity.setAttribute('role', 'region');
    identity.setAttribute('aria-label', '日期与节日简介');
    var dateLine = node('div', 'rh-date');
    var fullDate = node('div', 'rh-full-date');
    var lunar = node('div', 'rh-lunar');
    var title = node('h1', 'rh-title');
    title.id = id + '-title';
    var meta = node('div', 'rh-meta');
    var summary = node('p', 'rh-summary');
    identity.append(dateLine, fullDate, lunar, title, meta, summary);
    var reading = node('div', 'rh-reading');
    reading.tabIndex = 0;
    reading.setAttribute('role', 'region');
    reading.setAttribute('aria-label', '节日来历与习俗');
    var details = node('div', 'rh-details');
    var sources = node('div', 'rh-sources');
    var notice = node('p', 'rh-notice');
    notice.setAttribute('role', 'status');
    var retry = node('button', 'rh-retry', '再试一次');
    retry.type = 'button';
    retry.hidden = true;
    reading.append(details, sources, notice, retry);
    layout.append(identity, reading);
    panel.appendChild(layout);

    var tabs = node('div', 'rh-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', '同日节日');
    var tabButtons = [0, 1].map(function (index) {
      var button = node('button', 'rh-tab rh-tab-' + index);
      button.type = 'button';
      button.id = id + '-tab-' + index;
      button.setAttribute('role', 'tab');
      button.setAttribute('aria-controls', id + '-reading');
      var text = node('span', 'rh-tab-label');
      button.appendChild(text);
      button.addEventListener('click', function () {
        var next = Number(button.dataset.eventIndex);
        if (Number.isInteger(next) && dayEvents[next]) selectEvent(next, false);
      });
      tabs.appendChild(button);
      return button;
    });
    var previous = node('button', 'rh-turn rh-turn-previous', '‹');
    previous.type = 'button';
    previous.setAttribute('aria-label', '上一个节日');
    var next = node('button', 'rh-turn rh-turn-next', '›');
    next.type = 'button';
    next.setAttribute('aria-label', '下一个节日');
    var count = node('span', 'rh-sr-only');
    count.setAttribute('aria-live', 'polite');
    panel.append(tabs, previous, next, count);
    root.appendChild(panel);
    (options.panelHost || document.body).appendChild(root);
    details.id = id + '-reading';
    details.setAttribute('role', 'tabpanel');
    trigger.setAttribute('aria-controls', id);
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.setAttribute('aria-expanded', 'false');

    function dateAt(time) {
      var parts = formatter.formatToParts(new Date(time));
      var fields = {};
      parts.forEach(function (part) { fields[part.type] = part.value; });
      return fields.year + '-' + fields.month + '-' + fields.day;
    }

    function currentDate() {
      var override = typeof options.dateOverride === 'function' ? options.dateOverride() : options.dateOverride;
      if (override !== undefined && override !== null && override !== '') {
        if (override instanceof Date) return dateAt(override.getTime());
        if (!validDate(override)) throw new TypeError('Invalid holiday preview date.');
        return override;
      }
      return dateAt(Date.now());
    }

    function scheduleMidnight() {
      clearTimeout(midnightTimer);
      if (destroyed || options.dateOverride) return;
      var now = Date.now();
      var today = dateAt(now);
      var low = now;
      var high = now + 28 * 3600000;
      // Find the next local date boundary; do not assume the UTC date or a 24-hour civil day.
      while (high - low > 250) {
        var middle = Math.floor((low + high) / 2);
        if (dateAt(middle) === today) low = middle;
        else high = middle;
      }
      midnightTimer = setTimeout(function () { checkDate(true); }, Math.max(500, high - now + 300));
    }

    function lunarLabel(day) {
      if (!day || !day.lunar) return '';
      var label = typeof day.lunar === 'string' ? day.lunar : day.lunar.label;
      if (!plain(label)) return '';
      return /^农历/.test(label) ? label : '农历 ' + label;
    }

    function renderDate(day) {
      var parts = shownDate.split('-');
      dateLine.textContent = parts[1] + ' · ' + parts[2];
      var noon = new Date(shownDate + 'T12:00:00Z');
      fullDate.textContent = parts[0] + '年 ' + weekdayFormatter.format(noon) + (options.dateOverride ? ' · 日期预览' : '');
      lunar.textContent = lunarLabel(day);
      lunar.hidden = !lunar.textContent;
    }

    function clearReading() {
      details.replaceChildren();
      sources.replaceChildren();
      notice.textContent = '';
      notice.hidden = true;
      retry.hidden = true;
    }

    function renderState(heading, message, canRetry) {
      clearReading();
      title.textContent = heading;
      title.classList.add('rh-title-state');
      title.classList.remove('rh-title-long', 'rh-title-very-long');
      meta.textContent = '';
      summary.textContent = message;
      reading.hidden = !canRetry;
      if (canRetry) {
        details.appendChild(node('p', 'rh-state-copy', '节日资料暂时未能打开。联网后可以再试一次。'));
        retry.hidden = false;
      }
      layout.classList.add('rh-layout-state');
      tabs.hidden = true;
      previous.hidden = true;
      next.hidden = true;
      count.textContent = '';
    }

    function renderDay() {
      if (destroyed) return;
      var date = currentDate();
      var changed = date !== shownDate;
      if (changed) selectedId = '';
      shownDate = date;
      var day = calendar && calendar.days[shownDate];
      renderDate(day);
      if (!calendar) {
        renderState(loading ? '翻开今日' : '稍后再看', loading ? '正在翻开今天的节日资料。' : '今天的节日资料暂时无法打开。', !loading);
        return;
      }
      if (shownDate < calendar.coverage.start || shownDate > calendar.coverage.end) {
        var coverageText = shownDate < calendar.coverage.start ? '这份日历从 ' + calendar.coverage.start.replace(/-/g, ' / ') + ' 开始。' : '这份日历收录至 ' + calendar.coverage.end.replace(/-/g, ' / ') + '。';
        renderState('日历待续', coverageText + '当前日期的资料还未收录。', false);
        return;
      }
      dayEvents = day && Array.isArray(day.eventIds) ? day.eventIds.map(function (eventId) { return calendar.byId.get(eventId); }).filter(function (event) { return event && event.date === shownDate; }) : [];
      if (!dayEvents.length) {
        renderState('今日留白', '这一天暂时没有已收录的节日资料。', false);
        return;
      }
      var desired = selectedId || (day && day.featuredId);
      activeIndex = Math.max(0, dayEvents.findIndex(function (entry) { return entry.id === desired; }));
      renderEvent();
      if (changed) { reading.scrollTop = 0; identity.scrollTop = 0; }
    }

    function renderEvent() {
      var event = dayEvents[activeIndex];
      if (!event) return;
      selectedId = event.id;
      clearReading();
      layout.classList.remove('rh-layout-state');
      reading.hidden = false;
      title.classList.remove('rh-title-state');
      var name = plain(event.name, 160);
      title.textContent = name;
      title.classList.toggle('rh-title-long', Array.from(name).length > 8);
      title.classList.toggle('rh-title-very-long', Array.from(name).length > 15);
      meta.textContent = [plain(event.region, 100), plain(event.kind, 100)].filter(Boolean).join(' · ');
      summary.textContent = plain(event.summary, 3000);
      var sections = Array.isArray(event.details) ? event.details : [];
      sections.forEach(function (section) {
        if (!section) return;
        var text = typeof section === 'string' ? plain(section) : plain(section.text);
        if (!text) return;
        var block = node('section', 'rh-section');
        if (plain(section.heading, 100)) block.appendChild(node('h2', '', plain(section.heading, 100)));
        text.split(/\n{2,}/).forEach(function (paragraph) { block.appendChild(node('p', '', paragraph)); });
        details.appendChild(block);
      });
      if (!details.childElementCount) details.appendChild(node('p', '', '这一天的简介已列在节日名称下方。'));
      if (Array.isArray(event.sources)) {
        event.sources.forEach(function (source) {
          if (!source || !source.url) return;
          var href = safeLink(source.url);
          if (!href) return;
          var link = node('a', '', plain(source.name, 160) || '查看资料来源');
          link.href = href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          sources.appendChild(link);
        });
      }
      sources.hidden = !sources.childElementCount;
      if (offline) {
        notice.textContent = '暂时无法联网，已显示保存的节日资料。';
        notice.hidden = false;
      }
      var first = Math.floor(activeIndex / 2) * 2;
      tabButtons.forEach(function (button, slot) {
        var index = first + slot;
        var item = dayEvents[index];
        button.hidden = !item;
        if (!item) return;
        button.dataset.eventIndex = String(index);
        button.firstChild.textContent = plain(item.name, 160);
        button.title = plain(item.name, 160);
        button.setAttribute('aria-selected', String(index === activeIndex));
        button.setAttribute('aria-label', plain(item.name, 160) + '，第' + (index + 1) + '项，共' + dayEvents.length + '项');
        button.tabIndex = index === activeIndex ? 0 : -1;
        if (index === activeIndex) details.setAttribute('aria-labelledby', button.id);
      });
      tabs.hidden = false;
      previous.hidden = dayEvents.length <= 2;
      next.hidden = dayEvents.length <= 2;
      count.textContent = '当前为' + name + '，第' + (activeIndex + 1) + '项，共' + dayEvents.length + '项。';
    }

    function selectEvent(index, moveFocus) {
      if (!dayEvents.length) return;
      activeIndex = (index + dayEvents.length) % dayEvents.length;
      renderEvent();
      reading.scrollTop = 0;
      identity.scrollTop = 0;
      if (moveFocus) {
        var active = tabButtons.find(function (button) { return button.getAttribute('aria-selected') === 'true'; });
        if (active) active.focus({ preventScroll: true });
      }
    }

    function readCache() {
      try {
        var stored = localStorage.getItem(cacheKey);
        if (!stored) return;
        var cached = JSON.parse(stored);
        calendar = cleanData(cached.data);
      } catch (_) { /* No usable saved edition. */ }
    }

    function writeCache(raw) {
      try { localStorage.setItem(cacheKey, JSON.stringify({ savedAt: Date.now(), data: raw })); }
      catch (_) { /* A full/private storage area must not stop the calendar. */ }
    }

    function loadData(force) {
      if (destroyed) return Promise.resolve();
      if (loadPromise) return loadPromise;
      if (!force && calendar && lastFetch) return Promise.resolve();
      loading = true;
      failed = false;
      if (!calendar) renderDay();
      aborter = new AbortController();
      var requestAborter = aborter;
      var requestTimer = setTimeout(function () { requestAborter.abort(); }, 15000);
      loadPromise = fetch(dataURL, { cache: 'no-cache', credentials: 'same-origin', signal: requestAborter.signal })
        .then(function (response) {
          if (!response.ok) throw new Error('Holiday calendar request failed');
          return response.json();
        })
        .then(function (raw) {
          if (destroyed) return;
          calendar = cleanData(raw);
          offline = false;
          writeCache(raw);
        })
        .catch(function () {
          if (destroyed) return;
          failed = true;
          offline = !!calendar;
        })
        .finally(function () {
          clearTimeout(requestTimer);
          loading = false;
          lastFetch = Date.now();
          loadPromise = null;
          aborter = null;
          if (!destroyed) renderDay();
        });
      return loadPromise;
    }

    function position() {
      if (!opened || destroyed) return;
      var viewport = window.visualViewport;
      var vw = viewport ? viewport.width : window.innerWidth;
      var vh = viewport ? viewport.height : window.innerHeight;
      var vx = viewport ? viewport.offsetLeft : 0;
      var vy = viewport ? viewport.offsetTop : 0;
      var bounds = trigger.getBoundingClientRect();
      var mobile = vw < 720 || vh < 520;
      var margin = mobile ? 12 : 20;
      var width = mobile ? Math.min(440, vw - margin * 2) : Math.min(1060, vw - margin * 2, (vh - margin * 2) * 1477 / 1065);
      var height = mobile ? Math.min(vh - margin * 2, 780) : width * 1065 / 1477;
      var left = (vw - width) / 2;
      var top = (vh - height) / 2;
      var visibleTrigger = bounds.width > 0 && bounds.height > 0 && bounds.right > 0 && bounds.left < vw && bounds.bottom > 0 && bounds.top < vh;
      if (visibleTrigger && bounds.left < left + width && bounds.right > left && bounds.top < top + height && bounds.bottom > top) {
        var roomLeft = bounds.left - margin - 12;
        var roomRight = vw - bounds.right - margin - 12;
        if (roomLeft >= (mobile ? 232 : 520) || roomRight >= (mobile ? 232 : 520)) {
          if (roomLeft >= roomRight) { width = Math.min(width, roomLeft); left = margin; }
          else { width = Math.min(width, roomRight); left = vw - margin - width; }
          if (!mobile) { height = width * 1065 / 1477; top = (vh - height) / 2; }
        } else if (mobile) {
          var below = vh - bounds.bottom - margin - 12;
          var above = bounds.top - margin - 12;
          if (Math.max(above, below) >= 280) {
            height = Math.min(height, Math.max(above, below));
            top = below >= above ? bounds.bottom + 12 : margin;
          }
        }
      }
      panel.classList.toggle('rh-is-mobile', mobile);
      panel.style.setProperty('--rh-width', width + 'px');
      panel.style.setProperty('--rh-height', height + 'px');
      panel.style.width = width + 'px';
      panel.style.height = height + 'px';
      panel.style.left = (vx + Math.max(margin, left)) + 'px';
      panel.style.top = (vy + Math.max(margin, top)) + 'px';
    }

    function queuePosition() {
      if (reflowFrame !== null) return;
      reflowFrame = requestAnimationFrame(function () { reflowFrame = null; position(); });
    }

    function open() {
      if (destroyed || opened) return;
      previousFocus = document.activeElement;
      opened = true;
      root.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      renderDay();
      position();
      root.classList.add('rh-is-open');
      loadData(!lastFetch || failed || Date.now() - lastFetch > 6 * 3600000);
      requestAnimationFrame(function () { if (opened && !destroyed) closeButton.focus({ preventScroll: true }); });
    }

    function close(restoreFocus) {
      if (!opened) return;
      opened = false;
      root.hidden = true;
      root.classList.remove('rh-is-open');
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus !== false) {
        var focusTarget = previousFocus && previousFocus.isConnected ? previousFocus : trigger;
        if (focusTarget && typeof focusTarget.focus === 'function') focusTarget.focus({ preventScroll: true });
      }
    }

    function refresh() {
      if (destroyed) return Promise.resolve();
      renderDay();
      scheduleMidnight();
      return loadData(true);
    }

    function checkDate(forceLoad) {
      if (destroyed) return;
      var changed = currentDate() !== shownDate;
      if (changed) renderDay();
      scheduleMidnight();
      if (forceLoad || changed || (opened && Date.now() - lastFetch > 6 * 3600000)) loadData(true);
      lastDateCheck = Date.now();
    }

    function onTrigger(event) {
      if (event.defaultPrevented) return;
      event.preventDefault();
      if (opened) close(); else open();
    }
    function onOutside(event) {
      if (opened && !panel.contains(event.target) && !trigger.contains(event.target)) close(false);
    }
    function onFocusOutside(event) {
      // This is a non-modal panel: keyboard navigation may leave it freely.
      if (opened && !panel.contains(event.target) && !trigger.contains(event.target)) close(false);
    }
    function onKey(event) {
      if (opened && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }
    function onTabKey(event) {
      if (!dayEvents.length) return;
      var index;
      if (event.key === 'ArrowRight') index = activeIndex + 1;
      else if (event.key === 'ArrowLeft') index = activeIndex - 1;
      else if (event.key === 'Home') index = 0;
      else if (event.key === 'End') index = dayEvents.length - 1;
      else return;
      event.preventDefault();
      selectEvent(index, true);
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') checkDate(false);
    }
    function onFocus() { checkDate(false); }
    function onOnline() { refresh(); }

    closeButton.addEventListener('click', function () { close(); });
    retry.addEventListener('click', function () { refresh(); });
    previous.addEventListener('click', function () { selectEvent(activeIndex - 1, false); });
    next.addEventListener('click', function () { selectEvent(activeIndex + 1, false); });
    tabs.addEventListener('keydown', onTabKey);
    trigger.addEventListener('click', onTrigger);
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('focusin', onFocusOutside);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    window.addEventListener('resize', queuePosition, { passive: true });
    window.addEventListener('scroll', queuePosition, { passive: true });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', queuePosition);
      window.visualViewport.addEventListener('scroll', queuePosition);
    }
    // A suspended tab or a changed device clock can miss its midnight timer.
    var clockCheck = setInterval(function () {
      if (document.visibilityState === 'visible' && Date.now() - lastDateCheck >= 60000) checkDate(false);
    }, 60000);

    function destroy() {
      if (destroyed) return;
      close(false);
      destroyed = true;
      clearTimeout(midnightTimer);
      clearInterval(clockCheck);
      if (reflowFrame !== null) cancelAnimationFrame(reflowFrame);
      if (aborter) aborter.abort();
      trigger.removeEventListener('click', onTrigger);
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('focusin', onFocusOutside);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('resize', queuePosition);
      window.removeEventListener('scroll', queuePosition);
      if (window.visualViewport) {
        window.visualViewport.removeEventListener('resize', queuePosition);
        window.visualViewport.removeEventListener('scroll', queuePosition);
      }
      root.remove();
      Object.keys(originalAttributes).forEach(function (name) {
        if (originalAttributes[name] === null) trigger.removeAttribute(name);
        else trigger.setAttribute(name, originalAttributes[name]);
      });
      mounted.delete(trigger);
    }

    var api = Object.freeze({ open: open, close: close, destroy: destroy, refresh: refresh });
    mounted.set(trigger, api);
    readCache();
    renderDay();
    scheduleMidnight();
    loadData(true);
    return api;
  }

  window.RavenHoliday = Object.freeze({ mount: mount, version: '1.0.0' });
})();
