/**
 * Module 1: The Employee's Brain (Autonomous Reasoning)
 * 
 * Jin's decision-making engine, powered by the caller's own model route.
 * Handles autonomous reasoning about leads, timing, and strategic decisions.
 */

import { getJinModel, resolveCallerProvider, type JinModelClient } from './userBrainClient.js';
// ---------------------------------------------------------------------------
// Prose hygiene (F-21..F-25): no raw model text, code fence or JSON document
// reaches a user. cleanModelText returns display-safe prose; cleanJsonResponse
// returns a parseable JSON document with chatter and fences removed.
// ---------------------------------------------------------------------------

function cleanModelText(text: string): string {
  let t = String(text ?? '').trim();
  t = t.replace(/```[a-zA-Z0-9_-]*\s*\n([\s\S]*?)```/g, (_all, inner: string) => {
    const body = inner.trim();
    return /^[[{]/.test(body) ? '' : body;
  });
  t = t.replace(/^\s*```[a-zA-Z0-9_-]*\s*$/gm, '');
  t = t.replace(/^(?:(?:sure|certainly|of course|here(?:'s| is)[^\n:]{0,40}:?|here you go)[,\s]*)+/i, '');
  const trimmed = t.trim();
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { JSON.parse(trimmed); return ''; } catch { /* not a JSON document */ }
  }
  // A short chatter prefix in front of a JSON blob is still not prose.
  const jsonStart = trimmed.search(/[[{]/);
  if (jsonStart > 0) {
    const prefix = trimmed.slice(0, jsonStart).trim();
    if (prefix.length <= 80 && !prefix.includes('\n')) {
      try { JSON.parse(cleanJsonResponse(trimmed)); return ''; } catch { /* prose with an inline brace */ }
    }
  }
  return t.trim();
}

function cleanTextFields<T>(value: T): T {
  if (typeof value === 'string') return cleanModelText(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => cleanTextFields(v)) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = cleanTextFields(v);
    return out as T;
  }
  return value;
}

function cleanJsonResponse(text: string): string {
  let t = String(text ?? '').trim();
  t = t.replace(/```[a-zA-Z0-9_-]*\s*\n/g, '').replace(/```\s*$/g, '');
  const start = t.search(/[[{]/);
  if (start > 0) t = t.slice(start);
  try { JSON.parse(t); return t; } catch { /* trim trailing chatter below */ }
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'));
  if (end >= 0 && end < t.length - 1) t = t.slice(0, end + 1);
  return t;
}



/**
 * Thrown when the model call fails or returns something unparseable.
 *
 * The insight routes must not answer from prose alone, so a model failure
 * never becomes a plausible-looking default decision. Callers map this to
 * HTTP 502 { error: 'model_unavailable' }.
 */
export class JinModelUnavailableError extends Error {
  readonly provider = resolveCallerProvider();
  constructor(detail: string) {
    super(detail);
    this.name = 'JinModelUnavailableError';
  }
}

export interface JinDecision {
  decision: 'proceed' | 'wait' | 'escalate' | 'decline';
  confidence: number;
  reasoning: string;
  recommendedAction: string;
  timing?: 'immediate' | 'today' | 'this_week' | 'next_week';
  priority: 'critical' | 'high' | 'medium' | 'low';
}

export interface LeadAnalysis {
  leadId: string;
  name: string;
  company: string;
  title: string;
  vision2030Score: number;
  intentSignals: string[];
  engagementHistory: Array<{
    type: 'email_open' | 'email_click' | 'reply' | 'meeting';
    date: string;
    details?: string;
  }>;
}

export interface OutreachContext {
  userCompany: string;
  userServices: string;
  targetIndustry: string;
  referenceProjects?: string[];
}

export class JinBrain {
  // Legacy apiKey argument is ignored as a credential: Jin runs only on the
  // caller's saved settings (userBrainClient ALS route), resolved per call so a
  // settings change or tenant switch can never reuse a stale/founder key.
  constructor(_legacyApiKey?: string) {}
  private get ai(): JinModelClient { return getJinModel(); }
  
  /**
   * Analyze a lead and decide: "Is this lead high-intent?"
   */
  async analyzeLeadIntent(lead: LeadAnalysis): Promise<JinDecision> {
    const prompt = `You are Jin, an AI Employee and Regional Intelligence Specialist for the Saudi Arabian market.

Analyze this potential stakeholder and determine if they represent a high-intent opportunity:

STAKEHOLDER PROFILE:
- Name: ${lead.name}
- Title: ${lead.title}
- Company: ${lead.company}
- Vision 2030 Alignment Score: ${lead.vision2030Score}/100

INTENT SIGNALS DETECTED:
${lead.intentSignals.map(s => `- ${s}`).join('\n') || '- No specific signals detected'}

ENGAGEMENT HISTORY:
${lead.engagementHistory.map(e => `- ${e.type} on ${e.date}${e.details ? `: ${e.details}` : ''}`).join('\n') || '- No prior engagement'}

Consider:
1. Does their role indicate budget authority?
2. Are there recent signals of active projects or needs?
3. How well do they align with Saudi Vision 2030 initiatives?
4. What's the engagement pattern suggesting?

Respond with JSON:
{
  "decision": "proceed|wait|escalate|decline",
  "confidence": 0-100,
  "reasoning": "Detailed strategic reasoning",
  "recommendedAction": "Specific next step",
  "timing": "immediate|today|this_week|next_week",
  "priority": "critical|high|medium|low"
}`;

    try {
      const response = await this.ai.models.generateContent({
        model: 'fast',
        contents: prompt,
        config: { responseMimeType: 'application/json' }
      });
      
      const text = response.text || '';
      const cleaned = cleanJsonResponse(text).trim();
      return cleanTextFields(JSON.parse(cleanJsonResponse(text)));
    } catch (error: any) {
      console.error('[JinBrain] Intent analysis failed:', error.message);
      throw new JinModelUnavailableError(error?.message || String(error));
    }
  }
  
  /**
   * Decide: "Should I contact them now or wait for a better signal?"
   */
  async determineOutreachTiming(
    lead: LeadAnalysis,
    context: OutreachContext
  ): Promise<JinDecision> {
    const prompt = `You are Jin, an AI Employee specializing in Saudi business relations.

Determine the optimal outreach timing for this stakeholder:

STAKEHOLDER:
- ${lead.name}, ${lead.title} at ${lead.company}
- Vision 2030 Score: ${lead.vision2030Score}/100

YOUR COMPANY:
- ${context.userCompany}
- Services: ${context.userServices}
- Target Industry: ${context.targetIndustry}

CONTEXT FACTORS:
${lead.engagementHistory.length > 0 
  ? `Recent engagement: ${lead.engagementHistory[lead.engagementHistory.length - 1].type} on ${lead.engagementHistory[lead.engagementHistory.length - 1].date}`
  : 'No prior engagement - cold outreach'}

SAUDI BUSINESS CONSIDERATIONS:
- Prayer times affect availability
- Ramadan requires adjusted communication
- Weekend is Friday-Saturday
- Cultural preference for relationship-building before business

Respond with JSON:
{
  "decision": "proceed|wait|escalate|decline",
  "confidence": 0-100,
  "reasoning": "Why this timing is optimal",
  "recommendedAction": "Specific outreach approach",
  "timing": "immediate|today|this_week|next_week",
  "priority": "critical|high|medium|low"
}`;

    try {
      const response = await this.ai.models.generateContent({
        model: 'fast',
        contents: prompt,
        config: { responseMimeType: 'application/json' }
      });
      
      const text = response.text || '';
      const cleaned = cleanJsonResponse(text).trim();
      return cleanTextFields(JSON.parse(cleanJsonResponse(text)));
    } catch (error: any) {
      console.error('[JinBrain] Timing analysis failed:', error.message);
      throw new JinModelUnavailableError(error?.message || String(error));
    }
  }
  
  /**
   * Analyze Vision 2030 alignment for a company or individual
   */
  async analyzeVision2030Alignment(entityName: string, industry: string): Promise<{
    score: number;
    programs: string[];
    reasoning: string;
    strategicValue: 'high' | 'medium' | 'low';
  }> {
    const prompt = `Analyze ${entityName}'s alignment with Saudi Vision 2030.

Industry: ${industry}

Consider:
1. Which Vision 2030 programs directly relate to this entity?
2. What is their contribution to economic diversification?
3. Are they involved in strategic sectors (tourism, tech, renewable energy, etc.)?
4. What's their potential impact on the Kingdom's goals?

Respond with JSON:
{
  "score": 0-100,
  "programs": ["Program 1", "Program 2"],
  "reasoning": "Detailed analysis of alignment",
  "strategicValue": "high|medium|low"
}`;

    try {
      const response = await this.ai.models.generateContent({
        model: 'fast',
        contents: prompt,
        config: { 
          tools: [{ googleSearch: {} }],
          responseMimeType: 'application/json' 
        }
      });
      
      const text = response.text || '';
      const cleaned = cleanJsonResponse(text).trim();
      return cleanTextFields(JSON.parse(cleanJsonResponse(text)));
    } catch (error: any) {
      console.error('[JinBrain] Vision 2030 analysis failed:', error.message);
      throw new JinModelUnavailableError(error?.message || String(error));
    }
  }
  
  /**
   * Categorize email reply based on strategic intent
   */
  async categorizeReply(emailContent: string, subject: string): Promise<{
    category: 'strategic_interest' | 'request_info' | 'referral' | 'decline' | 'unsubscribe' | 'out_of_office' | 'unknown';
    sentiment: 'positive' | 'neutral' | 'negative';
    actionRequired: 'immediate_followup' | 'schedule_meeting' | 'send_info' | 'nurture' | 'archive';
    priority: number; // 1-10
    summary: string;
  }> {
    const prompt = `You are Jin, analyzing an email response for strategic intent.

EMAIL SUBJECT: ${subject}
EMAIL CONTENT:
${emailContent}

Categorize this response considering Saudi business culture:
- Direct "no" is rare; indirect language often indicates declining interest
- Requests for more information indicate genuine interest
- Referrals to colleagues are positive signals
- Out-of-office responses should note return dates

Respond with JSON:
{
  "category": "strategic_interest|request_info|referral|decline|unsubscribe|out_of_office|unknown",
  "sentiment": "positive|neutral|negative",
  "actionRequired": "immediate_followup|schedule_meeting|send_info|nurture|archive",
  "priority": 1-10,
  "summary": "Brief summary of the response and recommended action"
}`;

    try {
      const response = await this.ai.models.generateContent({
        model: 'fast',
        contents: prompt,
        config: { responseMimeType: 'application/json' }
      });
      
      const text = response.text || '';
      const cleaned = cleanJsonResponse(text).trim();
      return cleanTextFields(JSON.parse(cleanJsonResponse(text)));
    } catch (error: any) {
      console.error('[JinBrain] Reply categorization failed:', error.message);
      return {
        category: 'unknown',
        sentiment: 'neutral',
        actionRequired: 'nurture',
        priority: 5,
        summary: 'Unable to categorize - manual review needed'
      };
    }
  }
  
  /**
   * Generate Jin's work log entry for a completed action
   */
  async generateWorkLogEntry(
    action: string,
    entity: string,
    outcome: string
  ): Promise<string> {
    const prompt = `You are Jin, an AI Employee. Generate a professional work log entry.

Action: ${action}
Entity: ${entity}
Outcome: ${outcome}

Write a concise, professional log entry (1-2 sentences) from Jin's perspective:
- Use first person ("I analyzed...", "I verified...")
- Be specific about what was accomplished
- Maintain professional tone appropriate for a Saudi business context
- Include relevant metrics when applicable

Example: "I completed the deep-dive analysis of Saudi Aramco's digital transformation unit and identified 3 key stakeholders with verified contact credentials."

Log entry:`;

    try {
      const response = await this.ai.models.generateContent({
        model: 'fast',
        contents: prompt
      });
      
      return cleanModelText(response.text || 'Task completed.');
    } catch (error: any) {
      return `Completed ${action} for ${entity}: ${outcome}`;
    }
  }
}
