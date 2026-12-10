import copy
import argparse
import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
import update

STAMP='2026-12-10T09:00:00+08:00'


def row(name,venue,start,end,key):
    return f'<tr><td><a class="ggxx" href="search-entp-expo.jspx?code={key}">{name}</a></td><td>主办单位</td><td>{venue}</td><td>国内展</td><td>{start} 至 {end}</td></tr>'


class DateTests(unittest.TestCase):
    def test_source_date_formats_and_cross_year(self):
        self.assertEqual(update.parse_dates('2026/12/03 - 2026/12/05'),('2026-12-03','2026-12-05'))
        self.assertEqual(update.parse_dates('2026年12月30日至2027年1月2日'),('2026-12-30','2027-01-02'))
        self.assertEqual(update.parse_dates('2026-12-30 — 01-02'),('2026-12-30','2027-01-02'))
        self.assertEqual(update.parse_dates('12.03–12.05',2026),('2026-12-03','2026-12-05'))

    def test_invalid_dates_are_not_silently_published(self):
        with self.assertRaises(ValueError): update.parse_dates('2026-12-05 — 2026-12-03')
        with self.assertRaises(ValueError): update.parse_dates('待公布')
        with self.assertRaises(ValueError): update.parse_dates('2026-02-30')

    def test_month_rollover(self):
        self.assertEqual(update.month_add('2026-12',1),'2027-01')

    def test_filing_query_windows_cover_cross_month_exhibitions(self):
        self.assertEqual(update.filing_window('2026-12'),('2026-11-01','2027-01-31'))
        events=[{'startDate':'2026-11-29','endDate':'2026-12-02'},
                {'startDate':'2026-12-30','endDate':'2027-01-02'},
                {'startDate':'2027-01-01','endDate':'2027-01-03'}]
        self.assertEqual(update.intersecting(events,'2026-12-01','2026-12-31'),events[:2])


class ParserTests(unittest.TestCase):
    def test_sniec_nested_image_lists_are_not_extra_exhibitions(self):
        html='''<h3>展会日程</h3><ul id="upcom"><li rel="101"><div id="first"><h1>食品展</h1><span>2026/12/03 - 2026/12/05</span></div><div id="second"><ul><li>图片</li></ul>主办：食品协会 电话：123 网址：<a href="https://organizer.example/">官网</a></div></li></ul>'''
        events,pending=update.parse_sniec(html,'2026-12',STAMP)
        self.assertEqual(len(events),1)
        self.assertEqual(events[0]['id'],'sniec-101')
        self.assertEqual(events[0]['organizer'],'食品协会')
        self.assertEqual(events[0]['officialUrl'],'https://organizer.example/')
        self.assertEqual(events[0]['admission']['type'],'unknown')

    def test_sniec_empty_calendar_and_broken_source_differ(self):
        self.assertEqual(update.parse_sniec('<h3>展会日程</h3><ul id="upcom"></ul>','2027-01',STAMP),([],[]))
        with self.assertRaises(ValueError): update.parse_sniec('<html>请稍后重试</html>','2027-01',STAMP)

    def test_pudong_only_and_long_filing_held_for_review(self):
        html='<p>本平台仅展示本市已备案</p><table>'+row('浦东食品展','新国际博览中心(浦东新区)','2026-12-03','2026-12-05','a')+row('青浦展','国家会展中心(上海)(青浦区)','2026-12-03','2026-12-05','b')+row('宠物备案','世博展览馆(浦东新区)','2026-09-16','2027-03-15','c')+'</table>'
        events,pending,venues=update.parse_sww(html,STAMP)
        self.assertEqual([e['id'] for e in events],['sww-a'])
        self.assertEqual([e['id'] for e in pending],['sww-c'])
        self.assertEqual(events[0]['dateConfidence'],'filing')
        self.assertIsNone(events[0]['officialUrl'])

    def test_valid_empty_filings_differ_from_error_page(self):
        html='<p>本平台仅展示本市已备案</p><table><tr><th>展览会时间</th></tr></table>'
        self.assertEqual(update.parse_sww(html,STAMP,allow_empty=True),([],[],{}))
        with self.assertRaises(ValueError):update.parse_sww('<html>系统繁忙</html>',STAMP,allow_empty=True)

    def test_sweecc_retains_halls_and_verifies_response(self):
        payload={'code':1,'total':1,'rows':[{'Id':22,'Title':'文具展','Exhibition_Date':'2026-12-04 -- 2026-12-06','Hall_Num':'3号馆','Sponsor':'展会公司','LinkUrl':'https://example.org/'}]}
        events,_=update.parse_sweecc(payload,2026,STAMP)
        self.assertEqual(events[0]['halls'],'3号馆')
        self.assertEqual(events[0]['endDate'],'2026-12-06')
        with self.assertRaises(ValueError):update.parse_sweecc({'code':0,'rows':[]},2026,STAMP)
        with self.assertRaises(ValueError):update.parse_sweecc({'code':1,'total':2,'rows':[]},2026,STAMP)


class RetentionAndIdentityTests(unittest.TestCase):
    def test_cache_only_preserves_manual_closures_and_verification_dates(self):
        event=update.make_event('manual-one','馆方公告','https://example.org/exhibit','文化展',('2026-11-01','2027-01-02'),'sniec',STAMP,'organizer')
        event['closures']=[{'startDate':'2026-12-01','endDate':'2026-12-15','reason':'临时闭馆'}]
        pending=copy.deepcopy(event)
        pending.update(id='manual-pending',title='尚待核验的展览',reviewReason='完整展期待场馆确认')
        unit={'events':[],'pending':[],'venues':{},'status':'ok','lastSuccessAt':STAMP,'lastAttemptAt':STAMP,'error':None}
        with tempfile.TemporaryDirectory() as folder:
            data=Path(folder)
            cache={'schemaVersion':1,'units':{key:unit for key in ['sniec:2026-12','sww','sww:2026-12','sweecc:2026-12']}}
            update.atomic_json(data/'source-cache.json',cache)
            update.atomic_json(data/'manual-events.json',{'events':[event],'venues':[],'coverage':[],'pendingReview':[pending]})
            update.atomic_json(data/'exhibitions.json',{'events':[],'generatedAt':STAMP})
            original_cache=(data/'source-cache.json').read_bytes()
            original_manual=(data/'manual-events.json').read_bytes()
            args=argparse.Namespace(from_month='2026-12',months=1,cache_only=True)
            with patch.object(update,'DATA',data),patch.object(update,'fetch',side_effect=AssertionError('cache-only must not access network')),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(update.run(args),0)
            result=json.loads((data/'exhibitions.json').read_text())
            self.assertEqual(result['events'][0]['verifiedAt'],STAMP)
            self.assertEqual(result['events'][0]['closures'],event['closures'])
            self.assertEqual(result['coverage'][0]['lastSuccessAt'],STAMP)
            self.assertEqual(result['generatedAt'],STAMP)
            self.assertIn('builtAt',result)
            self.assertEqual(len(result['events']),1)
            self.assertEqual(result['pendingReviewCount'],1)
            held=json.loads((data/'review-needed.json').read_text())
            self.assertEqual(held['events'][0]['id'],'manual-pending')
            self.assertEqual((data/'source-cache.json').read_bytes(),original_cache)
            self.assertEqual((data/'manual-events.json').read_bytes(),original_manual)

    def test_all_network_sources_fail_without_changing_publication_date(self):
        event=update.make_event('sniec-old','场馆','https://example.org/exhibit','食品展',('2026-12-03','2026-12-05'),'sniec',STAMP)
        unit={'events':[event],'pending':[],'venues':{},'status':'ok','lastSuccessAt':STAMP,'lastAttemptAt':STAMP,'error':None}
        with tempfile.TemporaryDirectory() as folder:
            data=Path(folder)
            update.atomic_json(data/'source-cache.json',{'schemaVersion':1,'units':{'sniec:2026-12':unit}})
            update.atomic_json(data/'exhibitions.json',{'events':[event],'generatedAt':STAMP})
            args=argparse.Namespace(from_month='2026-12',months=1,cache_only=False)
            with patch.object(update,'DATA',data),patch.object(update,'fetch',side_effect=OSError('offline')),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(update.run(args),2)
            result=json.loads((data/'exhibitions.json').read_text())
            self.assertEqual(result['generatedAt'],STAMP)
            self.assertEqual(result['events'][0]['verifiedAt'],STAMP)
            self.assertEqual(result['coverage'][0]['status'],'failed')

    def test_atomic_json_keeps_readable_file_permissions(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'data.json'
            update.atomic_json(path,{'first':1})
            self.assertEqual(path.stat().st_mode & 0o777,0o644)
            path.chmod(0o640)
            update.atomic_json(path,{'second':2})
            self.assertEqual(path.stat().st_mode & 0o777,0o640)

    def test_failed_source_preserves_success_time_and_records(self):
        old={'events':[{'id':'one','verifiedAt':STAMP}],'pending':[],'lastSuccessAt':STAMP,'status':'ok'}
        old_copy=copy.deepcopy(old)
        result=update.preserve_on_failure(old,'HTTP 403','2026-12-11T09:00:00+08:00')
        self.assertEqual(result['events'],old['events'])
        self.assertEqual(result['lastSuccessAt'],STAMP)
        self.assertEqual(result['status'],'failed')
        self.assertEqual(old,old_copy)

    def test_exact_cross_source_duplicate_retains_previous_favorite_id(self):
        filing=update.make_event('sww-abc','备案','https://example.org/filing','2026食品展',('2026-12-03','2026-12-05'),'sniec',STAMP,'filing')
        venue=update.make_event('sniec-101','场馆','https://example.org/venue','食品展',('2026-12-03','2026-12-05'),'sniec',STAMP)
        merged=update.merge_events([filing,venue],[filing])
        self.assertEqual(len(merged),1)
        self.assertEqual(merged[0]['id'],'sww-abc')
        self.assertEqual(merged[0]['dateConfidence'],'venue')
        self.assertEqual(len(merged[0]['sources']),2)

    def test_distinct_same_date_fairs_stay_distinct(self):
        items=[update.make_event('sniec-'+str(i),'场馆','https://example.org/',title,('2026-12-03','2026-12-05'),'sniec',STAMP) for i,title in enumerate(['食品展','饮料展'])]
        self.assertEqual(len(update.merge_events(items)),2)

    def test_chinese_edition_numbers_normalize_without_changing_event_words(self):
        equivalents={'一':1,'二':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,
                     '十':10,'十一':11,'十五':15,'二十':20,'二十一':21,'三十三':33,'九十九':99}
        for chinese,number in equivalents.items():
            with self.subTest(edition=chinese):
                self.assertEqual(update.normalized_title(f'2026第{chinese}届上海国际客车展览会'),
                                 update.normalized_title(f'第{number}届上海国际客车展览会'))
        self.assertNotEqual(update.normalized_title('第十五届上海国际客车展览会'),
                            update.normalized_title('第十五届上海国际轨道交通展览会'))
        self.assertNotEqual(update.normalized_title('第十五届上海国际客车展览会'),
                            update.normalized_title('第十六届上海国际客车展览会'))

    def test_bus_exhibition_duplicate_merges_both_sources_only_with_same_dates(self):
        filing=update.make_event('sww-bus','备案','https://example.org/filing','2026第十五届上海国际客车展览会',('2026-12-09','2026-12-11'),'sniec',STAMP,'filing')
        venue=update.make_event('sniec-bus','场馆','https://example.org/venue','第15届上海国际客车展览会',('2026-12-09','2026-12-11'),'sniec',STAMP)
        next_date=copy.deepcopy(venue)
        next_date.update(id='sniec-bus-next',startDate='2027-12-09',endDate='2027-12-11')
        next_date['sources']=[{'id':next_date['id'],'label':'场馆','url':'https://example.org/next'}]
        different_show=update.make_event('sniec-rail','场馆','https://example.org/rail','第15届上海国际轨道交通展览会',('2026-12-09','2026-12-11'),'sniec',STAMP)
        merged=update.merge_events([filing,venue,next_date,different_show],[venue])
        self.assertEqual(len(merged),3)
        bus=next(e for e in merged if e['id']=='sniec-bus')
        self.assertEqual({s['id'] for s in bus['sources']},{'sww-bus','sniec-bus'})
        self.assertEqual(bus['dateConfidence'],'venue')

    def test_unsafe_links_rejected(self):
        self.assertIsNone(update.safe_url('javascript:alert(1)'))
        self.assertIsNone(update.safe_url('data:text/html,test'))


if __name__=='__main__': unittest.main()
