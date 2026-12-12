/**
 * LeadJin Hunter Module — Strategic Entity Discovery
 *
 * Regional Intelligence extraction for Saudi Arabian B2B ecosystem.
 * Discovers executive decision-makers from LinkedIn strategic entities.
 *
 * Modes:
 *   - Stealth Mode: Puppeteer with session authentication for deep access
 *   - Recon Mode: Google dorking fallback for public profile reconnaissance
 *
 * Language: "Strategic Entities", "Regional Intelligence", "Decision Architect"
 */

import puppeteer from 'puppeteer';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ExecutiveProfile {
  name: string;
  title: string;
  linkedinUrl: string;
  email?: string;
  phone?: string;
  company?: string;
  location?: string;
  confidence: number;
  source: 'linkedin_stealth' | 'linkedin_dork' | 'public_recon';
  /**
   * How the email address was obtained.
   * 'pattern-guess' = inferred via first.last@domain — treat as untrusted until verified.
   * 'scraped'       = found on a real source page (future).
   * 'api'           = returned by a paid enrichment API (future).
   */
  emailSource?: 'pattern-guess' | 'scraped' | 'api';
  /**
   * Highest verification rung the email has passed.
   * 'unverified' = no checks done yet.
   * 'mx_ok'      = domain has MX records but mailbox not confirmed.
   * 'probable'   = SMTP RCPT returned 250 on a non-catch-all domain.
   * 'verified'   = cross-referenced on a real source page.
   */
  emailVerification?: 'unverified' | 'mx_ok' | 'probable' | 'verified';
}

export interface HuntResult {
  domain: string;
  companyName?: string;
  executives: ExecutiveProfile[];
  intelligenceGatheredAt: string;
  durationMs: number;
  method: 'stealth' | 'recon' | 'hybrid';
  strategicEntityCount: number;
}

export interface HuntOptions {
  domain: string;
  maxExecutives?: number;
  targetTitles?: string[];
}

// ---------------------------------------------------------------------------
// Regional Intelligence: Priority Titles for Saudi B2B
// ---------------------------------------------------------------------------

const STRATEGIC_TITLES_PRIORITY = [
  // C-Suite (Highest Priority)
  'CEO', 'Chief Executive Officer',
  'MD', 'Managing Director',
  'President',
  'Chairman', 'Chairperson',
  'Founder', 'Co-Founder',
  // Strategy & Growth
  'CCO', 'Chief Commercial Officer',
  'Chief Strategy Officer',
  'Chief Growth Officer',
  'Chief Business Development Officer',
  // Revenue & Marketing
  'CMO', 'Chief Marketing Officer',
  'Chief Revenue Officer',
  'VP Sales', 'Vice President Sales',
  'VP Business Development',
  'Head of Sales',
  'Sales Director',
  'Business Development Director',
  // Operations & Procurement
  'COO', 'Chief Operating Officer',
  'VP Operations',
  'Head of Procurement',
  'Procurement Director',
  'Chief Procurement Officer',
  // Technology & Digital
  'CTO', 'Chief Technology Officer',
  'Chief Digital Officer',
  'VP Engineering',
  'Head of IT',
  'IT Director',
  // Finance
  'CFO', 'Chief Financial Officer',
  'VP Finance',
  'Finance Director',
  // Regional Specific
  'Country Manager',
  'General Manager',
  'Regional Director',
  'KSA Manager',
  'Saudi Operations Lead',
];

// ---------------------------------------------------------------------------
// Retry Logic (from enrichmentEngine patterns)
// ---------------------------------------------------------------------------

async function withRetry<T>(
  fn: () => Promise<T>,
  options: { maxAttempts?: number; delayMs?: number; backoff?: number } = {}
): Promise<T> {
  const { maxAttempts = 3, delayMs = 1000, backoff = 2 } = options;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      const isLastAttempt = attempt === maxAttempts;
      console.warn(`[Hunter] Attempt ${attempt}/${maxAttempts} failed: ${error.message}${isLastAttempt ? ' (final)' : ''}`);
      
      if (!isLastAttempt) {
        const waitMs = delayMs * Math.pow(backoff, attempt - 1);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }

  throw lastError || new Error('All retry attempts exhausted');
}


// ---------------------------------------------------------------------------
// Recon Mode: Google Dorking for Public Profiles
// ---------------------------------------------------------------------------

async function extractExecutivesViaRecon(
  companyDomain: string,
  maxExecutives: number = 3
): Promise<ExecutiveProfile[]> {
  console.log(`[Hunter][Recon] Initiating public intelligence gathering for ${companyDomain}`);

  // Extract company name from domain
  const companyName = companyDomain
    .replace(/\.com\.sa$|\.com$|\.sa$/, '')
    .replace(/\./g, ' ')
    .replace(/-/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());

  // Google dork query
  const query = `site:linkedin.com/in "${companyName}" "Saudi Arabia" | "KSA"`;
  const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}`;

  console.log(`[Hunter][Recon] Query: ${query}`);

  const executives: ExecutiveProfile[] = await withRetry(async () => {
    const response = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
        'DNT': '1',
        'Connection': 'keep-alive',
      },
    });

    if (!response.ok) {
      throw new Error(`Google search failed: ${response.status}`);
    }

    const html = await response.text();
    const profiles: ExecutiveProfile[] = [];
    const seenUrls = new Set<string>();

    // Extract LinkedIn profile URLs from search results
    const linkedInUrlPattern = /https:\/\/sa\.linkedin\.com\/in\/[^"\s<>]+/g;
    const linkedInComPattern = /https:\/\/www\.linkedin\.com\/in\/[^"\s<>]+/g;
    
    // Use array matching instead of iterator
    const saMatches = html.match(linkedInUrlPattern) || [];
    const comMatches = html.match(linkedInComPattern) || [];
    const allMatches = [...saMatches, ...comMatches];

    for (const url of allMatches.slice(0, maxExecutives * 2)) {
      const cleanUrl = url.replace(/&.*$/, ''); // Clean up URL
      if (seenUrls.has(cleanUrl)) continue;
      seenUrls.add(cleanUrl);

      // Extract name from URL slug
      const slug = cleanUrl.split('/in/')[1]?.replace(/-/g, ' ') || '';
      const name = slug
        .split(' ')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ');

      profiles.push({
        name: name || 'Unknown',
        title: 'Executive (title extraction requires profile access)',
        linkedinUrl: cleanUrl,
        company: companyName,
        confidence: 60,
        source: 'linkedin_dork',
      });

      if (profiles.length >= maxExecutives) break;
    }

    return profiles;
  }, { maxAttempts: 3, delayMs: 1500 });

  console.log(`[Hunter][Recon] Discovered ${executives.length} potential strategic entities`);
  return executives;
}

// ---------------------------------------------------------------------------
// Email Pattern Inference
// ---------------------------------------------------------------------------

function inferEmail(name: string, domain: string): string | undefined {
  if (!name || !domain) return undefined;
  
  const parts = name.toLowerCase().split(' ').filter(p => p.length > 1);
  if (parts.length < 2) return undefined;

  const firstName = parts[0];
  const lastName = parts[parts.length - 1];

  // Common Saudi corporate patterns
  const patterns = [
    `${firstName}.${lastName}@${domain}`,
    `${firstName[0]}${lastName}@${domain}`,
    `${firstName}@${domain}`,
  ];

  return patterns[0]; // Default to first.last pattern
}

// ---------------------------------------------------------------------------
// Main Hunter Function
// ---------------------------------------------------------------------------

export async function huntExecutives(
  companyDomain: string,
  maxExecutives: number = 3
): Promise<HuntResult> {
  const startTime = Date.now();
  
  console.log(`[Hunter] Strategic entity hunt initiated for ${companyDomain}`);

  let executives: ExecutiveProfile[] = [];
  // Recon only: indexed public search. There is no session-cookie path.
  let method: 'recon' = 'recon';

  // Recon mode (primary and only)
  if (executives.length === 0) {
    try {
      const reconExecutives = await extractExecutivesViaRecon(companyDomain, maxExecutives);
      executives = reconExecutives;
    } catch (error: any) {
      console.warn(`[Hunter] Recon mode failed: ${error.message}`);
    }
  }

  // Enrich with inferred emails.
  // IMPORTANT: inferEmail() guesses the address via name-pattern — it is NOT verified.
  // Tag every guessed email with explicit provenance so downstream code can never
  // mistake it for a confirmed address.  A real, found/scraped email would carry
  // emailSource:'scraped' or 'api' and a higher confidence.
  const enrichedExecutives = executives.map(exec => {
    const guessedEmail = inferEmail(exec.name, companyDomain);
    if (guessedEmail) {
      return {
        ...exec,
        email: guessedEmail,
        emailSource: 'pattern-guess' as const,
        emailVerification: 'unverified' as const,
        // Cap confidence for any executive whose email is only a guess
        confidence: Math.min(exec.confidence, 40),
      };
    }
    // No email could be inferred — leave the exec as-is without email fields
    return exec;
  });

  const durationMs = Date.now() - startTime;
  const companyName = companyDomain.replace(/\.com\.sa$|\.com$/, '').replace(/\./g, ' ');

  const result: HuntResult = {
    domain: companyDomain,
    companyName: companyName.charAt(0).toUpperCase() + companyName.slice(1),
    executives: enrichedExecutives,
    intelligenceGatheredAt: new Date().toISOString(),
    durationMs,
    method,
    strategicEntityCount: enrichedExecutives.length,
  };

  console.log(`[Hunter] Hunt complete. Entities: ${result.strategicEntityCount}, Duration: ${durationMs}ms, Method: ${method}`);

  return result;
}

// ---------------------------------------------------------------------------
// Batch Hunt for Multiple Domains
// ---------------------------------------------------------------------------

export async function huntBatch(
  domains: string[],
  maxExecutivesPerDomain: number = 3,
  concurrency: number = 2
): Promise<HuntResult[]> {
  const results: HuntResult[] = [];
  
  console.log(`[Hunter] Batch hunt initiated for ${domains.length} strategic entities`);

  // Process with limited concurrency
  const queue = [...domains];
  const workers: Promise<void>[] = [];

  for (let i = 0; i < concurrency; i++) {
    workers.push(
      (async () => {
        while (queue.length > 0) {
          const domain = queue.shift();
          if (!domain) break;

          try {
            const result = await huntExecutives(domain, maxExecutivesPerDomain);
            results.push(result);
          } catch (error: any) {
            console.error(`[Hunter] Failed to hunt ${domain}: ${error.message}`);
            results.push({
              domain,
              executives: [],
              intelligenceGatheredAt: new Date().toISOString(),
              durationMs: 0,
              method: 'recon',
              strategicEntityCount: 0,
            });
          }
        }
      })()
    );
  }

  await Promise.all(workers);
  return results;
}

export default huntExecutives;
