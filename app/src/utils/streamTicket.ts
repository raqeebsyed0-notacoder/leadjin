/**
 * streamTicket.ts — client side of the L1.5 SSE stream ticket.
 *
 * EventSource cannot set Authorization headers, and the full session token
 * must never travel in a URL (access logs, history, referrers). Instead the
 * client mints a short-lived (120 s), single-purpose ticket via
 * POST /api/auth/stream-ticket with its session header, then opens
 * EventSource with ?ticket=… only. The server stores only the ticket hash.
 */
export async function mintStreamTicket(authToken: string): Promise<string | null> {
  try {
    const res = await fetch('/api/auth/stream-ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return typeof data?.ticket === 'string' && data.ticket ? data.ticket : null;
  } catch {
    return null;
  }
}
