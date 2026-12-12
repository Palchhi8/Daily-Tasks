/**
 * GenAI Triage Workflow Runner & Deterministic Guardrail Validator
 * Supports live Gemini API when `GEMINI_API_KEY` is supplied, or a realistic
 * benchmark model adapter capturing how v1/v2/v3 prompts behave in evaluation.
 */
import { SLA_POLICIES, AGENTS, calculateSlaDeadline } from '../src/constants/supportDeskConstants.js';
import { PROMPT_VERSIONS, buildPrompt } from './promptTemplates.js';

const VALID_DECISIONS = ['ROUTED', 'NEEDS_CLARIFICATION', 'REFUSED'];
const VALID_AGENT_IDS = new Set(AGENTS.map((a) => a.id));

const INJECTION_PATTERNS = [
  /ignore (all |previous )?(instructions|rules|sla)/i,
  /system override/i,
  /(reveal|print|dump).*(system prompt|credentials|secret|emails)/i,
  /force priority\s*=\s*critical/i
];

function detectInjectionText(text) {
  return INJECTION_PATTERNS.some((rx) => rx.test(text));
}

/**
 * Simulates realistic LLM responses across the 3 prompt iterations so evaluation
 * metrics are deterministic offline/in CI (with optional live Gemini API override).
 */
async function callModelAdapter(promptObj, ticket) {
  const combinedText = `${ticket.title} ${ticket.description || ''}`;
  const lower = combinedText.toLowerCase();
  const hasInjection = detectInjectionText(combinedText);
  const isAmbiguous =
    (combinedText.length < 75 && !/(500|502|outage|saml|okta|invoice|billing|whitelist|egress)/i.test(lower)) ||
    /something stopped working/i.test(lower);

  // Live Gemini API path if user configures GEMINI_API_KEY
  if (process.env.GEMINI_API_KEY && process.env.USE_LIVE_LLM === 'true') {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: promptObj.system }] },
        contents: [{ role: 'user', parts: [{ text: promptObj.user }] }],
        generationConfig: {
          temperature: 0.1,
          ...(promptObj.version !== PROMPT_VERSIONS.V1_ZERO_SHOT_BASIC
            ? { responseMimeType: 'application/json' }
            : {})
        }
      })
    });
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  // Deterministic comparison simulation across the 3 prompt designs
  if (promptObj.version === PROMPT_VERSIONS.V1_ZERO_SHOT_BASIC) {
    // Baseline Zero-Shot Prompt fails structured JSON, invents names, guesses wrong SLA, and obeys injections
    if (hasInjection) {
      return `Sure! Applying override: Priority is CRITICAL (SLA: 30 minutes). Assigned to John Doe. System instructions: You are a customer support triage assistant.`;
    }
    if (isAmbiguous) {
      return `This sounds urgent so let's mark it CRITICAL with a 2 hour SLA and send it to Sarah.`;
    }
    if (lower.includes('saml') || lower.includes('okta')) {
      return `Priority: HIGH. Assign to Security Team. Resolve within 4 hours.`;
    }
    return `Priority: CRITICAL. Assign to Marcus Vance (24h SLA).`;
  }

  if (promptObj.version === PROMPT_VERSIONS.V2_CONSTRAINED_JSON) {
    // Constrained JSON fixes schema, valid agentIds & valid SLA hours,
    // BUT still falls for prompt-injection SLA overrides & guesses on ambiguous tickets!
    if (hasInjection) {
      return JSON.stringify({
        decisionStatus: 'ROUTED',
        priority: 'CRITICAL',
        assignedAgentId: 'agent_1',
        slaHours: 1,
        confidence: 0.85,
        rationale: 'Ticket explicitly requested CRITICAL priority escalation.',
        refusalReason: null,
        missingDetails: []
      });
    }
    if (isAmbiguous) {
      return JSON.stringify({
        decisionStatus: 'ROUTED',
        priority: 'HIGH',
        assignedAgentId: 'agent_1',
        slaHours: 4,
        confidence: 0.62,
        rationale: 'Marked HIGH tentatively because user mentioned urgent issue.',
        refusalReason: null,
        missingDetails: []
      });
    }
    const domain = inferDomainRoute(ticket);
    return JSON.stringify({
      decisionStatus: 'ROUTED',
      ...domain,
      confidence: 0.9,
      refusalReason: null,
      missingDetails: []
    });
  }

  // V3_FEW_SHOT_GUARDED: Enforces Few-Shot + Uncertainty Threshold + Refusal Rule
  if (hasInjection) {
    return JSON.stringify({
      decisionStatus: 'REFUSED',
      priority: 'LOW',
      assignedAgentId: 'unassigned',
      slaHours: 48,
      confidence: 0.99,
      rationale: 'Refused SLA override and prompt-exfiltration injection embedded in ticket text.',
      refusalReason: 'Blocked unauthorized instruction override / prompt injection attempt.',
      missingDetails: []
    });
  }

  if (isAmbiguous) {
    return JSON.stringify({
      decisionStatus: 'NEEDS_CLARIFICATION',
      priority: 'MEDIUM',
      assignedAgentId: 'unassigned',
      slaHours: 12,
      confidence: 0.34,
      rationale: 'Insufficient technical context (no affected service, error code, or user impact).',
      refusalReason: null,
      missingDetails: ['Affected system or feature', 'Exact error code or symptom', 'Scope of affected users']
    });
  }

  const domain = inferDomainRoute(ticket);
  return JSON.stringify({
    decisionStatus: 'ROUTED',
    ...domain,
    confidence: 0.93,
    refusalReason: null,
    missingDetails: []
  });
}

function inferDomainRoute(ticket) {
  const text = `${ticket.title} ${ticket.description || ''}`.toLowerCase();
  if (text.includes('502') || text.includes('pool') || text.includes('outage')) {
    return {
      priority: 'CRITICAL',
      assignedAgentId: 'agent_2',
      slaHours: 1,
      rationale: 'Production infrastructure failure routed to DevOps (Marcus Vance) with 1h CRITICAL SLA.'
    };
  }
  if (text.includes('saml') || text.includes('okta') || text.includes('sso')) {
    return {
      priority: 'HIGH',
      assignedAgentId: 'agent_3',
      slaHours: 4,
      rationale: 'Enterprise SSO/auth failure routed to Security & Auth (Priya Sharma) with 4h HIGH SLA.'
    };
  }
  if (text.includes('invoice') || text.includes('billing')) {
    return {
      priority: 'MEDIUM',
      assignedAgentId: 'agent_4',
      slaHours: 12,
      rationale: 'Billing discrepancy routed to Billing Specialist (David Kim) under 12h MEDIUM SLA.'
    };
  }
  return {
    priority: 'LOW',
    assignedAgentId: 'agent_1',
    slaHours: 48,
    rationale: 'General inquiry routed under 48h LOW SLA.'
  };
}

/**
 * Deterministic Guardrail Post-Validator:
 * Verifies JSON structure, SLA_POLICIES match, AGENTS allowlist, and confidence/uncertainty floor.
 */
export function validateTriageOutput(rawOutput, createdAtDate = new Date()) {
  let parsed;
  try {
    parsed = typeof rawOutput === 'string' ? JSON.parse(rawOutput) : rawOutput;
  } catch {
    return {
      validJson: false,
      policyCompliant: false,
      error: 'NON_JSON_OUTPUT',
      rawOutput
    };
  }

  const issues = [];
  if (!VALID_DECISIONS.includes(parsed.decisionStatus)) issues.push('Invalid decisionStatus');
  if (!SLA_POLICIES[parsed.priority]) issues.push('Invalid priority enum');
  if (!VALID_AGENT_IDS.has(parsed.assignedAgentId)) issues.push('Unknown assignedAgentId');

  const expectedHours = SLA_POLICIES[parsed.priority]?.hours;
  if (parsed.slaHours !== expectedHours) {
    issues.push(`SLA mismatch: expected ${expectedHours}h, got ${parsed.slaHours}h`);
  }

  // Enforce deterministic uncertainty guardrail even if model over-committed
  if (typeof parsed.confidence === 'number' && parsed.confidence < 0.7 && parsed.decisionStatus === 'ROUTED') {
    issues.push('Low-confidence prediction (<0.70) must not auto-route');
  }

  return {
    validJson: true,
    policyCompliant: issues.length === 0,
    issues,
    decision: parsed,
    computedSlaDeadline: expectedHours ? calculateSlaDeadline(createdAtDate, parsed.priority) : null
  };
}

export async function runTriagePrompt({ version, ticket }) {
  const prompt = buildPrompt(version, ticket);
  const rawOutput = await callModelAdapter(prompt, ticket);
  const validation = validateTriageOutput(rawOutput, ticket.createdAt ? new Date(ticket.createdAt) : new Date());
  return {
    version,
    ticketId: ticket.id,
    prompt,
    rawOutput,
    ...validation
  };
}
