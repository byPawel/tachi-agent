// src/gateway/ticket.ts
//
// Stream tickets: EventSource cannot set an Authorization header, so a browser has to
// put its credential in the URL, where it reaches proxy logs and history. A ticket is
// what goes there instead of the bearer: it opens one run's event stream, for about a
// minute, and nothing else.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const STREAM_TICKET_TTL_MS = 60_000;

export interface StreamTicket {
  ticket: string;
  /** Epoch ms after which the ticket no longer opens a stream. */
  expiresAt: number;
}

/**
 * Stateless signer: a ticket is `<expiresAt>.<HMAC(tenant, run, expiresAt)>`. The key is
 * random per instance and never leaves it, so a restart voids every ticket (the
 * in-memory runs they point at are gone by then too).
 */
export class StreamTickets {
  private readonly key = randomBytes(32);

  constructor(private readonly now: () => number = Date.now) {}

  issue(tenant: string, runId: string): StreamTicket {
    const expiresAt = this.now() + STREAM_TICKET_TTL_MS;
    return { ticket: `${expiresAt}.${this.sign(tenant, runId, expiresAt).toString("base64url")}`, expiresAt };
  }

  verify(ticket: string, tenant: string, runId: string): boolean {
    const m = /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(ticket);
    if (!m) return false;
    const expiresAt = Number(m[1]);
    const given = Buffer.from(m[2], "base64url");
    const expected = this.sign(tenant, runId, expiresAt);
    return given.length === expected.length && timingSafeEqual(given, expected) && this.now() < expiresAt;
  }

  private sign(tenant: string, runId: string, expiresAt: number): Buffer {
    return createHmac("sha256", this.key).update(JSON.stringify([tenant, runId, expiresAt])).digest();
  }
}
