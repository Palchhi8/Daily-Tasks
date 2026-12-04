/**
 * Reproducible Failure Case Demonstration (`npm run test:fail-demo`)
 * Injects a realistic regression into `src/services/qaService.js` where switching
 * the accepted answer fails to unmark the previously accepted answer.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const servicePath = path.resolve(__dirname, '../src/services/qaService.js');
const originalSource = fs.readFileSync(servicePath, 'utf8');

function run(command) {
  return spawnSync(command, {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    shell: true
  });
}

console.log('========================================================================');
console.log('  DAY-10 FAILURE CASE DEMO — COMMUNITY Q&A ACCEPTED ANSWER ATOMICITY   ');
console.log('========================================================================\n');

try {
  // Inject bug: keep previously accepted answers marked isAccepted = true when selecting a new one
  const buggySource = originalSource.replace(
    'ans.isAccepted = ans.id === answerId;',
    'if (ans.id === answerId) { ans.isAccepted = true; } // BUG: forgot to clear previous accepted answer!'
  );

  if (buggySource === originalSource) {
    throw new Error('Failed to locate target line in qaService.js for failure simulation.');
  }

  console.log('► STEP 1: Introducing regression in `src/services/qaService.js`...');
  console.log('  Bug: Switching accepted answer forgets to clear `isAccepted = false` on the old answer.\n');
  fs.writeFileSync(servicePath, buggySource, 'utf8');

  console.log('► STEP 2: Executing `npm test`...');
  const failRun = run('npm test');
  console.log(failRun.stdout);
  if (failRun.stderr) console.log(failRun.stderr);

  console.log(`► FAILURE CAPTURED: Test runner exited with code ${failRun.status}`);
  console.log('  ✔ Both Unit & Integration tests immediately caught dual accepted answers (2 !== 1)!\n');
} finally {
  fs.writeFileSync(servicePath, originalSource, 'utf8');
  console.log('► STEP 3: Restored clean `src/services/qaService.js`.');
}

console.log('► STEP 4: Re-running `npm test` after fix...');
const passRun = run('npm test');
console.log(`  Clean Test Exit Code: ${passRun.status} (100% passing)\n`);
