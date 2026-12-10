#!/usr/bin/env python3
"""Refresh public Pudong exhibition schedules. Uses Python 3.10+ standard library only.

Read-only sources: SNIEC calendar HTML, SWEECC public calendar JSON and Shanghai
Commerce Commission public exhibition filings. A failed source keeps its previous
successful snapshot and its original verification timestamp.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
import re
import sys
import tempfile
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from html.parser import HTMLParser
from pathlib import Path
from stat import S_IMODE
from urllib.parse import parse_qs, urlencode, urljoin, urlparse
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / 'data'
SHANGHAI = timezone(timedelta(hours=8))
USER_AGENT = 'Mozilla/5.0 (compatible; ExhibitionCalendar/1.0)'
SNIEC_URL = 'https://www.sniec.net/cn/visit_exhibition.php'
SWW_URL = 'https://expo.sww.sh.gov.cn/browser/search-entp-index.jspx?code=SEARCH'
SWEECC_PAGE = 'https://sweecc.dlg-expo.com/MouldV/ExhibitionArrangement?WenMenuId=81'
SWEECC_API = 'https://sweecc.dlg-expo.com/MouldV/GetListByExh'

VENUES = {
    'sniec': {'id':'sniec', 'name':'上海新国际博览中心', 'shortName':'新国际博览中心',
              'address':'上海市浦东新区龙阳路2345号', 'district':'浦东新区',
              'officialUrl':'https://www.sniec.net/cn/'},
    'sweecc': {'id':'sweecc', 'name':'上海世博展览馆', 'shortName':'世博展览馆',
               'address':'上海市浦东新区国展路1099号', 'district':'浦东新区',
               'officialUrl':'https://sweecc.dlg-expo.com/'},
}


def clean(value):
    return re.sub(r'\s+', ' ', str(value or '')).strip()


def safe_url(value, base=''):
    value = clean(value)
    if not value:
        return None
    if value.startswith('www.'):
        value = 'https://' + value
    result = urljoin(base, value)
    parsed = urlparse(result)
    return result if parsed.scheme in ('http', 'https') and parsed.netloc else None


class Node:
    def __init__(self, tag='', attrs=None):
        self.tag, self.attrs, self.children = tag, dict(attrs or []), []

    def text(self):
        return clean(' '.join(c.text() if isinstance(c, Node) else c for c in self.children))

    def findall(self, tag=None, **attrs):
        found = []
        for child in self.children:
            if not isinstance(child, Node):
                continue
            if (tag is None or child.tag == tag) and all(child.attrs.get(k) == v for k, v in attrs.items()):
                found.append(child)
            found.extend(child.findall(tag, **attrs))
        return found

    def first(self, tag=None, **attrs):
        return next(iter(self.findall(tag, **attrs)), None)


class Document(HTMLParser):
    VOID = {'area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr'}

    def __init__(self, html):
        super().__init__(convert_charrefs=True)
        self.root = Node('document')
        self.stack = [self.root]
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs)
        self.stack[-1].children.append(node)
        if tag not in self.VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in self.VOID:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        for index in range(len(self.stack)-1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def html_text(value):
    return Document(str(value or '')).root.text()


def parse_dates(text, year=None):
    """Accept source date pairs only; never infer a missing actual exhibition date."""
    text = clean(text).replace('年','-').replace('月','-').replace('日','')
    full = re.findall(r'(?<!\d)(20\d{2})[./-](\d{1,2})[./-](\d{1,2})(?!\d)', text)
    if len(full) >= 2:
        start, end = (date(*map(int, value)) for value in full[:2])
    elif len(full) == 1:
        start = date(*map(int, full[0]))
        tail = re.split(r'20\d{2}[./-]\d{1,2}[./-]\d{1,2}', text, maxsplit=1)[-1]
        second = re.search(r'(?:至|—|–|~|～|-)\s*(\d{1,2})[./-](\d{1,2})(?!\d)', tail)
        if second:
            month, day = map(int, second.groups())
            end = date(start.year + int(month < start.month), month, day)
        else:
            end = start
    elif year:
        pairs = re.findall(r'(?<!\d)(\d{1,2})[./-](\d{1,2})(?!\d)', text)
        if len(pairs) != 2:
            raise ValueError('无法识别展会起止日期')
        start = date(year, *map(int, pairs[0]))
        month, day = map(int, pairs[1])
        end = date(year + int(month < start.month), month, day)
    else:
        raise ValueError('没有完整日期')
    if end < start:
        raise ValueError('展会结束日期早于开始日期')
    return start.isoformat(), end.isoformat()


def category(title):
    groups = [
        ('美容护理',r'美容|美妆|化妆|个人护理|口腔清洁|洗护|卫生护理|清洁护理|个人保养'),
        ('食品饮料',r'食品|饮料|咖啡|烘焙|酒|茶|餐饮|食材|有机|生鲜'),
        ('医疗健康',r'医疗|医学|医药|养老|康复|脑机|健康|制药|生物'),
        ('汽车交通',r'汽车|客车|交通|轨道|航空|船艇|物流|运输|铁路'),
        ('能源环保',r'储能|氢能|电力|电池|环保|环博|回收|垃圾|固废|碳捕|发电|绿色能源|燃烧|热泵'),
        ('电子科技',r'电子|半导体|机器人|人工智能|数据中心|智算|物联网|传感器|通信|信息技术|软件|游戏'),
        ('生活消费',r'宠物|家居|家具|玩具|文具|母婴|童装|服装|纺织|面料|袜|帽|鞋|健身|运动|体育|旅游|婚博'),
        ('文创艺术',r'艺术|动漫|文创|童书|书展|博物|文化|摄影|珠宝|收藏|古玩|乐器'),
        ('工业制造',r'工业|金属|冶金|钢|铸造|材料|化工|机械|设备|建筑|建材|保温|热管理|流体|发泡|玻璃|橡|模具|印刷|包装'),
        ('商业零售',r'零售|自有品牌|贸易|采购|商业|加盟|品牌授权'),
        ('教育招聘',r'教育|招聘|人才|留学|培训'),
    ]
    return next((label for label, pattern in groups if re.search(pattern, title, re.I)), '其他展会')


def make_event(source_id, label, source_url, title, dates, venue_id, verified_at,
               confidence='venue', organizer='', official_url=None, **extra):
    result = {
        'id':source_id, 'title':clean(title), 'startDate':dates[0], 'endDate':dates[1],
        'venueId':venue_id, 'category':category(title), 'organizer':clean(organizer),
        'officialUrl':safe_url(official_url), 'sourceUrl':source_url,
        'sources':[{'id':source_id, 'label':label, 'url':source_url}],
        'admission':{'type':'unknown','memo':'官方排期未说明观众资格，请在出发前查看主办方要求。',
                     'priceText':'未公布','registrationUrl':None},
        'halls':None, 'status':'announced', 'verifiedAt':verified_at,
        'dateConfidence':confidence,
        'dateNote':'政府备案排期，实际开展时间待主办方核实。' if confidence == 'filing' else '场馆公布的排期，临行前请复核主办方最新公告。',
        'notes':'',
    }
    result.update(extra)
    return result


def parse_sniec(html, month, verified_at):
    dom = Document(html).root
    container = dom.first('ul', id='upcom')
    if container is None or '展会日程' not in dom.text():
        raise ValueError('SNIEC 日历结构缺失，保留旧记录')
    entries = [n for n in container.children if isinstance(n, Node) and n.tag == 'li' and n.attrs.get('rel')]
    result = []
    for item in entries:
        name = item.first('h1')
        if not name:
            raise ValueError('SNIEC 展名字段缺失')
        dates = parse_dates(item.text())
        details = item.first('div', id='second') or item
        text = details.text()
        org = re.search(r'主办[：:]\s*(.*?)(?=电话[：:]|网址[：:]|网页[：:]|官网[：:]|网站[：:]|$)',text)
        links = [safe_url(a.attrs.get('href'), SNIEC_URL) for a in details.findall('a')]
        official = next((u for u in links if u and urlparse(u).netloc not in ('www.sniec.net','sniec.net')), None)
        url = SNIEC_URL + '?month=' + month
        result.append(make_event('sniec-'+item.attrs['rel'],'新国际博览中心展会日程',url,
                     name.text(),dates,'sniec',verified_at,organizer=org.group(1) if org else '',official_url=official))
    return result, []


def resolve_venue(location):
    location = clean(location)
    if '新国际博览中心' in location:
        return 'sniec', VENUES['sniec']
    if '世博展览馆' in location:
        return 'sweecc', VENUES['sweecc']
    if '浦东' not in location:
        return None, None
    vid = 'pudong-' + hashlib.sha256(location.encode()).hexdigest()[:12]
    return vid, {'id':vid,'name':location,'shortName':location,'address':location,'district':'浦东新区','officialUrl':None}


def parse_sww(html, verified_at, allow_empty=False):
    dom = Document(html).root
    if '仅展示本市已备案' not in dom.text():
        raise ValueError('备案平台结构未识别，保留旧记录')
    events, pending, venues = [], [], {}
    all_records = 0
    for row in dom.findall('tr'):
        cells = [c for c in row.children if isinstance(c,Node) and c.tag == 'td']
        if len(cells) != 5:
            continue
        link = cells[0].first('a', **{'class':'ggxx'})
        if not link:
            continue
        all_records += 1
        venue_id, venue = resolve_venue(cells[2].text())
        if not venue_id:
            continue
        venues[venue_id] = venue
        dates = parse_dates(cells[4].text())
        url = safe_url(link.attrs.get('href'), SWW_URL)
        source_key = parse_qs(urlparse(url).query).get('code',[''])[0]
        event = make_event('sww-'+source_key, '上海市会展业公共信息服务平台', url,
                         link.text(), dates, venue_id, verified_at, 'filing',cells[1].text(),
                         filingType=cells[3].text(), notes=' '.join(cells[0].text().split(link.text(),1)[-1:]).strip())
        if (date.fromisoformat(dates[1])-date.fromisoformat(dates[0])).days > 31:
            event['reviewReason'] = '备案跨度超过31天，可能是备案窗口；未确认为实际每天开展的排期，不计入日历。'
            pending.append(event)
        else:
            events.append(event)
    if not all_records and (not allow_empty or not dom.findall('th') or '展览会时间' not in dom.text()):
        raise ValueError('备案平台返回零条结构化记录，保留旧记录供核对')
    return events,pending,venues


def parse_sweecc(payload, year, verified_at):
    if payload.get('code') != 1 or not isinstance(payload.get('rows'),list):
        raise ValueError('世博展览馆日历返回格式变化，保留旧记录')
    rows=payload['rows']
    if payload.get('total',0) > len(rows):
        raise ValueError('世博展览馆返回不完整列表，未覆盖旧记录')
    events=[]
    for item in rows:
        if not item.get('Id') or not clean(item.get('Title')):
            raise ValueError('世博展览馆展名或ID缺失')
        dates=parse_dates(item.get('Exhibition_Date'),year)
        events.append(make_event('sweecc-'+str(item['Id']), '上海世博展览馆公开日历',SWEECC_PAGE,
                    html_text(item['Title']),dates,'sweecc',verified_at,organizer=html_text(item.get('Sponsor')),
                    official_url=item.get('LinkUrl'),halls=html_text(item.get('Hall_Num')) or None))
    return events,[]


def fetch(url, form=None):
    headers = {'User-Agent':USER_AGENT,'Accept':'text/html,application/json'}
    data = None
    if form is not None:
        data = urlencode(form).encode()
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
    with urlopen(Request(url,data=data,headers=headers),timeout=25) as response:
        raw = response.read(5_000_001)
        if len(raw)>5_000_000:
            raise ValueError('响应超过5MB，未继续处理')
        return raw.decode(response.headers.get_content_charset() or 'utf-8')


def normalized_edition(match):
    """Canonicalize exact 0–99 Chinese edition numbers, without fuzzy name rules."""
    value=match.group(1)
    digits={'零':0,'〇':0,'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9}
    if value.isdigit():
        number=int(value)
    elif value in digits:
        number=digits[value]
    else:
        tens=re.fullmatch(r'([一二三四五六七八九])?十([一二三四五六七八九])?',value)
        if not tens:
            return match.group(0)
        number=digits.get(tens.group(1),1)*10+digits.get(tens.group(2),0)
    return f'第{number}届'


def normalized_title(title):
    text=unicodedata.normalize('NFKC',title).lower()
    text=re.sub(r'^(?:20\d{2}\s*年?\s*)','',text)
    text=re.sub(r'第\s*([零〇一二三四五六七八九十0-9]+)\s*届',normalized_edition,text)
    return re.sub(r'[\s\W_]+','',text,flags=re.UNICODE)


def merge_events(events, previous=()):
    """Only merge exact normalized titles + venue + dates, never fuzzy co-located shows."""
    old_by_source={s.get('id'):e['id'] for e in previous for s in e.get('sources',[]) if s.get('id')}
    by_id={}
    for item in events:
        current=by_id.get(item['id'])
        if current is None or item.get('verifiedAt','')>current.get('verifiedAt',''):
            by_id[item['id']]=copy.deepcopy(item)
    groups={}
    for item in by_id.values():
        key=(normalized_title(item['title']),item['venueId'],item['startDate'],item['endDate'])
        groups.setdefault(key,[]).append(item)
    result=[]
    rank={'venue':0,'organizer':1,'filing':2}
    for items in groups.values():
        items.sort(key=lambda e:(rank.get(e.get('dateConfidence'),3),e['id']))
        record=items[0]
        stable=next((old_by_source[s.get('id')] for e in items for s in e.get('sources',[]) if s.get('id') in old_by_source),None)
        if stable:
            record['id']=stable
        source_map={}
        for item in items:
            for source in item.get('sources',[]):
                source_map[source.get('id') or source['url']]=source
        record['sources']=list(source_map.values())
        result.append(record)
    return sorted(result,key=lambda e:(e['startDate'],e['endDate'],e['title']))


def month_add(month,offset):
    year,mon=map(int,month.split('-'))
    value=year*12+mon-1+offset
    return f'{value//12:04d}-{value%12+1:02d}'


def filing_window(month):
    """Overlap month searches so a short cross-month exhibition is not omitted.

    The public form does not document whether both dates must be contained in the
    search period. A previous/current/next-month window covers ordinary fairs
    even under that stricter interpretation. Long filings are held for review.
    """
    start=month_add(month,-1)+'-01'
    end=(date.fromisoformat(month_add(month,2)+'-01')-timedelta(days=1)).isoformat()
    return start,end


def intersecting(events,range_start,range_end):
    return [e for e in events if e['startDate']<=range_end and e['endDate']>=range_start]


def load_json(path,default):
    if not path.exists():
        return copy.deepcopy(default)
    return json.loads(path.read_text(encoding='utf-8'))


def atomic_json(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    mode=S_IMODE(path.stat().st_mode) if path.exists() else 0o644
    with tempfile.NamedTemporaryFile(mode='w',encoding='utf-8',dir=path.parent,delete=False) as f:
        json.dump(value,f,ensure_ascii=False,indent=2)
        f.write('\n')
        temporary=Path(f.name)
    temporary.chmod(mode)
    temporary.replace(path)


def preserve_on_failure(previous,error,now):
    result=copy.deepcopy(previous or {'events':[],'pending':[],'venues':{}})
    result.update(status='failed',error=str(error),lastAttemptAt=now)
    return result


def run(args):
    now=datetime.now(SHANGHAI).replace(microsecond=0).isoformat()
    start=args.from_month or now[:7]
    if not re.fullmatch(r'20\d{2}-(0[1-9]|1[0-2])',start):
        raise ValueError('--from 必须是 YYYY-MM')
    months=[month_add(start,n) for n in range(args.months)]
    range_start=start+'-01'
    range_end=(date.fromisoformat(month_add(start,args.months)+'-01')-timedelta(days=1)).isoformat()
    cache=load_json(DATA/'source-cache.json',{'schemaVersion':1,'units':{}})
    previous=load_json(DATA/'exhibitions.json',{'events':[]})
    tasks=[('sniec:'+m,'sniec',SNIEC_URL+'?month='+m,m) for m in months]
    tasks += [('sww','sww',SWW_URL,None)]
    tasks += [('sww:'+m,'sww',SWW_URL,m) for m in months]
    tasks += [('sweecc:'+m,'sweecc',SWEECC_PAGE,m) for m in months]

    def collect(task):
        key,source,url,arg=task
        old=cache['units'].get(key)
        if args.cache_only:
            if old is None:
                return key,source,preserve_on_failure(None,'本地尚无这个月份的来源快照；请联网更新',now)
            return key,source,copy.deepcopy(old)
        try:
            if source=='sniec':
                events,pending=parse_sniec(fetch(url),arg,now)
                venues={}
            elif source=='sww':
                form=None
                if arg:
                    first,last=filing_window(arg)
                    form={'exhiName':'','exhiCheck':'S','sTime':first,'eTime':last,
                          'docno':'','exhiCorp':'','exhiAddress':'浦东','exhiType':''}
                events,pending,venues=parse_sww(fetch(url,form),now,allow_empty=bool(form))
            else:
                year,month=map(int,arg.split('-'))
                response=json.loads(fetch(SWEECC_API,{'Id':81,'language':2,'orderby':'asc','year':year,'month':month}))
                events,pending=parse_sweecc(response,year,now)
                venues={}
            if old and old.get('events') and not events and not pending:
                raise ValueError('此前有排期，本次为空；保留旧数据，等待人工核对是否撤销')
            result={'events':events,'pending':pending,'venues':venues,'status':'ok','lastSuccessAt':now,'lastAttemptAt':now,'url':url,'error':None}
            if source=='sww' and arg:
                result['queriedRange']={'from':form['sTime'],'to':form['eTime']}
        except (OSError,ValueError,KeyError,TypeError) as exc:
            result=preserve_on_failure(old,exc,now)
            result['url']=url
        return key,source,result

    with ThreadPoolExecutor(max_workers=3) as pool:
        collected=list(pool.map(collect,tasks))
    for key,source,result in collected:
        cache['units'][key]=result
        print(f'{key}: {result["status"]}, {len(result["events"])} records'+(f' ({result["error"]})' if result.get('error') else ''),flush=True)
    venue_map=copy.deepcopy(VENUES)
    events=[]
    pending=[]
    for key,source,result in collected:
        venue_map.update(result.get('venues',{}))
        current_events=copy.deepcopy(result.get('events',[]))
        for event in current_events:
            event['category']=category(event['title'])
        events.extend(current_events)
        pending.extend(result.get('pending',[]))
    manual=load_json(DATA/'manual-events.json',{'events':[],'venues':[],'coverage':[]})
    if isinstance(manual,list):
        manual={'events':manual,'venues':[],'coverage':[]}
    venue_map.update({v['id']:v for v in manual.get('venues',[])})
    for event in manual.get('events',[]):
        if not event.get('verifiedAt') or not event.get('sources'):
            raise ValueError('手工补充条目必须带真实来源与 verifiedAt')
        events.append(event)
    for event in manual.get('pendingReview',[]):
        if not event.get('verifiedAt') or not event.get('sources') or not event.get('reviewReason'):
            raise ValueError('手工待核对条目必须带来源、核验日与待核对原因')
        pending.append(event)
    events=merge_events(events,previous.get('events',[]))
    events=intersecting(events,range_start,range_end)
    pending=intersecting(merge_events(pending),range_start,range_end)
    for event in events:
        date.fromisoformat(event['startDate']);date.fromisoformat(event['endDate'])
        if event['venueId'] not in venue_map:
            raise ValueError('未知场馆：'+event['venueId'])
    coverage=[]
    government_venues=sorted({e['venueId'] for _,s,r in collected if s=='sww' for e in r.get('events',[])})
    info={'sniec':('新国际博览中心展会日程',SNIEC_URL,['sniec']),
          'sweecc':('上海世博展览馆公开日历',SWEECC_PAGE,['sweecc']),
          'sww':('上海市会展业公共信息服务平台',SWW_URL,government_venues)}
    for source,(label,url,venue_ids) in info.items():
        units=[r for _,s,r in collected if s==source]
        okay=[u for u in units if u['status']=='ok']
        coverage.append({'id':source,'label':label,'url':url,
          'status':'ok' if len(okay)==len(units) else ('partial' if okay else 'failed'),
          'lastSuccessAt':max((u.get('lastSuccessAt','') for u in units),default='') or None,
          'scope':f'{start} 至 {months[-1]} 的公开排期，未公布月份可能为空' if source!='sww' else f'{start} 至 {months[-1]} 逐月检索浦东备案，每次查询含前后各一个月，并补充当前公示；备案不等于最终开展及公众入场许可',
          'venueIds':venue_ids,'lastAttemptAt':max((u.get('lastAttemptAt','') for u in units),default='') or None,
          'error':'；'.join(sorted({u['error'] for u in units if u.get('error')})) or None,
          'units':[{'key':k,'status':r['status'],'records':len(r['events']),'lastSuccessAt':r.get('lastSuccessAt'),'queriedRange':r.get('queriedRange')} for k,s,r in collected if s==source]})
    coverage.extend(manual.get('coverage',[]))
    has_fresh_source=not args.cache_only and any(r['status']=='ok' for _,_,r in collected)
    known_successes=[r.get('lastSuccessAt') for _,_,r in collected if r.get('lastSuccessAt')]
    known_successes += [e.get('verifiedAt') for e in manual.get('events',[]) if e.get('verifiedAt')]
    publication_time=now if has_fresh_source else (previous.get('generatedAt') or max(known_successes,default=now))
    document={'schemaVersion':1,'generatedAt':publication_time,'builtAt':now,'timezone':'Asia/Shanghai',
      'range':{'from':range_start,'to':range_end},'coverage':coverage,
      'coverageNote':'汇集已公开的浦东展会排期，未收录不代表没有展会。备案排期与场馆日历分别标注；票价及入场资格以主办方公告为准。',
      'venues':list(venue_map.values()),'events':events,'pendingReviewCount':len(pending)}
    if not args.cache_only:
        atomic_json(DATA/'source-cache.json',cache)
    atomic_json(DATA/'exhibitions.json',document)
    atomic_json(DATA/'review-needed.json',{'schemaVersion':1,'generatedAt':now,'events':pending})
    print(f'Published {len(events)} events; {len(pending)} records held for review. Range {range_start} to {range_end}.')
    return 0 if any(c['status']=='ok' for c in coverage) else 2


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--from',dest='from_month',help='首月 YYYY-MM，默认上海时间当月')
    p.add_argument('--months',type=int,default=13,help='包含首月在内的月份数，默认13，即当月加未来12个月')
    p.add_argument('--cache-only',action='store_true',help='只合并已保存的来源快照与手工条目，不联网、不刷新核验时间')
    p.add_argument('--offline-tests',action='store_true',help='只运行本地解析与保留旧数据测试，不联网')
    args=p.parse_args()
    if not 1<=args.months<=24:
        p.error('--months 必须为1至24')
    if args.offline_tests:
        import unittest
        suite=unittest.defaultTestLoader.discover(str(ROOT/'tests'),pattern='test_update.py')
        return 0 if unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful() else 1
    return run(args)


if __name__=='__main__':
    try:
        raise SystemExit(main())
    except (OSError,ValueError,KeyError,TypeError) as error:
        print('更新未完成：'+str(error),file=sys.stderr)
        raise SystemExit(2)
