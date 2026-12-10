import { validDate, addDays, shanghaiToday, monthRange, shiftMonth, weekRange, overlaps, eventState, sortUpcoming, safeURL, homeDocumentName, buildICS } from './calendar-utils.mjs';

const $ = selector => document.querySelector(selector);
$('.home-link').href = new URL(`../${homeDocumentName(new URLSearchParams(location.search).get('home'))}`, import.meta.url).href;
const STORAGE_KEY = 'raven.pudong.exhibitions.favorites.v1';
const BATCH_SIZE = 18;
const today = shanghaiToday();
const state = { period: 'upcoming', month: today.slice(0, 7), day: null, query: '', venue: '', category: '', admission: '', limit: BATCH_SIZE };
const statusLabels = { ongoing: '展期内', upcoming: '待开展', ended: '已结束', cancelled: '已取消', postponed: '已延期', closed: '临时闭馆' };
const admissionLabels = { public: '公众可参观', trade: '限专业观众', unknown: '参观资格待确认' };
let database = { events: [], venues: [], coverage: [] };
let venues = new Map();
let favorites = new Set();
let storageAvailable = true;
let currentDetail = null;
let detailOpener = null;
let filtered = [];
let requestNumber = 0;
let controller;
let toastTimer;
let queryTimer;

try {
  const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  if (Array.isArray(stored)) favorites = new Set(stored.filter(item => typeof item === 'string').slice(0, 2000));
} catch { storageAvailable = false; }

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function text(value, maximum = 3000) {
  return typeof value === 'string' ? value.trim().slice(0, maximum) : '';
}

function dateLabel(date, includeYear = true) {
  if (!validDate(date)) return '日期待公布';
  const [year, month, day] = date.split('-').map(Number);
  return `${includeYear ? `${year}年` : ''}${month}月${day}日`;
}

function dateRange(event, includeYear = true) {
  if (event.startDate === event.endDate) return dateLabel(event.startDate, includeYear);
  const sameMonth = event.startDate.slice(0, 7) === event.endDate.slice(0, 7);
  const sameYear = event.startDate.slice(0, 4) === event.endDate.slice(0, 4);
  const end = sameMonth ? `${Number(event.endDate.slice(8))}日` : dateLabel(event.endDate, !sameYear || includeYear && !sameYear);
  return `${dateLabel(event.startDate, includeYear)} 至 ${end}`;
}

function timestamp(value) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '未提供';
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

function confidenceLabel(event) {
  return { venue: '场馆排期', organizer: '主办方公告', filing: '备案排期' }[event.dateConfidence] || '公开排期';
}

function normalize(data) {
  if (data.schemaVersion !== 1 || !Array.isArray(data.events) || !Array.isArray(data.venues)) throw new Error('Unsupported exhibition dataset');
  const seen = new Set();
  let omitted = 0;
  const events = [];
  for (const source of data.events) {
    if (!source || !text(source.id) || !text(source.title) || !validDate(source.startDate) || !validDate(source.endDate) || source.endDate < source.startDate) { omitted++; continue; }
    const id = text(source.id, 500);
    if (seen.has(id)) continue;
    seen.add(id);
    const admission = source.admission || {};
    events.push({
      id, title: text(source.title, 700), startDate: source.startDate, endDate: source.endDate,
      venueId: text(source.venueId, 200), category: text(source.category, 100) || '其他展会', organizer: text(source.organizer, 1000),
      officialUrl: safeURL(source.officialUrl), sourceUrl: safeURL(source.sourceUrl),
      sources: (Array.isArray(source.sources) ? source.sources : []).map(item => ({ label: text(item?.label, 300) || '原始资料', url: safeURL(item?.url) })).filter(item => item.url),
      admission: { type: ['public', 'trade'].includes(admission.type) ? admission.type : 'unknown', memo: text(admission.memo), priceText: text(admission.priceText, 500) || '未公布', registrationUrl: safeURL(admission.registrationUrl) },
      halls: text(source.halls, 300), status: ['cancelled', 'postponed'].includes(source.status) ? source.status : 'announced',
      dateConfidence: ['venue', 'organizer', 'filing'].includes(source.dateConfidence) ? source.dateConfidence : 'unknown',
      dateNote: text(source.dateNote), accessNote: text(source.accessNote), notes: text(source.notes, 6000), verifiedAt: text(source.verifiedAt, 100),
      closures: (Array.isArray(source.closures) ? source.closures : []).filter(item => item && validDate(item.startDate) && validDate(item.endDate) && item.endDate >= item.startDate).map(item => ({ startDate: item.startDate, endDate: item.endDate, reason: text(item.reason), sourceUrl: safeURL(item.sourceUrl) })),
    });
  }
  events.sort((a, b) => a.startDate.localeCompare(b.startDate) || a.endDate.localeCompare(b.endDate) || a.title.localeCompare(b.title, 'zh-CN'));
  return {
    events, omitted, generatedAt: text(data.generatedAt, 100),
    venues: data.venues.filter(item => item && text(item.id)).map(item => ({ id: text(item.id, 200), name: text(item.name, 300) || '场馆待确认', shortName: text(item.shortName, 100), address: text(item.address, 600), district: text(item.district, 100), officialUrl: safeURL(item.officialUrl) })),
    coverage: (Array.isArray(data.coverage) ? data.coverage : []).filter(item => item && typeof item === 'object'),
  };
}

function venueFor(event) { return venues.get(event.venueId) || { name: '场馆待确认', address: '' }; }

function baseMatch(event) {
  if (state.venue && event.venueId !== state.venue) return false;
  if (state.category && event.category !== state.category) return false;
  if (state.admission && event.admission.type !== state.admission) return false;
  if (state.query) {
    const haystack = `${event.title} ${event.organizer} ${event.category} ${venueFor(event).name}`.toLocaleLowerCase();
    if (!state.query.toLocaleLowerCase().split(/\s+/).every(word => haystack.includes(word))) return false;
  }
  return true;
}

function periodMatch(event) {
  const status = eventState(event, today);
  if (state.period === 'favorites') return favorites.has(event.id);
  if (state.period === 'all') return true;
  if (status === 'cancelled' || status === 'postponed') return false;
  if (state.period === 'ongoing') return status === 'ongoing';
  if (state.period === 'week') { const range = weekRange(today); return overlaps(event, range.start, range.end); }
  if (state.period === 'month') { const range = monthRange(state.month); return overlaps(event, range.start, range.end); }
  if (state.period === 'day') return overlaps(event, state.day);
  return event.endDate >= today;
}

function makeBadge(label, kind = '') { return element('span', `badge${kind ? ` ${kind}` : ''}`, label); }

function bookmarkSVG() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 18 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M3 2h12v20l-6-4-6 4Z');
  svg.append(path);
  return svg;
}

function announce(message) {
  const toast = $('#toast');
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}

function toggleFavorite(event) {
  const adding = !favorites.has(event.id);
  if (adding) favorites.add(event.id); else favorites.delete(event.id);
  let saved = false;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...favorites])); storageAvailable = true; saved = true; }
  catch { storageAvailable = false; }
  renderResults();
  renderCalendar();
  updateFavoriteCount();
  renderCoverage();
  if (currentDetail?.id === event.id) renderDetailActions(event);
  announce(saved ? (adding ? '已夹入收藏页' : '已从收藏页取下') : '本次浏览已记住；当前浏览器无法保存收藏。');
}

function favoriteButton(event) {
  const button = element('button', 'favorite-button');
  button.type = 'button';
  button.dataset.favoriteId = event.id;
  button.setAttribute('aria-label', `${favorites.has(event.id) ? '取消收藏' : '收藏'}：${event.title}`);
  button.setAttribute('aria-pressed', String(favorites.has(event.id)));
  button.append(bookmarkSVG());
  button.addEventListener('click', () => {
    toggleFavorite(event);
    const replacement = [...document.querySelectorAll('[data-favorite-id]')].find(item => item.dataset.favoriteId === event.id);
    (replacement || $('#results-heading')).focus({ preventScroll: true });
  });
  return button;
}

function eventRow(event) {
  const status = eventState(event, today);
  const row = element('article', `event-row${['cancelled', 'postponed', 'ended'].includes(status) ? ' is-inactive' : ''}`);
  const date = element('div', 'event-date');
  date.setAttribute('aria-label', dateRange(event));
  if (event.startDate.slice(0, 4) !== today.slice(0, 4)) date.append(element('span', 'date-year', event.startDate.slice(0, 4)));
  date.append(element('span', 'date-month', `${Number(event.startDate.slice(5, 7))}月`));
  date.append(element('strong', 'date-day', event.startDate.slice(8)));
  const sameMonth = event.startDate.slice(0, 7) === event.endDate.slice(0, 7);
  date.append(element('span', 'date-end', event.startDate === event.endDate ? '当日' : `至 ${sameMonth ? Number(event.endDate.slice(8)) : `${Number(event.endDate.slice(5, 7))}.${Number(event.endDate.slice(8))}`}日`));
  const main = element('div', 'event-main');
  const title = element('button', 'event-title', event.title);
  title.type = 'button';
  title.dataset.detailId = event.id;
  title.setAttribute('aria-haspopup', 'dialog');
  title.addEventListener('click', () => openDetail(event, title));
  const meta = element('p', 'event-meta');
  meta.append(element('span', '', venueFor(event).shortName || venueFor(event).name), element('span', '', event.category));
  const badges = element('div', 'event-badges');
  if (status !== 'upcoming') badges.append(makeBadge(statusLabels[status], status));
  badges.append(makeBadge(admissionLabels[event.admission.type], event.admission.type));
  if (event.dateConfidence === 'filing') badges.append(makeBadge('备案排期', 'filing'));
  if (event.accessNote) badges.append(makeBadge('有入场说明'));
  main.append(title, meta, badges);
  if (status === 'closed') {
    const closure = event.closures.find(item => item.startDate <= today && item.endDate >= today);
    main.append(element('p', 'event-access-note', `闭馆至 ${dateLabel(closure.endDate, false)}，请先查看场馆公告。`));
  }
  row.append(date, main, favoriteButton(event));
  return row;
}

function rangeCaption() {
  if (state.period === 'ongoing') return `${dateLabel(today)} · 展期内`;
  if (state.period === 'week') { const range = weekRange(today); return `${dateLabel(range.start)} 至 ${dateLabel(range.end, range.start.slice(0, 4) !== range.end.slice(0, 4))}`; }
  if (state.period === 'month') return `${Number(state.month.slice(0, 4))}年${Number(state.month.slice(5))}月`;
  if (state.period === 'day') return dateLabel(state.day);
  if (state.period === 'favorites') return '已夹入收藏页的展会';
  if (state.period === 'all') return '当前已收录的全部日期';
  return `${dateLabel(today)}起 · 即将开展与展期内`;
}

function updateFavoriteCount() {
  $('#favorite-count').textContent = String(database.events.filter(event => favorites.has(event.id)).length);
}

function renderResults() {
  filtered = database.events.filter(event => baseMatch(event) && periodMatch(event));
  const useUpcomingOrder = ['upcoming', 'ongoing', 'week'].includes(state.period)
    || state.period === 'month' && monthRange(state.month).end >= today
    || state.period === 'day' && state.day >= today;
  if (useUpcomingOrder) filtered = sortUpcoming(filtered, today);
  const list = $('#event-list');
  list.replaceChildren(...filtered.slice(0, state.limit).map(eventRow));
  list.setAttribute('aria-busy', 'false');
  $('#range-caption').textContent = rangeCaption();
  $('#results-heading').textContent = `${filtered.length} 条排期`;
  $('#no-results').hidden = filtered.length > 0;
  const more = $('#load-more');
  more.hidden = filtered.length <= state.limit;
  more.textContent = `继续展开 · 还有 ${Math.max(0, filtered.length - state.limit)} 条排期`;
  const exportable = filtered.filter(event => event.status !== 'postponed');
  $('#export-filtered').disabled = !exportable.length;
  $('#export-filtered').textContent = exportable.length ? `存入日历 · ${exportable.length} 条排期` : '存入日历';
  $('#export-filtered').setAttribute('aria-label', `将当前筛选结果的 ${exportable.length} 条排期导出为日历文件`);
  const summary = [];
  if (state.query) summary.push(`关键词「${state.query}」`);
  if (state.venue) summary.push(venues.get(state.venue)?.name || '指定场馆');
  if (state.category) summary.push(state.category);
  if (state.admission) summary.push(admissionLabels[state.admission]);
  $('#selection-summary').hidden = !summary.length;
  $('#selection-summary').textContent = summary.join(' · ');
  $('#result-footnote').textContent = filtered.length ? `已显示 ${Math.min(state.limit, filtered.length)} 条排期。点展名查看开放与预约信息，点书签收藏。` : '';
  for (const button of document.querySelectorAll('[data-period]')) {
    button.setAttribute('aria-pressed', String(state.period === button.dataset.period));
    if (button.dataset.period === 'month') button.textContent = state.period === 'month' && state.month !== today.slice(0, 7) ? `${Number(state.month.slice(5))}月` : '本月';
  }
}

function monthOptionList() {
  const dataMonths = database.events.flatMap(event => [event.startDate.slice(0, 7), event.endDate.slice(0, 7)]);
  const all = [state.month, today.slice(0, 7), ...dataMonths].sort();
  let minimum = all[0], maximum = all.at(-1);
  // Keep malformed/very distant records from producing thousands of select options.
  if (Number(maximum.slice(0, 4)) - Number(minimum.slice(0, 4)) > 8) { minimum = shiftMonth(today.slice(0, 7), -24); maximum = shiftMonth(today.slice(0, 7), 48); }
  const months = [];
  let month = minimum;
  while (month <= maximum && months.length < 120) { months.push(month); month = shiftMonth(month, 1); }
  if (!months.includes(state.month)) months.push(state.month);
  const select = $('#month-select');
  select.replaceChildren(...months.sort().map(value => {
    const option = element('option', '', `${Number(value.slice(0, 4))}年 ${Number(value.slice(5))}月`);
    option.value = value;
    return option;
  }));
  select.value = state.month;
}

function renderCalendar() {
  monthOptionList();
  const range = monthRange(state.month);
  const startWeekday = new Date(`${range.start}T00:00:00Z`).getUTCDay();
  const gridStart = addDays(range.start, -((startWeekday + 6) % 7));
  const relevant = database.events.filter(event => baseMatch(event) && event.status === 'announced' && (state.period !== 'favorites' || favorites.has(event.id)));
  const monthEvents = relevant.filter(event => overlaps(event, range.start, range.end));
  const lastDay = Number(range.end.slice(8));
  const cellCount = Math.ceil((((startWeekday + 6) % 7) + lastDay) / 7) * 7;
  const cells = [];
  for (let index = 0; index < cellCount; index++) {
    const date = addDays(gridStart, index);
    const count = relevant.filter(event => overlaps(event, date)).length;
    const classes = ['calendar-day', date.slice(0, 7) !== state.month ? 'outside' : '', date === today ? 'today' : '', count ? 'has-events' : '', state.day === date && state.period === 'day' ? 'selected' : ''].filter(Boolean).join(' ');
    const button = element('button', classes);
    button.type = 'button';
    button.dataset.date = date;
    button.setAttribute('aria-label', `${dateLabel(date)}，${count} 条排期${date === today ? '，今天' : ''}`);
    button.setAttribute('aria-pressed', String(state.day === date && state.period === 'day'));
    if (date === today) button.setAttribute('aria-current', 'date');
    button.append(element('span', '', Number(date.slice(8))), element('small', '', count || ''));
    button.addEventListener('click', () => {
      state.day = date; state.month = date.slice(0, 7); state.period = 'day'; state.limit = BATCH_SIZE;
      render();
      [...$('#calendar-grid').children].find(node => node.dataset.date === date)?.focus({ preventScroll: true });
    });
    cells.push(button);
  }
  $('#calendar-grid').replaceChildren(...cells);
  $('#calendar-context').textContent = `${Number(state.month.slice(5))}月${state.venue || state.query || state.category || state.admission ? '筛选后有' : '已收录'} ${monthEvents.length} 条排期。跨日展会会显示在每个展期日期内。`;
}

function render() { renderResults(); renderCalendar(); updateFavoriteCount(); }

function clearFilters() {
  clearTimeout(queryTimer);
  state.query = ''; state.venue = ''; state.category = ''; state.admission = ''; state.limit = BATCH_SIZE;
  $('#search-input').value = ''; $('#clear-search').hidden = true;
  $('#venue-filter').value = ''; $('#category-filter').value = ''; $('#admission-filter').value = '';
  render();
}

function externalLink(label, url, className = '') {
  const safe = safeURL(url);
  if (!safe) return null;
  const link = element('a', className, label);
  link.href = safe; link.target = '_blank'; link.rel = 'noopener noreferrer';
  return link;
}

function sourceList(event) {
  const list = [...event.sources];
  for (const closure of event.closures) if (closure.sourceUrl) list.push({ label: '场馆临时闭馆公告', url: closure.sourceUrl });
  if (event.sourceUrl && !list.some(item => item.url === event.sourceUrl)) list.unshift({ label: confidenceLabel(event), url: event.sourceUrl });
  if (event.officialUrl && !list.some(item => item.url === event.officialUrl)) list.push({ label: '展会官方网站', url: event.officialUrl });
  return list.filter((item, index) => list.findIndex(other => other.url === item.url) === index);
}

function openDetail(event, opener) {
  currentDetail = event; detailOpener = opener;
  const venue = venueFor(event);
  const status = eventState(event, today);
  $('#detail-title').textContent = event.title;
  $('#detail-dates').textContent = dateRange(event);
  $('#detail-badges').replaceChildren(makeBadge(statusLabels[status], status), makeBadge(event.category), makeBadge(confidenceLabel(event), event.dateConfidence === 'filing' ? 'filing' : ''));
  const fields = [
    ['场馆', venue.name], ['地址', venue.address || '来源未提供详细地址'], ['展厅', event.halls || '未公布'],
    ['观众资格', admissionLabels[event.admission.type]], ['参观说明', event.admission.memo || '来源未说明参观资格，请查看主办方的观众登记说明。'],
    ['票价', event.admission.priceText], ['主办方', event.organizer || '来源未注明'], ['排期依据', confidenceLabel(event)],
  ];
  const fieldsContainer = $('#detail-fields');
  fieldsContainer.replaceChildren(...fields.flatMap(([label, value]) => [element('dt', '', label), element('dd', '', value)]));
  const notes = [event.dateConfidence === 'filing' ? '此条为备案排期，实际举办日期仍需核对主办方公告。' : '', event.dateNote, event.accessNote,
    ...event.closures.map(closure => `临时闭馆 ${dateLabel(closure.startDate)} 至 ${dateLabel(closure.endDate)}\n${closure.reason || '请核对场馆公告。'}`), event.notes].filter(Boolean);
  $('#detail-notes').hidden = !notes.length;
  $('#detail-notes').textContent = [...new Set(notes)].join('\n\n');
  renderDetailActions(event);
  const sources = sourceList(event);
  $('#detail-source-list').replaceChildren(...sources.map(source => { const item = element('li'); item.append(externalLink(source.label, source.url)); return item; }));
  if (!sources.length) $('#detail-source-list').append(element('li', '', '本条未提供可打开的来源链接。'));
  $('#detail-verified').textContent = `资料核验 ${timestamp(event.verifiedAt)}（北京时间）。展期内不等于全天开放，请核对开放时段和预约条件。`;
  const dialog = $('#event-dialog');
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  document.body.dataset.modalOpen = 'true';
  $('#close-detail').focus({ preventScroll: true });
}

function renderDetailActions(event) {
  const actions = $('#detail-actions');
  const save = element('button', 'paper-button', favorites.has(event.id) ? '已收藏 · 取下书签' : '夹入收藏页');
  save.type = 'button'; save.setAttribute('aria-pressed', String(favorites.has(event.id)));
  save.addEventListener('click', () => { toggleFavorite(event); $('#detail-actions button')?.focus({ preventScroll: true }); });
  const calendar = element('button', 'paper-button', event.status === 'postponed' ? '延期日期待确认' : '存入日历');
  calendar.type = 'button'; calendar.disabled = event.status === 'postponed';
  calendar.addEventListener('click', () => downloadCalendar([event]));
  const nodes = [save, calendar];
  const registration = externalLink('查看预约 / 登记', event.admission.registrationUrl, 'paper-button');
  const website = externalLink('展会官网', event.officialUrl, 'paper-button');
  if (registration) nodes.push(registration);
  if (website && event.officialUrl !== event.admission.registrationUrl) nodes.push(website);
  actions.replaceChildren(...nodes);
}

function downloadCalendar(events) {
  const eligible = events.filter(event => event.status !== 'postponed');
  if (!eligible.length) { announce('这些展会的延期日期仍待确认。'); return; }
  const blob = new Blob([buildICS(eligible, database.venues)], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = element('a');
  link.href = url; link.download = `浦东展期-${eligible.length === 1 ? eligible[0].startDate : state.month}.ics`;
  document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
  announce(`已导出 ${eligible.length} 条排期。日历文件不会自动同步之后的变更。`);
}

function renderCoverage() {
  const generated = new Date(database.generatedAt);
  const validStamp = Number.isFinite(generated.getTime());
  if (validStamp) {
    const date = shanghaiToday(generated);
    $('#stamp-date').textContent = `${date.slice(5, 7)}·${date.slice(8)}`;
    $('#stamp-year').textContent = date.slice(0, 4);
  } else { $('#stamp-date').textContent = '待核验'; $('#stamp-year').textContent = '公开排期'; }
  $('#source-updated').textContent = `更新 ${timestamp(database.generatedAt)}`;
  const sourceNodes = database.coverage.map(source => {
    const row = element('div', 'coverage-item');
    const link = externalLink(text(source.label, 300) || '资料来源', source.url);
    row.append(link || element('span', '', text(source.label, 300) || '资料来源'));
    const manual = text(source.id, 100).startsWith('manual-');
    const healthy = manual || ['ok', 'success', 'healthy', 'current', 'verified', 'manual'].includes(source.status);
    row.append(element('span', `coverage-state${healthy ? '' : ' warning'}`, manual ? '人工补充' : healthy ? '已取得资料' : '部分资料待更新'));
    if (text(source.scope)) row.append(element('p', '', text(source.scope)));
    row.append(element('p', '', `最近成功更新 ${timestamp(source.lastSuccessAt)}`));
    return row;
  });
  $('#coverage-list').replaceChildren(...sourceNodes);
  const notices = [];
  if (!validStamp) notices.push('资料更新时间未提供，请打开条目中的官方来源核对。');
  else if (Date.parse(`${today}T00:00:00Z`) - generated.getTime() > 7 * 86400000) notices.push(`这份排期更新于 ${timestamp(database.generatedAt)}，请核对近期变更。`);
  if (database.omitted) notices.push('部分记录的日期资料不完整，暂未放入日历。');
  if (database.coverage.some(source => !text(source.id, 100).startsWith('manual-') && ['partial', 'failed', 'error', 'stale'].includes(source.status))) notices.push('部分来源尚未完整更新，当前展示已取得的排期。可在页底查看覆盖范围。');
  if (!storageAvailable) notices.push('当前浏览器无法长期保存收藏，本次浏览仍可使用收藏标记。');
  $('#data-notice').hidden = !notices.length;
  $('#data-notice').textContent = notices.join(' ');
}

function populateSelects() {
  const used = new Set(database.events.map(event => event.venueId));
  const venueOptions = database.venues.filter(venue => used.has(venue.id)).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')).map(venue => { const option = element('option', '', venue.shortName || venue.name); option.value = venue.id; return option; });
  const categoryOptions = [...new Set(database.events.map(event => event.category))].sort((a, b) => a.localeCompare(b, 'zh-CN')).map(category => { const option = element('option', '', category); option.value = category; return option; });
  const venueDefault = element('option', '', '全部场馆'); venueDefault.value = '';
  const categoryDefault = element('option', '', '全部行业'); categoryDefault.value = '';
  $('#venue-filter').replaceChildren(venueDefault, ...venueOptions);
  $('#category-filter').replaceChildren(categoryDefault, ...categoryOptions);
  if (!venueOptions.some(option => option.value === state.venue)) state.venue = '';
  if (!categoryOptions.some(option => option.value === state.category)) state.category = '';
  $('#venue-filter').value = state.venue; $('#category-filter').value = state.category;
}

async function loadData() {
  const currentRequest = ++requestNumber;
  controller?.abort(); controller = new AbortController();
  const activeController = controller;
  const timeout = setTimeout(() => activeController.abort(), 12000);
  $('#load-error').hidden = true;
  $('#event-list').setAttribute('aria-busy', 'true');
  try {
    const response = await fetch(new URL('./data/exhibitions.json', import.meta.url), { cache: 'no-cache', signal: activeController.signal });
    if (!response.ok) throw new Error(`Data HTTP ${response.status}`);
    const parsed = normalize(await response.json());
    if (currentRequest !== requestNumber) return;
    database = parsed; venues = new Map(database.venues.map(venue => [venue.id, venue]));
    populateSelects(); renderCoverage(); render();
    $('#book-columns').hidden = false;
  } catch (error) {
    if (currentRequest !== requestNumber) return;
    $('#book-columns').hidden = true; $('#load-error').hidden = false;
    $('#results-heading').textContent = '资料未能载入';
    $('#event-list').setAttribute('aria-busy', 'false');
  } finally { clearTimeout(timeout); }
}

$('#search-form').addEventListener('submit', event => { event.preventDefault(); clearTimeout(queryTimer); state.query = $('#search-input').value.trim(); state.limit = BATCH_SIZE; render(); });
$('#search-input').addEventListener('input', event => {
  clearTimeout(queryTimer); $('#clear-search').hidden = !event.target.value;
  queryTimer = setTimeout(() => { state.query = event.target.value.trim(); state.limit = BATCH_SIZE; render(); }, 140);
});
$('#clear-search').addEventListener('click', () => { clearTimeout(queryTimer); $('#search-input').value = ''; state.query = ''; state.limit = BATCH_SIZE; $('#clear-search').hidden = true; render(); $('#search-input').focus(); });
for (const [selector, key] of [['#venue-filter', 'venue'], ['#category-filter', 'category'], ['#admission-filter', 'admission']]) {
  $(selector).addEventListener('change', event => { state[key] = event.target.value; state.limit = BATCH_SIZE; render(); });
}
for (const button of document.querySelectorAll('[data-period]')) {
  button.addEventListener('click', () => { state.period = button.dataset.period; state.day = null; state.limit = BATCH_SIZE; if (state.period === 'month' || state.period === 'week' || state.period === 'ongoing') state.month = today.slice(0, 7); render(); });
}
function changeMonth(month) { state.month = month; state.period = 'month'; state.day = null; state.limit = BATCH_SIZE; render(); }
$('#previous-month').addEventListener('click', () => changeMonth(shiftMonth(state.month, -1)));
$('#next-month').addEventListener('click', () => changeMonth(shiftMonth(state.month, 1)));
$('#this-month').addEventListener('click', () => changeMonth(today.slice(0, 7)));
$('#month-select').addEventListener('change', event => changeMonth(event.target.value));
$('#reset-filters').addEventListener('click', clearFilters);
$('#empty-reset').addEventListener('click', () => { state.period = 'upcoming'; state.day = null; state.month = today.slice(0, 7); clearFilters(); });
$('#load-more').addEventListener('click', () => {
  const previousCount = Math.min(state.limit, filtered.length);
  state.limit += BATCH_SIZE;
  renderResults();
  $('#event-list').querySelectorAll('.event-title')[previousCount]?.focus();
});
$('#calendar-toggle').addEventListener('click', () => {
  const open = $('#calendar-panel').dataset.open !== 'true';
  $('#calendar-panel').dataset.open = String(open);
  $('#calendar-toggle').setAttribute('aria-expanded', String(open));
  $('#calendar-toggle').textContent = open ? '收起月历' : '展开月历';
});
$('#export-filtered').addEventListener('click', () => downloadCalendar(filtered));
$('#close-detail').addEventListener('click', () => $('#event-dialog').close());
$('#event-dialog').addEventListener('click', event => { if (event.target === $('#event-dialog')) $('#event-dialog').close(); });
$('#event-dialog').addEventListener('close', () => {
  delete document.body.dataset.modalOpen;
  const eventId = currentDetail?.id;
  currentDetail = null;
  if (detailOpener?.isConnected) detailOpener.focus({ preventScroll: true });
  else {
    const replacement = [...document.querySelectorAll('[data-detail-id]')].find(button => button.dataset.detailId === eventId);
    (replacement || $('#results-heading')).focus({ preventScroll: true });
  }
});
$('#coverage-link').addEventListener('click', () => { $('#source-details').open = true; });
$('#retry-load').addEventListener('click', loadData);
updateFavoriteCount();
void loadData();
