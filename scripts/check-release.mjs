// Checks that a release agrees with itself: the version in package.json and package-lock.json, the
// notes, and the tag when there is one. Usage: node scripts/check-release.mjs [v<version>]
import { existsSync, readFileSync } from 'node:fs';

const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
const tag = process.argv[2];
const { version } = json('package.json');
const notes = `release-notes/${version}.md`;

const faults = [
  !/^\d+\.\d+\.\d+$/.test(version) && `package.json is at ${version}, which is not a release`,
  json('package-lock.json').version !== version && 'package-lock.json is at another version',
  tag && tag !== `v${version}` && `the tag is ${tag}, and package.json is at ${version}`,
  !existsSync(notes) && `${notes} is missing`,
  existsSync(notes) &&
    !readFileSync(notes, 'utf8').startsWith(`# agent-fleet ${version}\n`) &&
    `${notes} does not start with "# agent-fleet ${version}"`,
].filter(Boolean);

for (const fault of faults) console.error(`release: ${fault}`);
if (faults.length > 0) process.exit(1);
console.log(version);
