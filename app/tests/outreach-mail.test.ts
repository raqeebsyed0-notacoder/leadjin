import { describe, expect, it } from 'vitest';
import {
  buildOutreachMail,
  buildTransactionalMail,
  htmlToText,
} from '../src/services/outreachMail.js';
import { verifyUnsubscribeToken } from '../src/services/tokenLinks.js';

const APP_URL = 'https://app.leadjin.test';
const TO = 'prospect@example.test';
const SUBJECT = 'Partnership opportunity';
const HTML_BODY = [
  '<div dir="rtl" lang="ar"><h1>تعريف</h1><p>Hello &amp; welcome</p></div>',
  '<div class="lj-footer"><a href="https://app.leadjin.test/unsubscribe?email=prospect%40example.test&token=00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff">Unsubscribe</a></div>',
].join('');

interface RawPart {
  headers: Record<string, string>;
  content: string;
}

interface RawMessage {
  headers: Record<string, string>;
  parts: RawPart[];
}

function parseRaw(raw: string): RawMessage {
  const separator = raw.indexOf('\n\n');
  expect(separator, 'raw message must have a header/body separator').toBeGreaterThan(-1);
  const headerBlock = raw.slice(0, separator);
  const body = raw.slice(separator + 2);
  const headers: Record<string, string> = {};
  for (const line of headerBlock.split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }

  const parts: RawPart[] = [];
  const boundary = /boundary="?([^";]+)"?/.exec(headers['content-type'] ?? '')?.[1];
  if (boundary) {
    for (const segment of body.split(`--${boundary}`)) {
      const trimmed = segment.replace(/^\n+/, '').replace(/\n+$/, '');
      if (!trimmed || trimmed.startsWith('--')) continue;
      const partSeparator = trimmed.indexOf('\n\n');
      if (partSeparator === -1) continue;
      const partHead = trimmed.slice(0, partSeparator);
      const content = trimmed.slice(partSeparator + 2);
      const partHeaders: Record<string, string> = {};
      for (const line of partHead.split('\n')) {
        const idx = line.indexOf(':');
        if (idx > 0) partHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      parts.push({ headers: partHeaders, content });
    }
  }
  return { headers, parts };
}

function partByContentType(msg: RawMessage, contentType: string): RawPart {
  const part = msg.parts.find((p) => (p.headers['content-type'] ?? '').toLowerCase().startsWith(contentType));
  expect(part, `message must carry a ${contentType} part`).toBeDefined();
  return part as RawPart;
}

describe('L2.7 outreach mail headers and text part', () => {
  it('(a) carries List-Unsubscribe and List-Unsubscribe-Post with a token link', () => {
    const mail = buildOutreachMail({
      from: '"LEADJIN" <outreach@leadjin.ai>',
      to: TO,
      subject: SUBJECT,
      html: HTML_BODY,
      appUrl: APP_URL,
    });

    const listUnsubscribe = mail.headers['List-Unsubscribe'];
    expect(listUnsubscribe, 'List-Unsubscribe header must be present').toBeDefined();
    expect(listUnsubscribe.startsWith('<'), 'RFC 8058 wraps the URL in angle brackets').toBe(true);

    const url = new URL(listUnsubscribe.slice(1, -1));
    expect(url.origin).toBe('https://app.leadjin.test');
    expect(url.pathname).toBe('/unsubscribe');
    const address = decodeURIComponent(url.searchParams.get('email') ?? '');
    const token = url.searchParams.get('token') ?? '';
    expect(address).toBe(TO);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyUnsubscribeToken(address, token), 'the header link must be a valid token for the recipient').toBe(true);
    // The token is bound to this address: the same token must not unsubscribe another.
    expect(verifyUnsubscribeToken('other@example.test', token)).toBe(false);

    expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    expect(mail.headers['List-Unsubscribe-Post']).toMatch(/^List-Unsubscribe=One-Click$/);
  });

  it('(a) carries a text/plain alternative alongside the HTML part', () => {
    const mail = buildOutreachMail({
      from: '"LEADJIN" <outreach@leadjin.ai>',
      to: TO,
      subject: SUBJECT,
      html: HTML_BODY,
      appUrl: APP_URL,
    });

    const msg = parseRaw(mail.raw);
    expect(msg.headers['content-type'].toLowerCase()).toContain('multipart/alternative');

    const plain = partByContentType(msg, 'text/plain');
    expect(plain.headers['content-type']).toContain('text/plain');
    expect(plain.content).toContain('Hello & welcome');
    expect(plain.content).toContain('Unsubscribe: https://app.leadjin.test/unsubscribe?');
    expect(plain.content).toContain('token=');

    const html = partByContentType(msg, 'text/html');
    expect(html.headers['content-type']).toContain('text/html');
    expect(html.content).toContain('Unsubscribe');
    expect(html.content).toContain('<div');
  });

  it('(e) transactional/system mail carries no unsubscribe headers and no outreach text part', () => {
    const html = '<h1>Password reset</h1><p>Use the link below.</p>';

    const smtp = buildTransactionalMail({ html, transport: 'smtp' });
    expect(Object.keys(smtp.headers)).toEqual([]);
    expect(smtp.headers['List-Unsubscribe']).toBeUndefined();
    expect(smtp.headers['List-Unsubscribe-Post']).toBeUndefined();
    // SMTP system mail keeps its historical html-only shape: no text part added.
    expect(smtp.text).toBeNull();
    expect(smtp.html).toBe(html);

    const agentmail = buildTransactionalMail({ html, transport: 'agentmail' });
    expect(Object.keys(agentmail.headers)).toEqual([]);
    expect(agentmail.headers['List-Unsubscribe']).toBeUndefined();
    // AgentMail system mail keeps its historical derived-text fallback, but
    // never the unsubscribe headers.
    expect(agentmail.text).toBe(htmlToText(html));
    expect(agentmail.text).not.toContain('<');
    expect(agentmail.html).toBe(html);
  });

  it('htmlToText strips markup, scripts and decodes entities', () => {
    const text = htmlToText(
      '<p>Hello &amp; welcome</p><script>alert(1)</script><style>x{}</style><br>Second',
    );
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('x{}');
    expect(text).toContain('Hello & welcome');
    expect(text).toContain('Second');
  });
});