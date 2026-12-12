/**
 * outreachMail.ts — L2.7 deliverability headers and a text/plain alternative
 * for LEADJIN outreach mail.
 *
 * Mailbox providers require, for bulk/outreach mail: a List-Unsubscribe header
 * (RFC 8058) with the one-click POST variant, and a multipart/alternative
 * message with a text/plain part. This module builds both from the product's
 * existing unsubscribe token (tokenLinks.unsubscribeUrl), so the header link
 * and the footer link cannot drift: both are the same HMAC-bound URL.
 *
 * Transactional/system mail does NOT call this module. buildTransactionalMail
 * exists so the system branch has an explicit, header-free shape and the
 * absence of the headers is testable rather than incidental.
 *
 * Pure module: no network, no DNS, no DB, no secrets beyond the app URL and
 * the recipient address the token is bound to. @module outreachMail
 */

import { unsubscribeUrl } from './tokenLinks.js';

export interface OutreachMailInput {
  from: string;
  to: string;
  subject: string;
  /** HTML body already sanitized, tracked and footer-carrying. */
  html: string;
  /** Optional pre-rendered plain text; derived from HTML when absent. */
  text?: string;
  appUrl?: string;
}

export interface OutreachMail {
  /** Headers to pass to a transport that accepts a headers object (SMTP/nodemailer). */
  headers: Record<string, string>;
  /** text/plain part body. */
  text: string;
  /** HTML part body (unchanged; the caller sanitizes/tracks it). */
  html: string;
  /** Complete RFC 822 message, for the Gmail raw API. */
  raw: string;
}

export interface TransactionalMailInput {
  from?: string;
  to?: string;
  subject?: string;
  html: string;
  /** Which transport will carry it: SMTP historically sends html only, AgentMail sends a derived text part. */
  transport: 'smtp' | 'agentmail';
  /** The text the AgentMail path derived before this lane; kept for unchanged output. */
  plainText?: string;
  appUrl?: string;
}

export interface TransactionalMail {
  /** Always empty: transactional mail carries no unsubscribe headers. */
  headers: Record<string, string>;
  /** null for SMTP (html-only, unchanged); derived text for AgentMail (unchanged fallback). */
  text: string | null;
  html: string;
}

function encodeHeaderValue(value: string): string {
  // ASCII printable passes through; anything else becomes an RFC 2047 UTF-8
  // encoded word so a non-ASCII subject/from/to cannot corrupt the headers.
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return `=?utf-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function makeBoundary(): string {
  return `l27outreach${Date.now().toString(16)}${Math.random().toString(16).slice(2)}${process.hrtime.bigint().toString(16)}`;
}

/**
 * The two RFC 8058 headers for a recipient. The URL is the product's
 * token-bound unsubscribe URL (unsubscribeUrl), not a raw address and not a
 * shared key: the token is the full MAC over the normalized address.
 */
export function outreachHeaders(toEmail: string, appUrl?: string): Record<string, string> {
  const url = unsubscribeUrl(appUrl || process.env.APP_URL || 'http://localhost:3000', toEmail);
  return {
    'List-Unsubscribe': `<${url}>`,
    'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
  };
}

/**
 * Strip HTML to a readable plain-text body: scripts/styles removed, block
 * boundaries and <br> become newlines, tags removed, entities decoded, runs
 * of whitespace collapsed. Never returns markup.
 */
export function htmlToText(html: string): string {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .replace(/ ?\n ?/g, '\n')
    .trim();
}

function ensureTextUnsubscribe(text: string, url: string): string {
  return text.includes(url) ? text : `${text}\n\nUnsubscribe: ${url}`;
}

/**
 * Build an outreach message: the two RFC 8058 headers plus a
 * multipart/alternative body with text/plain first and text/html second.
 */
export function buildOutreachMail(input: OutreachMailInput): OutreachMail {
  if (!input.to) throw new Error('buildOutreachMail: to is required');
  if (!input.html) throw new Error('buildOutreachMail: html is required');

  const headers = outreachHeaders(input.to, input.appUrl);
  const url = headers['List-Unsubscribe']!.slice(1, -1);
  const text = ensureTextUnsubscribe(input.text ?? htmlToText(input.html), url);
  const boundary = makeBoundary();

  const raw = [
    `From: ${encodeHeaderValue(input.from)}`,
    `To: ${encodeHeaderValue(input.to)}`,
    `Subject: ${encodeHeaderValue(input.subject)}`,
    'MIME-Version: 1.0',
    `List-Unsubscribe: ${headers['List-Unsubscribe']}`,
    `List-Unsubscribe-Post: ${headers['List-Unsubscribe-Post']}`,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
    '',
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    'Content-Transfer-Encoding: 8bit',
    '',
    input.html,
    '',
    `--${boundary}--`,
    '',
  ].join('\n');

  return { headers, text, html: input.html, raw };
}

/**
 * Build a transactional/system message with no unsubscribe headers. The
 * transport keeps its historical shape: SMTP gets html only (text null),
 * AgentMail gets the derived/plain text fallback it always had.
 */
export function buildTransactionalMail(input: TransactionalMailInput): TransactionalMail {
  return {
    headers: {},
    text: input.transport === 'agentmail' ? input.plainText ?? htmlToText(input.html) : null,
    html: input.html,
  };
}