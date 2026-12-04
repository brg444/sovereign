import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { getConversationKey, encrypt, decrypt } from "nostr-tools/nip44";

import { HASHPRICE_POOL_TAG, POOL_TAG, POSITION_KIND, POSITION_TAG, RFQ_KIND } from "./constants.ts";
import { parsePosition, parseWire, type OptionPosition, type Wire } from "./messages.ts";
import {
  parseHashpriceAnnouncement,
  parsePoolAnnouncement,
  type HashpricePositionAnnouncement,
  type PoolAnnouncement,
} from "./pool.ts";

const ARKADE_RELAY = "wss://nostr.arkade.sh";

type Sealed = {
  id: string;
  pubkey: string;
  content: string;
  kind: number;
  tags: string[][];
  created_at: number;
  sig: string;
};

export function nostrPubkey(secretKey: Uint8Array): string {
  return getPublicKey(secretKey);
}

/** Quotes use nostr.arkade.sh. Any other relay in the list is ignored when it is present. */
export function quoteRelay(relays: readonly string[]): string {
  const arkade = relays.find((url) => url.replace(/\/$/, "") === ARKADE_RELAY);
  if (arkade) return ARKADE_RELAY;
  const first = relays.find((url) => url.startsWith("wss://"));
  if (!first) throw new Error("no relays");
  return first.replace(/\/$/, "");
}

export function seal(secretKey: Uint8Array, recipientPubkey: string, payload: Wire, now = Math.floor(Date.now() / 1000)): Sealed {
  const conversationKey = getConversationKey(secretKey, recipientPubkey);
  return finalizeEvent({
    kind: RFQ_KIND,
    created_at: now,
    tags: [["p", recipientPubkey]],
    content: encrypt(JSON.stringify(payload), conversationKey),
  }, secretKey);
}

export function openSealed(secretKey: Uint8Array, event: { pubkey: string; content: string }): Wire | null {
  try {
    const conversationKey = getConversationKey(secretKey, event.pubkey);
    const text = decrypt(event.content, conversationKey);
    return parseWire(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * Decrypt a sealed NIP-44 RFQ frame and preserve a valid-looking `rfq_id` when an
 * `rfq_request` fails strict schema validation so the desk can send an immediate refusal
 * instead of forcing the caller to wait for a timeout.
 */
export function inspectSealed(
  secretKey: Uint8Array,
  event: { pubkey: string; content: string },
): { ok: true; message: Wire } | { ok: false; invalidRfqId?: string } {
  try {
    const conversationKey = getConversationKey(secretKey, event.pubkey);
    const text = decrypt(event.content, conversationKey);
    const raw: unknown = JSON.parse(text);
    const message = parseWire(raw);
    if (message) return { ok: true, message };
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const rec = raw as { type?: unknown; rfq_id?: unknown };
      if (rec.type === "rfq_request" && typeof rec.rfq_id === "string" && /^[0-9a-zA-Z_-]{8,128}$/.test(rec.rfq_id)) {
        return { ok: false, invalidRfqId: rec.rfq_id };
      }
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export type Incoming = {
  from: string;
  message: Wire;
};

export type Transport = {
  publish(recipientPubkey: string, payload: Wire): Promise<void>;
  /** Public, stored record of a filled vault. A third party can read it. */
  publishPosition(position: OptionPosition): Promise<void>;
  /** Public, stored record of a deployed TokenizedPool. Settlers and clients discover it here. */
  publishPool(pool: PoolAnnouncement): Promise<void>;
  /** Public, stored record of a deployed BTC-denominated HashpricePosition. */
  publishHashpricePool(pool: HashpricePositionAnnouncement): Promise<void>;
  close(): void;
};

/** Signed NIP-78 event for a TokenizedPool benchmark series. */
export function poolEvent(secretKey: Uint8Array, pool: PoolAnnouncement, now = Math.floor(Date.now() / 1000)): Sealed {
  return finalizeEvent({
    kind: POSITION_KIND,
    created_at: now,
    tags: [["d", pool.pool_id], ["t", POOL_TAG]],
    content: JSON.stringify(pool),
  }, secretKey);
}

/** A verified public TokenizedPool announcement signed by the announcing desk. */
export function readPoolAnnouncement(event: Sealed): PoolAnnouncement | null {
  if (event.kind !== POSITION_KIND) return null;
  if (!event.tags.some((tag) => tag[0] === "t" && tag[1] === POOL_TAG)) return null;
  if (!event.tags.some((tag) => tag[0] === "d" && tag[1])) return null;
  try {
    if (!verifyEvent(event)) return null;
  } catch {
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(event.content);
  } catch {
    return null;
  }
  const pool = parsePoolAnnouncement(body);
  if (!pool) return null;
  if (pool.desk_pubkey !== event.pubkey) return null;
  const id = event.tags.find((tag) => tag[0] === "d")?.[1];
  if (id !== pool.pool_id) return null;
  return pool;
}

/** Signed NIP-78 event for a 4-leg BTC-denominated HashpricePosition series. */
export function hashpricePoolEvent(
  secretKey: Uint8Array,
  pool: HashpricePositionAnnouncement,
  now = Math.floor(Date.now() / 1000),
): Sealed {
  return finalizeEvent({
    kind: POSITION_KIND,
    created_at: now,
    tags: [["d", pool.pool_id], ["t", HASHPRICE_POOL_TAG]],
    content: JSON.stringify(pool),
  }, secretKey);
}

/** A verified public HashpricePosition announcement signed by the announcing desk. */
export function readHashpricePoolAnnouncement(event: Sealed): HashpricePositionAnnouncement | null {
  if (event.kind !== POSITION_KIND) return null;
  if (!event.tags.some((tag) => tag[0] === "t" && tag[1] === HASHPRICE_POOL_TAG)) return null;
  if (!event.tags.some((tag) => tag[0] === "d" && tag[1])) return null;
  try {
    if (!verifyEvent(event)) return null;
  } catch {
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(event.content);
  } catch {
    return null;
  }
  const pool = parseHashpriceAnnouncement(body);
  if (!pool) return null;
  if (pool.desk_pubkey !== event.pubkey) return null;
  const id = event.tags.find((tag) => tag[0] === "d")?.[1];
  if (id !== pool.pool_id) return null;
  return pool;
}

/** Signed NIP-78 event. `d` is the rfq id, so a later publish replaces this one. */
export function positionEvent(secretKey: Uint8Array, position: OptionPosition, now = Math.floor(Date.now() / 1000)): Sealed {
  return finalizeEvent({
    kind: POSITION_KIND,
    created_at: now,
    tags: [["d", position.rfq_id], ["t", POSITION_TAG]],
    content: JSON.stringify(position),
  }, secretKey);
}

/** A verified public vault. The signer is either party (holder or writer). Sealed RFQs do not pass. */
export function readPosition(event: Sealed): OptionPosition | null {
  if (event.kind !== POSITION_KIND) return null;
  if (!event.tags.some((tag) => tag[0] === "t" && tag[1] === POSITION_TAG)) return null;
  if (!event.tags.some((tag) => tag[0] === "d" && tag[1])) return null;
  try {
    if (!verifyEvent(event)) return null;
  } catch {
    return null;
  }
  let body: unknown;
  try {
    body = JSON.parse(event.content);
  } catch {
    return null;
  }
  const position = parsePosition(body);
  if (!position) return null;
  if (position.holder_pubkey !== event.pubkey && position.writer_pubkey !== event.pubkey) return null;
  const id = event.tags.find((tag) => tag[0] === "d")?.[1];
  if (id !== position.rfq_id) return null;
  return position;
}

function frameText(data: unknown): string | null {
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  return null;
}

function parseFrame(data: unknown): unknown[] | null {
  const text = frameText(data);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sendFrame(ws: WebSocket, frame: unknown) {
  if (ws.readyState !== WebSocket.OPEN) {
    throw new Error("nostr.arkade.sh is not connected");
  }
  ws.send(JSON.stringify(frame));
}

function connectSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const timer = setTimeout(() => {
      fail(new Error("nostr.arkade.sh did not connect"));
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    }, 8_000);
    ws.addEventListener("open", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => fail(new Error("nostr.arkade.sh did not connect")));
  });
}

function isEvent(value: unknown): value is Sealed {
  if (!value || typeof value !== "object") return false;
  const event = value as Sealed;
  return typeof event.id === "string" && typeof event.pubkey === "string" && typeof event.content === "string";
}

const MAX_SEEN_EVENTS = 10_000;

function subscribeRelay(
  url: string,
  subId: string,
  filter: Record<string, unknown>,
  onEvent: (event: Sealed) => void,
) {
  const seen = new Set<string>();
  let socket: WebSocket | undefined;
  let opening: Promise<WebSocket> | undefined;
  let stopped = false;

  const ensure = (): Promise<WebSocket> => {
    if (socket && socket.readyState === WebSocket.OPEN) return Promise.resolve(socket);
    if (opening) return opening;
    opening = connectSocket(url).then((ws) => {
      opening = undefined;
      if (stopped) {
        ws.close();
        throw new Error("nostr.arkade.sh is not connected");
      }
      socket = ws;
      ws.addEventListener("message", (ev) => {
        const frame = parseFrame(ev.data);
        if (!frame || frame[0] !== "EVENT" || !isEvent(frame[2]) || seen.has(frame[2].id)) return;
        if (seen.size >= MAX_SEEN_EVENTS) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
        seen.add(frame[2].id);
        onEvent(frame[2]);
      });
      ws.addEventListener("close", () => {
        if (socket === ws) socket = undefined;
        if (!stopped) {
          setTimeout(() => {
            if (!stopped && !socket && !opening) void ensure().catch(() => undefined);
          }, 2_000);
        }
      });
      sendFrame(ws, ["REQ", subId, filter]);
      return ws;
    }).catch((err) => {
      opening = undefined;
      if (!stopped) {
        setTimeout(() => {
          if (!stopped && !opening) void ensure().catch(() => undefined);
        }, 2_000);
      }
      throw err;
    });
    return opening;
  };

  void ensure().catch(() => undefined);

  return {
    send: async (event: Sealed) => sendFrame(await ensure(), ["EVENT", event]),
    close() {
      stopped = true;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        socket.close();
      }
      socket = undefined;
    },
  };
}

/**
 * One live subscription on nostr.arkade.sh. Sends only while that socket is open.
 */
export function connectTransport(opts: {
  relays: string[];
  secretKey: Uint8Array;
  onMessage: (incoming: Incoming) => void;
  onInvalid?: (info: { from: string; rfqId: string }) => void;
}): Transport {
  const pubkey = nostrPubkey(opts.secretKey);
  const sub = subscribeRelay(
    quoteRelay(opts.relays),
    "desk",
    { kinds: [RFQ_KIND], "#p": [pubkey] },
    (event) => {
      const opened = inspectSealed(opts.secretKey, event);
      if (opened.ok) opts.onMessage({ from: event.pubkey, message: opened.message });
      else if (opened.invalidRfqId && opts.onInvalid) opts.onInvalid({ from: event.pubkey, rfqId: opened.invalidRfqId });
    },
  );
  return {
    publish: (recipientPubkey, payload) => sub.send(seal(opts.secretKey, recipientPubkey, payload)),
    publishPosition: (position) => sub.send(positionEvent(opts.secretKey, position)),
    publishPool: (pool) => sub.send(poolEvent(opts.secretKey, pool)),
    publishHashpricePool: (pool) => sub.send(hashpricePoolEvent(opts.secretKey, pool)),
    close: () => sub.close(),
  };
}

/**
 * Open nostr.arkade.sh, subscribe, then publish. Kind 24859 is ephemeral, so the
 * subscription is up before the request is sent. A closed socket is not written to.
 */
export async function collectReplies(opts: {
  relays: string[];
  secretKey: Uint8Array;
  recipients: string[];
  payload: Wire;
  timeoutMs: number;
  /** Keep this reply in the result. */
  accept?: (incoming: Incoming) => boolean;
  /** Stop waiting early when this reply arrives. Defaults to any accepted reply. */
  done?: (incoming: Incoming) => boolean;
}): Promise<Incoming[]> {
  const url = quoteRelay(opts.relays);
  const ws = await connectSocket(url);
  const pubkey = nostrPubkey(opts.secretKey);
  const found: Incoming[] = [];
  const seen = new Set<string>();
  const subId = `q${Math.random().toString(16).slice(2)}`;
  let published = false;
  let rejection = "";

  const consider = (event: Sealed) => {
    if (seen.has(event.id)) return;
    seen.add(event.id);
    const message = openSealed(opts.secretKey, event);
    if (!message) return;
    const incoming = { from: event.pubkey, message };
    if (opts.accept && !opts.accept(incoming)) return;
    found.push(incoming);
  };

  const publish = () => {
    if (published) return;
    published = true;
    for (const recipient of opts.recipients) {
      sendFrame(ws, ["EVENT", seal(opts.secretKey, recipient, opts.payload)]);
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(early);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(() => {
        if (!published) finish(new Error("nostr.arkade.sh did not accept the request"));
        else finish();
      }, opts.timeoutMs);
      const early = setTimeout(() => {
        try {
          publish();
        } catch (err) {
          finish(err instanceof Error ? err : new Error("nostr.arkade.sh is not connected"));
        }
      }, 500);
      const take = (event: Sealed) => {
        const before = found.length;
        consider(event);
        if (found.length === before) return;
        const last = found[found.length - 1]!;
        if (!opts.done || opts.done(last)) finish();
      };
      ws.addEventListener("message", (ev) => {
        const frame = parseFrame(ev.data);
        if (!frame) return;
        if (frame[0] === "EVENT" && frame[1] === subId && isEvent(frame[2])) take(frame[2]);
        if (frame[0] === "EOSE" && frame[1] === subId) {
          clearTimeout(early);
          try {
            publish();
          } catch (err) {
            finish(err instanceof Error ? err : new Error("nostr.arkade.sh is not connected"));
          }
        }
        if (frame[0] === "OK" && frame[2] === false && found.length === 0) {
          rejection = String(frame[3] ?? "rejected");
          finish(new Error(rejection));
        }
      });
      ws.addEventListener("close", () => {
        if (!published) finish(new Error("nostr.arkade.sh closed"));
      });
      try {
        sendFrame(ws, ["REQ", subId, { kinds: [RFQ_KIND], "#p": [pubkey] }]);
      } catch (err) {
        finish(err instanceof Error ? err : new Error("nostr.arkade.sh is not connected"));
      }
    });
    if (found.length === 0 && rejection) throw new Error(rejection);
    return found;
  } finally {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  }
}

/**
 * Stored filled vaults on nostr.arkade.sh. The subscription replays what the
 * relay still has, then stays open for new ones.
 */
export function watchPositions(opts: {
  relays: string[];
  authors?: string[];
  onPosition: (position: OptionPosition, signerPubkey: string) => void;
}): { close(): void } {
  const filter: Record<string, unknown> = { kinds: [POSITION_KIND], "#t": [POSITION_TAG] };
  if (opts.authors?.length) filter.authors = opts.authors;
  const sub = subscribeRelay(
    quoteRelay(opts.relays),
    "positions",
    filter,
    (event) => {
      const position = readPosition(event);
      if (position) opts.onPosition(position, event.pubkey);
    },
  );
  return { close: () => sub.close() };
}

/**
 * Stored TokenizedPool announcements on nostr.arkade.sh. Replays active pools
 * and stays open for new ones.
 */
export function watchPools(opts: {
  relays: string[];
  onPool: (pool: PoolAnnouncement, signerPubkey: string) => void;
}): { close(): void } {
  const sub = subscribeRelay(
    quoteRelay(opts.relays),
    "pools",
    { kinds: [POSITION_KIND], "#t": [POOL_TAG] },
    (event) => {
      const pool = readPoolAnnouncement(event);
      if (pool) opts.onPool(pool, event.pubkey);
    },
  );
  return { close: () => sub.close() };
}

/**
 * Stored 4-leg HashpricePosition announcements on nostr.arkade.sh.
 */
export function watchHashpricePools(opts: {
  relays: string[];
  onPool: (pool: HashpricePositionAnnouncement, signerPubkey: string) => void;
}): { close(): void } {
  const sub = subscribeRelay(
    quoteRelay(opts.relays),
    "hashprice-pools",
    { kinds: [POSITION_KIND], "#t": [HASHPRICE_POOL_TAG] },
    (event) => {
      const pool = readHashpricePoolAnnouncement(event);
      if (pool) opts.onPool(pool, event.pubkey);
    },
  );
  return { close: () => sub.close() };
}
