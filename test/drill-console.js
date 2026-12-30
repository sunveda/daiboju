import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { checkMunicipalTimeline, issueInstant, municipalChoices, reportedChange, previousLevelDiffers, sameMunicipalSelection, followedIssue, sameIssue, samePreviousIssue, checkJointHistory } from '../public/municipal-timeline.js';

export const html = readFileSync(new URL('../public/demo.html', import.meta.url), 'utf8');
// Inject the browser module into the isolated script without a module loader.
const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1]
  .replace("import { checkMunicipalTimeline, issueInstant, municipalChoices, reportedChange, previousLevelDiffers, sameMunicipalSelection, followedIssue, sameIssue, samePreviousIssue, checkJointHistory } from './municipal-timeline.js';", '');

export function runConsole(globals) {
  return runInNewContext('(async () => {' + script + '\n})()', { ...globals, checkMunicipalTimeline, issueInstant, municipalChoices, reportedChange, previousLevelDiffers, sameMunicipalSelection, followedIssue, sameIssue, samePreviousIssue, checkJointHistory });
}
