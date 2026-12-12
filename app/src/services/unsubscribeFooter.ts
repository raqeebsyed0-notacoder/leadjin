/**
 * unsubscribeFooter.ts — builds the unsubscribe footer mailed with every campaign
 * email (L1.4b / D1, D2).
 *
 * Extracted from server.ts so the minted link can be tested without starting the
 * app. The token is bound to the recipient address: a link for one mailbox
 * cannot unsubscribe another, and no two mailboxes share a token.
 *
 * @module unsubscribeFooter
 */

import { unsubscribeUrl } from './tokenLinks.js';

/**
 * Wrap `body` with an unsubscribe footer pointing at `toEmail`.
 *
 * @param body    sanitized email body (tracking already injected by the caller)
 * @param toEmail recipient address the link must be bound to
 * @param appUrl  public app base URL; defaults to APP_URL / http://localhost:3000
 */
export function addUnsubscribeFooter(body: string, toEmail: string, appUrl?: string): string {
  const base = (appUrl || process.env.APP_URL || 'http://localhost:3000').replace(/\/+$/, '');
  // D1 fix: the token is a full MAC over this recipient's address, so every
  // recipient gets a distinct link and a link for one mailbox cannot unsubscribe
  // another. unsubscribeUrl() is the single builder (mint + encoding).
  const link = unsubscribeUrl(base, toEmail);

  const footer = `
    <div style="margin-top: 40px; padding-top: 20px; border-top: 1px solid #e5e7eb; font-size: 11px; color: #9ca3af;">
      <p>This email was sent via LEADJIN outreach platform.</p>
      <p><a href="${link}" style="color: #6b7280;">Unsubscribe</a> |
      <a href="${base}/privacy" style="color: #6b7280;">Privacy Policy</a></p>
    </div>
  `;

  // If body already has HTML structure, insert before closing body/html, otherwise wrap
  if (body.includes('</body>')) {
    return body.replace('</body>', `${footer}</body>`);
  } else if (body.includes('</html>')) {
    return body.replace('</html>', `${footer}</html>`);
  }
  return `<div>${body}${footer}</div>`;
}