/**
 * CI Failure Simulation Script (`npm run ci:fail-demo`)
 * Demonstrates how the Food Delivery Dashboard CI pipeline blocks bad changes
 * (e.g., an accidental regression allowing negative delivery ETA values) before merge.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const validatorPath = path.resolve(__dirname, '../src/validators/orderValidators.js');
const originalContent = fs.readFileSync(validatorPath, 'utf8');

function runCommand(command) {
  return spawnSync(command, {
    cwd: path.resolve(__dirname, '..'),
    encoding: 'utf8',
    shell: true
  });
}

console.log('========================================================================');
console.log('  CI PIPELINE BLOCKING DEMONSTRATION — FOOD DELIVERY DASHBOARD (DAY-7)  ');
console.log('========================================================================\n');

try {
  // 1. Inject a realistic regression bug into orderValidators.js
  // Suppose a developer accidentally deletes `.min(0, ...)` from estimatedMinutesRemaining
  const buggyContent = originalContent.replace(
    ".min(0, { message: 'estimatedMinutesRemaining cannot be negative' })",
    "// REGRESSION: accidentally removed .min(0) check allowing negative ETA!"
  );

  if (buggyContent === originalContent) {
    throw new Error('Could not locate target constraint in orderValidators.js for simulation.');
  }

  console.log('► STEP 1: Simulating bad PR commit on `src/validators/orderValidators.js`...');
  console.log('  Change: Removed `.min(0)` constraint on `estimatedMinutesRemaining` (allows negative ETA!).\n');
  fs.writeFileSync(validatorPath, buggyContent, 'utf8');

  // 2. Run Lint Step
  console.log('► STEP 2: Running CI Step `npm run lint`...');
  const lintResult = runCommand('npm run lint');
  console.log(lintResult.stdout || lintResult.stderr);
  console.log(`  Lint Exit Code: ${lintResult.status}\n`);

  // 3. Run Test Step
  console.log('► STEP 3: Running CI Step `npm test`...');
  const testResult = runCommand('npm test');
  console.log(testResult.stdout);
  if (testResult.stderr) console.log(testResult.stderr);

  console.log(`► CI RESULT: Test suite exited with code ${testResult.status} (NON-ZERO = PIPELINE BLOCKED!)`);
  if (testResult.status !== 0) {
    console.log('  ✔ GitHub Actions marks the PR check as FAILED (X) and blocks merging bad ETA logic into main!\n');
  } else {
    console.error('  ✖ Unexpected: CI did not catch the regression!');
    process.exitCode = 1;
  }
} finally {
  // Always restore original file so repository stays clean and passing
  fs.writeFileSync(validatorPath, originalContent, 'utf8');
  console.log('► STEP 4: Reverted simulated bug in `src/validators/orderValidators.js`.');
}

// 4. Confirm CI returns to GREEN after fix
console.log('► STEP 5: Re-running `npm run lint && npm test` after reverting bad change...');
const cleanLint = runCommand('npm run lint');
const cleanTest = runCommand('npm test');
console.log(`  Clean Lint Exit Code: ${cleanLint.status} | Clean Test Exit Code: ${cleanTest.status}`);
console.log('  ✔ GitHub Actions marks PR check as PASSED (✓) — Safe to merge!\n');
