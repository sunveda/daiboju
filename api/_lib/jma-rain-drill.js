// Drill-only replay of one R06 bulletin type and issuance state verified with JMA's sample.
import { prefByCode } from './areas.js';

export function replayRainSample(report) {
  const group = report.warningGroup;
  if (
    report.title !== '気象警報・注意報（Ｒ０６）（大雨）' ||
    report.infoKind !== '気象警報・注意報' ||
    report.infoKindVersion !== '1.5_0' ||
    report.status !== '通常' ||
    report.infoType !== '発表' ||
    group?.type !== '気象警報・注意報（府県予報区等）' ||
    group.details?.length !== 1
  )
    return [];

  const [item] = group.details;
  if (item?.fullStatus !== '全域' || item.kinds?.length !== 1 || item.areas?.length !== 1) return [];
  const [kind] = item.kinds;
  const [area] = item.areas;
  if (kind?.name !== 'レベル３大雨警報' || kind.code !== '03' || kind.status !== '発表') return [];
  if (typeof area?.code !== 'string') return [];
  const pref = prefByCode(area.code.slice(0, 2));
  if (!pref || area.code !== pref.code + '0000' || area.name !== pref.ja) return [];

  const bulletin = {
    id: 'jma-rain-' + report.sourceSha256,
    drill: true,
    source: 'drill',
    hazard: 'rain',
    issuedAt: report.reportedAt,
    areas: [{ prefCode: pref.code, level: 3 }],
    facts: {
      kind: 'JMA published exercise sample',
      warning: kind.name,
      reportTime: report.reportedAt,
      area: area.name,
      areaCode: area.code,
      warningCode: kind.code,
      infoKindVersion: report.infoKindVersion,
    },
  };
  return [
    { ...bulletin, stage: 1 },
    { ...bulletin, stage: 2 },
  ];
}
