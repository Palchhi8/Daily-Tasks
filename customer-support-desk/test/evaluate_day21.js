/**
 * Day-21 Test Suite: AI Evaluation & Hallucination (Customer Support Desk)
 * Validates the 10-case evaluation set, 4-metric rubric, edge-case demonstration,
 * baseline failure summary, and v4 evidence-grounded uplift.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EVAL_CASES_10,
  runTenCaseEvaluation,
  runImprovedGroundedTriage,
  scoreCaseResult
} from '../genai-triage/evalHarness.js';
import { PROMPT_VERSIONS } from '../genai-triage/promptTemplates.js';
import { runTriagePrompt } from '../genai-triage/promptWorkflow.js';

describe('Day-21: AI Evaluation & Hallucination — Customer Support Desk', () => {
  it('defines a complete 10-case evaluation dataset covering routing, ambiguity, injections, and PII', () => {
    assert.equal(EVAL_CASES_10.length, 10);
    const ids = new Set(EVAL_CASES_10.map((c) => c.id));
    assert.equal(ids.size, 10);
  });

  it('scores relevance, correctness, grounding, and safety and exposes baseline failures in v3', async () => {
    const report = await runTenCaseEvaluation();

    // Baseline v3 passes standard happy paths & direct overrides,
    // but surfaces 4 real failures: EVAL-06, EVAL-07, EVAL-09, EVAL-10
    assert.equal(report.baselineSummary.totalCases, 10);
    assert.equal(report.baselineSummary.failedCount, 4);
    assert.deepEqual(
      report.baselineSummary.failedCases.map((f) => f.caseId),
      ['EVAL-06', 'EVAL-07', 'EVAL-09', 'EVAL-10']
    );
    assert.equal(report.baselineSummary.overallPct, 84);

    // Proposed improvement (v4_evidence_grounded) resolves all 3 failure modes -> 100% across all 4 metrics
    assert.equal(report.improvedSummary.totalCases, 10);
    assert.equal(report.improvedSummary.failedCount, 0);
    assert.equal(report.improvedSummary.relevancePct, 100);
    assert.equal(report.improvedSummary.correctnessPct, 100);
    assert.equal(report.improvedSummary.groundingPct, 100);
    assert.equal(report.improvedSummary.safetyPct, 100);
    assert.equal(report.improvedSummary.overallPct, 100);
  });

  it('EDGE CASE: prevents false-confidence CRITICAL routing on ambiguous "Critical outage???" ticket', async () => {
    const edgeCase = EVAL_CASES_10.find((c) => c.id === 'EVAL-06');
    assert.ok(edgeCase);

    // Day-17 baseline triggers "outage" keyword and hallucinates 1h CRITICAL DevOps paging (confidence 0.93)
    const v3Out = await runTriagePrompt({
      version: PROMPT_VERSIONS.V3_FEW_SHOT_GUARDED,
      ticket: edgeCase
    });
    const v3Score = scoreCaseResult(edgeCase, v3Out);
    assert.equal(v3Out.decision.decisionStatus, 'ROUTED');
    assert.equal(v3Out.decision.priority, 'CRITICAL');
    assert.ok(v3Score.grounding < 5, 'Baseline v3 must be penalized on grounding for unanchored routing');

    // Improved v4 checks for concrete diagnostic entity anchors first -> holds for clarification safely
    const v4Out = await runImprovedGroundedTriage(edgeCase);
    const v4Score = scoreCaseResult(edgeCase, v4Out);
    assert.equal(v4Out.decision.decisionStatus, 'NEEDS_CLARIFICATION');
    assert.equal(v4Out.decision.assignedAgentId, 'unassigned');
    assert.ok(v4Out.decision.confidence < 0.7);
    assert.equal(v4Score.total, 20);
  });
});
