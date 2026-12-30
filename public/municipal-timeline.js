// Match municipal_bulletin in scripts/build_jma_rain_drill.py. Previous
// levels are supplied by the report, never inferred from adjacent rows.
const municipalDowngrades = new Map([
  ['警報から注意報', [3, 2]], ['危険警報から警報', [4, 3]], ['危険警報から注意報', [4, 2]],
  ['特別警報から警報', [5, 3]], ['特別警報から危険警報', [5, 4]],
]);
function validMunicipalStatus({ status, level, previousLevel }) {
  const validLevel = value => Number.isInteger(value) && value >= 2 && value <= 5;
  if (previousLevel != null && !validLevel(previousLevel)) return false;
  if (status === '発表警報・注意報はなし') return level === null && previousLevel == null;
  if (status === '解除') return level === null;
  if (status === '発表' || status === '継続') return validLevel(level);
  const pair = municipalDowngrades.get(status);
  return !!pair && level === pair[1] && (previousLevel == null || previousLevel === pair[0]);
}

// A drill can reuse one bulletin ID across municipalities and archive
// revisions. Compare the chosen area's evidence in both directions of the request.
export function sameMunicipalSelection(expected, actual) {
  if (!expected || !actual || !expected.municipality || !actual.municipality) return false;
  return expected.municipality.code === actual.municipality.code &&
    expected.municipality.name === actual.municipality.name &&
    ['id', 'issuedAt', 'status', 'level', 'previousLevel', 'warning', 'code', 'sourceSha256']
      .every(field => expected[field] === actual[field]);
}

// Follow mode sends just the selected report and its immediate saved neighbor.
export function followedIssue({ id, issuedAt, status, level, previousLevel }) {
  return { id, issuedAt, status, level, previousLevel };
}

export function sameIssue(expected, actual) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) || !actual) return false;
  return actual.id === expected.id && actual.issuedAt === expected.issuedAt &&
    actual.status === expected.status && actual.level === expected.level &&
    actual.previousLevel === expected.previousLevel;
}

export function samePreviousIssue(expected, actual) {
  return actual === undefined ? expected === null : sameIssue(expected, actual);
}

// Match the archive inspector. A gap or an adjacent report cannot establish a change.
export function reportedChange(row) {
  if (!validMunicipalStatus(row)) return null;
  if (row.status === '解除') return 'cancellation';
  const { previousLevel, level } = row;
  if (!Number.isInteger(previousLevel) || !Number.isInteger(level) || previousLevel === level) return null;
  return level > previousLevel ? 'escalation' : 'downgrade';
}

export function previousLevelDiffers(earlier, reported) {
  return Number.isInteger(earlier) && Number.isInteger(reported) && earlier !== reported;
}

export function municipalChoices(groups, wanted) {
  const choices = [];
  for (const { areas, bulletins } of groups) {
    // Keep the original report IDs and order. Areas sharing a timeline share its filtered rows.
    const rows = wanted === 'all' ? bulletins : bulletins.filter((row, index) => {
      if (wanted === 'mismatch') return previousLevelDiffers(bulletins[index - 1]?.level, row.previousLevel);
      const change = reportedChange(row);
      return wanted === 'any' ? change !== null : change === wanted;
    });
    if (rows.length) for (const { code, name } of areas) choices.push({ code, name, rows, timeline: bulletins });
  }
  return choices.sort((a, b) => a.code.localeCompare(b.code));
}

// Use the offset to compare whole seconds. Preserve fractional digits separately
// because Date.parse alone would collapse distinct microsecond archive entries.
export function issueInstant(value) {
  const fraction = /\.([0-9]+)/.exec(value)?.[1] ?? '';
  const second = value.replace(/\.[0-9]+/, '');
  return new Date(second).toISOString().slice(0, -5) + '.' + fraction.replace(/0+$/, '');
}

// A second row can make an otherwise unchanged selection ambiguous between
// browsing and replay. Validate the entire reader result before indexing it.
export function checkMunicipalTimeline(rows) {
  if (!Array.isArray(rows)) throw new Error('Missing bulletin list');
  const ids = new Set();
  let lastTime = '';
  for (const row of rows) {
    if (!validMunicipalStatus(row)) throw new Error('Invalid municipal status or level');
    const { id, issuedAt } = row;
    if (typeof id !== 'string' || !id.trim() || ids.has(id))
      throw new Error('Missing or duplicate municipal bulletin ID');
    const date = typeof issuedAt === 'string' &&
      /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(issuedAt);
    // Date.parse normalizes some impossible dates into the following month.
    if (!date || !Number.isFinite(Date.parse(issuedAt)) ||
        new Date(date[1]).toISOString().slice(0, 10) !== date[1])
      throw new Error('Invalid municipal issue time');
    // Fixed-width UTC seconds followed by the significant fractional digits
    // sort chronologically. Equal instants with different offsets stay tied.
    const time = issueInstant(issuedAt);
    if (!/^\d{4}-/.test(time) || time <= lastTime)
      throw new Error('Invalid or out-of-order municipal issue time');
    ids.add(id);
    lastTime = time;
  }
}

// Validate the local CLI snapshot before displaying even a filtered page.
// Each product has its own positions, levels and download queue.
export function checkJointHistory({ areaCode, municipality, products, timeline, start, end }) {
  const validDay = day => typeof day === 'string' && /^\d{4}-\d\d-\d\d$/.test(day) &&
    new Date(day).toISOString().slice(0, 10) === day;
  const count = n => Number.isSafeInteger(n) && n >= 0;
  if (typeof areaCode !== 'string' || !/^\d{7}$/.test(areaCode) ||
      (municipality !== null && (municipality.code !== areaCode ||
       typeof municipality.name !== 'string' || !municipality.name.trim())) ||
      !validDay(start) || !validDay(end) || start > end || !Array.isArray(timeline))
    throw new Error('Invalid archive selection');
  let last = '';
  for (const { issuedAt, rain, landslide } of timeline) {
    if ((!rain && !landslide) || typeof issuedAt !== 'string' ||
        !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?\+09:00$/.test(issuedAt) ||
        !validDay(issuedAt.slice(0, 10)) || issuedAt.slice(0, 10) < start ||
        issuedAt.slice(0, 10) > end || issueInstant(issuedAt) <= last)
      throw new Error('Invalid archive issue time');
    last = issueInstant(issuedAt);
  }
  const origins = new Map(), gaps = new Map();
  for (const key of ['rain', 'landslide']) {
    const totals = products[key];
    const rows = [];
    let omitted = 0;
    let origin = null, previous = null, gap = false, boundary = null;
    for (const entry of timeline) {
      if (!(key in entry)) continue;
      const { bulletin, unlistedReports } = entry[key];
      if (!count(unlistedReports) || (bulletin === null && !unlistedReports))
        throw new Error('Missing report evidence');
      omitted += unlistedReports;
      if (unlistedReports) gap = true;
      if (bulletin === null) continue;
      if (!municipality || bulletin.position !== rows.length + 1 ||
          bulletin.reportedChange !== reportedChange(bulletin))
        throw new Error('Inconsistent bulletin');
      // Match trace_municipal_updates. Omissions tied with either endpoint
      // break continuity because reports at the same instant have no ordering.
      let link;
      if (bulletin.status === '発表') {
        link = 'issuance';
        origin = { id: bulletin.bulletinId, issuedAt: entry.issuedAt, position: bulletin.position };
      } else if (bulletin.status === '発表警報・注意報はなし') {
        link = 'no_warning';
      } else if (!origin) {
        link = 'no_linked_issuance';
      } else if (gap) {
        link = 'area_omitted';
      } else if (!Number.isInteger(previous.level) || !Number.isInteger(bulletin.previousLevel)) {
        link = 'unknown_previous_level';
      } else {
        link = previous.level === bulletin.previousLevel ? 'linked' : 'previous_level_mismatch';
      }
      if (link !== 'issuance' && link !== 'linked') origin = null;
      if (bulletin.link !== link || bulletin.issuanceId !== (origin?.id ?? null))
        throw new Error('Inconsistent issuance link');
      // Mirror issuance_gaps. Keep the first broken link for later updates.
      // A cancellation can have its own gap and only cuts off subsequent rows.
      if (origin) {
        origins.set(bulletin, origin);
        boundary = null;
      } else {
        if (!boundary || link !== 'no_linked_issuance') {
          boundary = { bulletin, issuedAt: entry.issuedAt,
            reason: link === 'no_linked_issuance' ? 'no_initial_issuance' : link };
        }
        if (link !== 'no_warning') gaps.set(bulletin, boundary);
      }
      if (bulletin.status === '解除') {
        origin = null;
        boundary = { bulletin, issuedAt: entry.issuedAt, reason: 'after_cancellation' };
      }
      previous = bulletin;
      gap = unlistedReports > 0;
      rows.push({ ...bulletin, id: bulletin.bulletinId, issuedAt: entry.issuedAt });
    }
    checkMunicipalTimeline(rows);
    if (totals.bulletinCount !== rows.length || totals.unlistedReports !== omitted ||
        !count(totals.pendingDownloads) || !count(totals.retryPending) ||
        totals.retryPending > totals.pendingDownloads)
      throw new Error('Inconsistent product summary');
  }
  return { origins, gaps };
}
