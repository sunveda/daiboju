import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tsunamiRegionPrefs } from '../api/_lib/areas.js';
import { fromP2P, isAlertable } from '../api/_lib/hazards.js';

const codes = name => tsunamiRegionPrefs(name).map(pref => pref.code).sort();

// Prefecture column of JMA's municipal crosswalk (2026-03-26).
// https://www.jma.go.jp/jma/kishou/know/jishin/joho/tsunami-yohoku/tsunami_shichouson.pdf
test('all 66 JMA coastal regions route to the prefectures in the municipal crosswalk', () => {
  const singlePrefecture = {
    '01': ['オホーツク海沿岸', '北海道太平洋沿岸東部', '北海道太平洋沿岸中部', '北海道太平洋沿岸西部', '北海道日本海沿岸北部', '北海道日本海沿岸南部'],
    '02': ['陸奥湾', '青森県日本海沿岸', '青森県太平洋沿岸'],
    '03': ['岩手県'],
    '04': ['宮城県'],
    '05': ['秋田県'],
    '06': ['山形県'],
    '07': ['福島県'],
    '08': ['茨城県'],
    '12': ['千葉県九十九里・外房', '千葉県内房'],
    '13': ['伊豆諸島', '小笠原諸島'],
    '14': ['相模湾・三浦半島'],
    '15': ['新潟県上中下越', '佐渡'],
    '16': ['富山県'],
    '17': ['石川県能登', '石川県加賀'],
    '18': ['福井県'],
    '22': ['静岡県'],
    '23': ['愛知県外海'],
    '24': ['三重県南部'],
    '26': ['京都府'],
    '27': ['大阪府'],
    '28': ['兵庫県北部', '兵庫県瀬戸内海沿岸', '淡路島南部'],
    '30': ['和歌山県'],
    '31': ['鳥取県'],
    '32': ['島根県出雲・石見', '隠岐'],
    '33': ['岡山県'],
    '34': ['広島県'],
    '35': ['山口県瀬戸内海沿岸', '山口県日本海沿岸'],
    '36': ['徳島県'],
    '37': ['香川県'],
    '38': ['愛媛県瀬戸内海沿岸', '愛媛県宇和海沿岸'],
    '39': ['高知県'],
    '40': ['福岡県瀬戸内海沿岸', '福岡県日本海沿岸'],
    '41': ['佐賀県北部'],
    '42': ['長崎県西方', '壱岐・対馬'],
    '43': ['熊本県天草灘沿岸'],
    '44': ['大分県瀬戸内海沿岸', '大分県豊後水道沿岸'],
    '45': ['宮崎県'],
    '46': ['鹿児島県東部', '鹿児島県西部', '種子島・屋久島地方', '奄美群島・トカラ列島'],
    '47': ['沖縄本島地方', '宮古島・八重山地方', '大東島地方'],
  };
  const expected = new Map([
    ['東京湾内湾', ['12', '13', '14']],
    ['伊勢・三河湾', ['23', '24']],
    ['有明・八代海', ['40', '41', '42', '43']],
  ]);
  for (const [code, names] of Object.entries(singlePrefecture)) {
    for (const name of names) expected.set(name, [code]);
  }
  assert.equal(expected.size, 66);
  for (const [name, prefectures] of expected) assert.deepEqual(codes(name), prefectures, name);
});

test('unknown and incomplete area names do not select recipients', () => {
  for (const name of [null, {}, '', '  ', '瀬戸内海沿岸', '津軽海峡', '新潟県の一部', '東京都']) {
    assert.deepEqual(codes(name), []);
  }
  assert.deepEqual(codes(' オホーツク海沿岸 '), ['01']);
});

test('unrecognized grades cannot erase a warning from another region of the same prefecture', () => {
  const warning = { name: '北海道太平洋沿岸東部', grade: 'MajorWarning', maxHeight: { description: 'sample' } };
  const bulletin = { code: 552, issue: { time: '2026/01/01 00:00:00' } };
  for (const grade of ['FutureGrade', 'constructor', '', null, ['Warning'], 'Unknown']) {
    const other = { name: 'オホーツク海沿岸', grade };
    for (const areas of [[warning, other], [other, warning]]) {
      const stages = fromP2P({ ...bulletin, areas });
      assert.equal(stages.length, 2);
      for (const stage of stages) {
        assert.equal(stage.areas.length, 1);
        const [area] = stage.areas;
        assert.equal(area.prefCode, '01');
        assert.equal(area.grade, 'MajorWarning');
        assert.equal(area.region, warning.name);
        assert.equal(area.height, 'sample');
        assert.equal(isAlertable('tsunami:stage1', area), true);
      }
    }
  }
});

test('a malformed entry does not interrupt a valid shared-bay advisory', () => {
  const bulletin = { code: 552, issue: { time: '2026/01/01 00:00:00' } };
  for (const areas of [{}, null, [null, { name: '東京湾内湾', grade: ['Warning'] }]]) {
    assert.deepEqual(fromP2P({ ...bulletin, areas }), []);
  }
  const areas = [null, { name: '東京湾内湾', grade: 'Watch' }, { name: '千葉県内房', grade: 'FutureGrade' }];
  const stages = fromP2P({ ...bulletin, areas });
  assert.equal(stages.length, 2);
  assert.deepEqual(stages[1].areas.map(a => a.prefCode).sort(), ['12', '13', '14']);
  assert.ok(stages[0].areas.every(a => !isAlertable('tsunami:stage1', a)));
  assert.ok(stages[1].areas.every(a => isAlertable('tsunami', a)));
  assert.deepEqual(fromP2P({ ...bulletin, areas, cancelled: true }), []);
});

// Region/grade pairs from P2P's 2025-07-30 09:40 bulletin, limited to four regions.
// https://api.p2pquake.net/v2/jma/tsunami/68896a0064680b00075a51de
test('a P2P bulletin keeps the Okhotsk advisory and the strongest grade per prefecture', () => {
  const regions = [
    { name: 'オホーツク海沿岸', grade: 'Watch' },
    { name: '東京湾内湾', grade: 'Watch' },
    { name: '伊勢・三河湾', grade: 'Watch' },
    { name: '千葉県九十九里・外房', grade: 'Warning' },
  ];
  for (const areas of [regions, [...regions].reverse()]) {
    const events = fromP2P({ code: 552, issue: { time: '2025/07/30 09:40:10' }, areas });
    assert.deepEqual(events.map(e => e.stage), [1, 2]);
    for (const event of events) {
      assert.deepEqual(Object.fromEntries(event.areas.map(a => [a.prefCode, a.grade])), {
        '01': 'Watch', '12': 'Warning', '13': 'Watch', '14': 'Watch', '23': 'Watch', '24': 'Watch',
      });
      assert.equal(event.areas.length, 6);
    }
    assert.deepEqual(events[0].areas.filter(a => isAlertable('tsunami:stage1', a)).map(a => a.prefCode), ['12']);
  }
});
