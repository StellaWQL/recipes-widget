const DAY = 86400000;
const encoder = new TextEncoder();

export function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function addDays(value, amount) {
  if (!validDate(value)) throw new TypeError('Invalid calendar date');
  return new Date(Date.parse(`${value}T00:00:00Z`) + amount * DAY).toISOString().slice(0, 10);
}

export function shanghaiToday(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const part = type => parts.find(item => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

export function monthRange(month) {
  const start = `${month}-01`;
  if (!validDate(start)) throw new TypeError('Invalid month');
  const date = new Date(`${start}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return { start, end: addDays(date.toISOString().slice(0, 10), -1) };
}

export function shiftMonth(month, amount) {
  const date = new Date(`${monthRange(month).start}T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + amount);
  return date.toISOString().slice(0, 7);
}

export function weekRange(today) {
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const start = addDays(today, -((weekday + 6) % 7));
  return { start, end: addDays(start, 6) };
}

export function overlaps(event, start, end = start) {
  return event.startDate <= end && event.endDate >= start;
}

export function eventState(event, today) {
  if (event.status === 'cancelled') return 'cancelled';
  if (event.status === 'postponed') return 'postponed';
  if (event.endDate < today) return 'ended';
  if (event.startDate <= today && (event.closures || []).some(closure => validDate(closure.startDate) && validDate(closure.endDate) && closure.startDate <= today && closure.endDate >= today)) return 'closed';
  return event.startDate <= today ? 'ongoing' : 'upcoming';
}

export function sortUpcoming(events, today) {
  return [...events].sort((a, b) => {
    const aStart = a.startDate < today ? today : a.startDate;
    const bStart = b.startDate < today ? today : b.startDate;
    const startOrder = aStart.localeCompare(bStart);
    if (startOrder) return startOrder;
    if (aStart === today) {
      const closedOrder = Number(eventState(a, today) === 'closed') - Number(eventState(b, today) === 'closed');
      if (closedOrder) return closedOrder;
    }
    return a.endDate.localeCompare(b.endDate) || a.startDate.localeCompare(b.startDate) || a.title.localeCompare(b.title, 'zh-CN');
  });
}

export function safeURL(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

export function homeDocumentName(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]+\.html$/.test(value) ? value : 'index.html';
}

export function escapeICSText(value) {
  return String(value ?? '').replace(/\r\n?|\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,');
}

export function foldICSLine(line) {
  const result = [];
  let segment = '', count = 0;
  for (const character of line) {
    const bytes = encoder.encode(character).length;
    if (count + bytes > 75) {
      result.push(segment);
      segment = ' ';
      count = 1;
    }
    segment += character;
    count += bytes;
  }
  result.push(segment);
  return result.join('\r\n');
}

function uidFor(id) {
  const hex = [...encoder.encode(String(id))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `pt-${hex}@paper-theatre.local`;
}

export function buildICS(events, venues = [], now = new Date()) {
  const venueMap = new Map(venues.map(venue => [venue.id, venue]));
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//THE RAVEN//Pudong Exhibition Calendar//ZH',
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:浦东展期簿', 'X-WR-TIMEZONE:Asia/Shanghai',
  ];
  for (const event of events) {
    if (!validDate(event.startDate) || !validDate(event.endDate) || event.endDate < event.startDate || event.status === 'postponed') continue;
    const venue = venueMap.get(event.venueId);
    const source = safeURL(event.sourceUrl) || safeURL(event.sources?.[0]?.url);
    const website = safeURL(event.officialUrl) || source;
    const description = [
      event.dateConfidence === 'filing' ? '备案排期，实际举办日期请以主办方最新公告为准。' : '',
      event.dateNote,
      event.admission?.memo || '来源未说明参观资格，请向主办方确认。',
      `票价：${event.admission?.priceText || '未公布'}`,
      event.halls ? `展厅：${event.halls}` : '',
      event.accessNote,
      ...(event.closures || []).map(closure => `临时闭馆 ${closure.startDate} 至 ${closure.endDate}：${closure.reason || '请核对场馆公告'}${safeURL(closure.sourceUrl) ? `\n闭馆公告：${safeURL(closure.sourceUrl)}` : ''}`),
      event.notes,
      source ? `来源：${source}` : '',
      event.verifiedAt ? `资料核验时间：${event.verifiedAt}` : '',
      '此日历条目表示展会日期，不表示全天开放；入场时段与预约要求以主办方为准。',
    ].filter(Boolean).join('\n');
    lines.push('BEGIN:VEVENT', `UID:${uidFor(event.id)}`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${event.startDate.replaceAll('-', '')}`,
      `DTEND;VALUE=DATE:${addDays(event.endDate, 1).replaceAll('-', '')}`,
      `SUMMARY:${escapeICSText(event.title)}`,
      `LOCATION:${escapeICSText([venue?.name || event.venueId, venue?.address].filter(Boolean).join(' · '))}`,
      `DESCRIPTION:${escapeICSText(description)}`, 'TRANSP:TRANSPARENT',
      `STATUS:${event.status === 'cancelled' ? 'CANCELLED' : ['venue', 'organizer'].includes(event.dateConfidence) ? 'CONFIRMED' : 'TENTATIVE'}`);
    if (website) lines.push(`URL:${website}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldICSLine).join('\r\n') + '\r\n';
}
