import test from 'node:test';
import assert from 'node:assert/strict';
import { addDays, validDate, shanghaiToday, monthRange, weekRange, eventState, sortUpcoming, safeURL, homeDocumentName, buildICS } from './calendar-utils.mjs';

test('home query accepts only a local HTML filename', () => {
  assert.equal(homeDocumentName('index2.html'), 'index2.html');
  assert.equal(homeDocumentName('paper_home-2.html'), 'paper_home-2.html');
  for (const value of ['../index.html', 'https://example.org/a.html', '//example.org', 'foo/bar.html', 'foo.html?x=1', '.html', 'index.html#x', 'index.HTML', null]) {
    assert.equal(homeDocumentName(value), 'index.html');
  }
});

test('Shanghai calendar days and cross-year inclusive exhibition dates', () => {
  assert.equal(shanghaiToday(new Date('2026-12-31T16:01:00Z')), '2027-01-01');
  assert.deepEqual(monthRange('2028-02'), { start: '2028-02-01', end: '2028-02-29' });
  assert.equal(validDate('2027-02-29'), false);
  assert.deepEqual(weekRange('2027-01-01'), { start: '2026-12-28', end: '2027-01-03' });
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('closures and cancellation do not appear as ordinary ongoing events', () => {
  const event = { startDate: '2026-12-01', endDate: '2027-01-10', status: 'announced', closures: [{ startDate: '2026-12-08', endDate: '2026-12-15' }] };
  assert.equal(eventState(event, '2026-12-10'), 'closed');
  assert.equal(eventState(event, '2026-12-16'), 'ongoing');
  assert.equal(eventState({ ...event, status: 'cancelled' }, '2026-12-10'), 'cancelled');
  assert.equal(eventState({ ...event, status: 'postponed' }, '2026-12-10'), 'postponed');
});

test('current schedules prioritize soon-ending events over long exhibitions without mutating source order', () => {
  const events = [
    { id: 'long', title: '长期展', startDate: '2026-02-01', endDate: '2027-03-01' },
    { id: 'closed', title: '临时闭馆展', startDate: '2026-06-01', endDate: '2027-01-01', closures: [{ startDate: '2026-12-01', endDate: '2026-12-15' }] },
    { id: 'industry', title: '行业展', startDate: '2026-12-09', endDate: '2026-12-11' },
    { id: 'future', title: '下周展', startDate: '2026-12-12', endDate: '2026-12-14' },
  ];
  assert.deepEqual(sortUpcoming(events, '2026-12-10').map(event => event.id), ['industry', 'long', 'closed', 'future']);
  assert.deepEqual(events.map(event => event.id), ['long', 'closed', 'industry', 'future']);
});

test('ICS keeps inclusive end date, provisional filings, safe links and UTF-8 line folding', () => {
  const event = { id: '展会-1', title: '浦东测试展会'.repeat(12) + ',纸张;印刷\\设计\n展期', startDate: '2026-12-30', endDate: '2027-01-02', venueId: 'venue', status: 'announced', dateConfidence: 'filing', sourceUrl: 'https://example.org/event', admission: { type: 'unknown', priceText: '未公布' } };
  const ics = buildICS([event], [{ id: 'venue', name: '场馆', address: '浦东' }], new Date('2026-12-10T01:00:00Z'));
  assert.match(ics, /DTSTART;VALUE=DATE:20261230\r\n/);
  assert.match(ics, /DTEND;VALUE=DATE:20270103\r\n/);
  assert.match(ics, /STATUS:TENTATIVE\r\n/);
  assert.match(ics.replace(/\r\n /g, ''), /\\,纸张\\;印刷\\\\设计\\n展期/);
  assert.ok(ics.split('\r\n').every(line => Buffer.byteLength(line, 'utf8') <= 75));
  assert.equal(safeURL('javascript:alert(1)'), null);
  assert.equal(safeURL('https://user:secret@example.org/'), null);
  assert.equal((buildICS([{ ...event, status: 'postponed' }]).match(/BEGIN:VEVENT/g) || []).length, 0);
});
