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

// A second row can make an otherwise unchanged selection ambiguous between
// browsing and replay. Validate the entire reader result before indexing it.
export function checkMunicipalTimeline(rows) {
  if (!Array.isArray(rows)) throw new Error('Missing bulletin list');
  const ids = new Set();
  let lastTime = -Infinity;
  for (const row of rows) {
    if (!validMunicipalStatus(row)) throw new Error('Invalid municipal status or level');
    const { id, issuedAt } = row;
    if (typeof id !== 'string' || !id.trim() || ids.has(id))
      throw new Error('Missing or duplicate municipal bulletin ID');
    const date = typeof issuedAt === 'string' &&
      /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(issuedAt);
    const time = date && Date.parse(issuedAt);
    // Date.parse normalizes some impossible dates into the following month.
    if (!Number.isFinite(time) || new Date(date[1]).toISOString().slice(0, 10) !== date[1] || time <= lastTime)
      throw new Error('Invalid or out-of-order municipal issue time');
    ids.add(id);
    lastTime = time;
  }
}
