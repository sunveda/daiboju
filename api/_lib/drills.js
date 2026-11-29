// Drill scenarios for the stage demo and for testing. Earthquake and tsunami drills use the real
// P2P Earthquake Information message shapes, so they exercise exactly the same code path as a real event.
import { randomUUID } from 'node:crypto';
import hakoneSample from './jma-hakone-sample.json' with { type: 'json' };
import landslideTimelines from './jma-landslide-sample.json' with { type: 'json' };
import rainTimelines from './jma-rain-timelines.json' with { type: 'json' };
import nagoHistory from './jma-nago-rain-history.json' with { type: 'json' };
import nagoLandslideHistory from './jma-nago-landslide-history.json' with { type: 'json' };
import nagoRain from './jma-nago-rain.json' with { type: 'json' };
import rainSample from './jma-rain-sample.json' with { type: 'json' };
import { replayRainSample } from './jma-rain-drill.js';
import { fromP2P, isAlertable } from './hazards.js';

const now = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }).replace(/-/g, '/');

function quakeMsgs(points, hypocenter, maxScale, domesticTsunami = 'None') {
  const t = now();
  const earthquake = { time: t, hypocenter, maxScale, domesticTsunami };
  return [
    { code: 551, id: 'drill', time: t, issue: { type: 'ScalePrompt', time: t }, earthquake, points },
    { code: 551, id: 'drill', time: t, issue: { type: 'DetailScale', time: t }, earthquake, points },
  ];
}

function municipalStages(bulletin, hazard, hazardLabel, kind) {
  if (bulletin.level === null) return [];
  const { municipality, level, issuedAt, id } = bulletin;
  const areaName = municipality.code === '1410011' ? 'Northern Yokohama' : municipality.name;
  const area = { prefCode: municipality.code.slice(0, 2), municipality, level,
    scopeLabel: { en: `${areaName} · ${hazardLabel.en} level ${level}`, ja: `${municipality.name}・${hazardLabel.ja}レベル${level}` } };
  if (!isAlertable(hazard, area)) return [];
  return [1, 2].map(stage => ({
    id: `jma-${hazard}-${id}`, source: 'drill', hazard, issuedAt, stage,
    areas: [area], facts: { kind, bulletin },
  }));
}

function municipalSelector(label, defaultArea, timelines, build) {
  return {
    label,
    defaultArea,
    municipalTimelines: timelines,
    bulletins: timelines.flatMap(({ areas, bulletins }) =>
      areas.flatMap(municipality => bulletins.map(b => ({ ...b, municipality })))),

    build,
  };
}

function municipalExercise(label, hazard, hazardLabel, timelines) {
  return municipalSelector(label, '1410011', timelines,
    b => municipalStages(b, hazard, hazardLabel, 'JMA published exercise sample'));
}

const landslideLabel = { en: 'landslide', ja: '土砂災害' };
const rainLabel = { en: 'heavy rain', ja: '大雨' };

export function archivedRainScenarios(report) {
  return Object.fromEntries(report.warnings.map(warning => {
    const { municipality, level } = warning;
    const id = report.sourceSha256 + '-' + municipality.code;
    const bulletin = { ...warning, issuedAt: report.issuedAt, id, sourceSha256: report.sourceSha256 };
    return ['jma-archived-rain-' + id, {
      label: `Replay archived JMA rain warning · ${municipality.name} (${municipality.code}) · level ${level} · ${report.issuedAt}`,
      build: () => municipalStages(bulletin, 'rain', rainLabel, 'Archived JMA municipal heavy-rain warning'),
    }];
  }));
}

function archivedStages(b, hazard) {
  const label = hazard === 'rain' ? rainLabel : landslideLabel;
  const sourceKind = hazard === 'rain' ? 'Archived JMA municipal heavy-rain warning' : 'Archived JMA municipal landslide warning';
  return b.status === '発表' ? municipalStages(b, hazard, label, sourceKind) : [];
}

export function archivedMunicipalHistory({ municipality, bulletins }, hazard, local = false) {
  return {
    label: `Replay ${local ? 'locally loaded' : 'archived JMA'} ${hazard} history · ${municipality.name} (${municipality.code})`,
    defaultArea: municipality.code,
    bulletins: bulletins.map(b => ({ ...b, municipality })),
    build: b => archivedStages(b, hazard),
  };
}

export function archivedAreaScenario(label, timelines, hazard) {
  return municipalSelector(label, timelines[0].areas[0].code, timelines, b => archivedStages(b, hazard));
}

export const SCENARIOS = {
  ...archivedRainScenarios(nagoRain),
  'jma-nago-rain-history': archivedMunicipalHistory(nagoHistory, 'rain'),
  'jma-nago-landslide-history': archivedMunicipalHistory(nagoLandslideHistory, 'landslide'),
  'jma-yokohama-landslide': municipalExercise('Preview JMA’s Kanagawa landslide exercise',
    'landslide', landslideLabel, landslideTimelines),
  'jma-kanagawa-municipal-rain': municipalExercise('Preview JMA’s Kanagawa municipal heavy-rain exercise',
    'rain', rainLabel, rainTimelines),
  'jma-hakone-volcano': {
    label: 'Preview JMA’s Hakone Town level 5 volcano exercise',
    build: () => [1, 2].map((stage) => ({ ...hakoneSample, stage })),
  },
  'jma-kanagawa-rain': {
    label: 'Replay JMA’s Kanagawa level 3 heavy-rain exercise',
    build: () => replayRainSample(rainSample),
  },
  'tokyo-quake': {
    label: 'Tokyo Bay earthquake, intensity 6-',
    build: () => quakeMsgs(
      [
        { pref: '東京都', addr: '東京千代田区', isArea: false, scale: 55 },
        { pref: '神奈川県', addr: '横浜中区', isArea: false, scale: 50 },
        { pref: '千葉県', addr: '千葉中央区', isArea: false, scale: 45 },
      ],
      { name: '東京湾', latitude: 35.5, longitude: 139.9, depth: 30, magnitude: 6.8 },
      55,
    ).flatMap((m) => fromP2P(m)),
  },
  'chiba-tsunami': {
    label: 'Boso offshore earthquake with tsunami warning',
    build: () => [
      ...quakeMsgs(
        [{ pref: '千葉県', addr: '銚子市', isArea: false, scale: 50 }],
        { name: '千葉県東方沖', latitude: 35.6, longitude: 141.0, depth: 10, magnitude: 7.4 },
        50,
        'Warning',
      ).flatMap((m) => fromP2P(m)),
      ...fromP2P({
        code: 552, id: 'drill', time: now(), cancelled: false, issue: { source: '気象庁', time: now(), type: 'Focus' },
        areas: [
          { grade: 'Warning', immediate: true, name: '千葉県九十九里・外房', firstHeight: { condition: '津波到達中と推測' }, maxHeight: { description: '３ｍ', value: 3 } },
          { grade: 'Watch', immediate: false, name: '東京湾内湾', firstHeight: { arrivalTime: now() }, maxHeight: { description: '１ｍ', value: 1 } },
        ],
      }),
    ],
  },
  'okinawa-typhoon': {
    label: 'Typhoon over Okinawa, evacuation level 4',
    build: () => {
      const base = { source: 'drill', hazard: 'typhoon', issuedAt: now(), facts: { kind: 'Typhoon', name: 'Typhoon No. 22 (drill)', warning: 'Storm warning (暴風警報), heavy rain warning', evacuationLevel: 4, peak: 'tonight' } };
      return [
        { ...base, id: 'ty-drill', stage: 1, areas: [{ prefCode: '47', level: 3 }] },
        { ...base, id: 'ty-drill', stage: 2, areas: [{ prefCode: '47', level: 4 }] },
      ];
    },
  },
  'kumamoto-rain': {
    label: 'Linear rainband over Kumamoto, level 4',
    build: () => {
      const base = { source: 'drill', hazard: 'rain', issuedAt: now(), facts: { kind: 'Heavy rain', warning: 'Heavy rain warning (大雨警報), landslide alert', evacuationLevel: 4, note: 'Linear rainband (線状降水帯) observed' } };
      return [
        { ...base, id: 'rn-drill', stage: 1, areas: [{ prefCode: '43', level: 3 }] },
        { ...base, id: 'rn-drill', stage: 2, areas: [{ prefCode: '43', level: 4 }] },
      ];
    },
  },
};

/** Replays the most recent real earthquake report from P2P Earthquake Information, as a drill. */
async function latestReal() {
  const res = await fetch('https://api.p2pquake.net/v2/history?codes=551&limit=20', { signal: AbortSignal.timeout(8000) });
  const list = await res.json();
  const msg = list.find((m) => fromP2P(m, { minScale: 10 }).length);
  if (!msg) return [];
  return [
    ...fromP2P({ ...msg, issue: { ...msg.issue, type: 'ScalePrompt' } }, { minScale: 10 }),
    ...fromP2P({ ...msg, issue: { ...msg.issue, type: 'DetailScale' } }, { minScale: 10 }),
  ].map((e) => ({ ...e, areas: e.areas.map((a) => ({ ...a, scale: Math.max(a.scale, 40) })) }));
}

export async function buildDrill(name, bulletin) {
  const scenario = Object.hasOwn(SCENARIOS, name) ? SCENARIOS[name] : null;
  if (scenario?.bulletins && !scenario.bulletins.includes(bulletin)) return null;
  const events = name === 'p2p-latest' ? await latestReal() : scenario?.build(bulletin);
  if (!events) return null;
  const runId = randomUUID();
  return events.map((e) => ({ ...e, id: `${e.id}-drill-${runId}`, drill: true }));
}
