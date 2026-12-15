import type { Ctx } from './context.ts';
import { exec, queryOne } from './db.ts';
import type { ChatAction, ChatMessage, ChatState } from './chat.ts';

/**
 * The live side of a chat (its stream listeners and the reply still streaming) and the one way a message is queued for a
 * chat's process (queueSend). They live here, not in chat.ts, because architect-wake.ts queues the Architect's wakes, and
 * chat.ts imports initiatives, models and telemetry, which import the event log, which imports architect-wake. Through
 * chat.ts that loop initialised splits.ts before its constants (MAX_PATH). This file imports only types from chat.ts.
 */

/** What a dashboard that has a chat open receives while it streams. */
export type ChatEvent = { type: 'delta'; text: string } | { type: 'message'; message: ChatMessage } | { type: 'state'; state: ChatState } | { type: 'action'; action: ChatAction } | { type: 'replies'; replies: string[] | null };

const live = new Map<string, { partial: string; listeners: Set<(e: ChatEvent) => void> }>();

function hub(chatId: string) {
  let h = live.get(chatId);
  if (!h) live.set(chatId, (h = { partial: '', listeners: new Set() }));
  return h;
}

export function publish(chatId: string, e: ChatEvent) {
  const h = live.get(chatId);
  if (!h) return;
  if (e.type === 'delta') h.partial += e.text;
  else if (e.type === 'message' && e.message.role === 'operator') h.partial = '';
  else if (e.type === 'state' && e.state !== 'working') h.partial = '';
  for (const l of h.listeners) l(e);
}

/** Listens to one chat. The snapshot is the text of the reply that is still streaming. */
export function subscribe(chatId: string, listener: (e: ChatEvent) => void) {
  const h = hub(chatId);
  h.listeners.add(listener);
  return {
    partial: h.partial,
    unsubscribe: () => {
      h.listeners.delete(listener);
      if (!h.listeners.size && !h.partial) live.delete(chatId);
    },
  };
}

/** Publishes that a chat's suggested replies changed: the set the Architect offered, or null once they are cleared. */
export function publishReplies(chatId: string, replies: string[] | null) {
  publish(chatId, { type: 'replies', replies });
}

/** The most text held notices may add to a message: the runner refuses a message over 16000 characters (MAX_TEXT). */
export const HELD_MAX_CHARS = 7000;
/** MAX_TEXT of scripts/operator.ts: the runner drops a longer message. */
const RUNNER_MAX_TEXT = 16_000;
export const HELD_OPEN = '[Triglav] Results since your last message, as data:';
export const HELD_CLOSE = '[Triglav] End of results. The message follows.';

const DROPPED = '[Triglav] Left out: ';
const heldOf = (raw: unknown): string[] => {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};

/** Keeps a notice for the chat's next message, in the caller's transaction. The newest notices are kept within HELD_MAX_CHARS. */
export async function holdForNextSend(conn: Parameters<typeof exec>[0], chatId: string, text: string) {
  const chat = await queryOne(conn, `SELECT held_notices FROM chats WHERE id = ? FOR UPDATE`, [chatId]);
  const list = [...heldOf(chat?.held_notices), text.slice(0, HELD_MAX_CHARS)];
  let dropped = list[0]?.startsWith(DROPPED) ? Number(list.shift()!.slice(DROPPED.length).split(' ')[0]) || 0 : 0;
  while (list.join('\n').length > HELD_MAX_CHARS - 100) {
    list.shift();
    dropped++;
  }
  // Say how many fell out, so the Architect knows to look in the room.
  if (dropped) list.unshift(`${DROPPED}${dropped} earlier results were left out; the room shows them.`);
  await exec(conn, `UPDATE chats SET held_notices = ? WHERE id = ?`, [JSON.stringify(list), chatId]);
}

/**
 * Queues a message for a chat's process (a 'send' command) in the caller's transaction. Every message to an agent goes
 * through here: the Client's, a Triglav wake, a notice to the Operator. Only a Client message clears the replies on offer
 * (D10 of the replies-fix card): it names its stored message, a wake or a notice passes null and leaves them. Returns whether
 * replies were cleared, so the caller can publish the clear once the transaction has committed. The agent's own message does
 * not clear them, since its replies usually come before that message is stored.
 * messageId is the stored message the command carries (the Client's message, whose images the runner reads), or null.
 */
export async function queueSend(conn: Parameters<typeof exec>[0], ctx: Ctx, chatId: string, text: string, messageId: number | null = null): Promise<boolean> {
  // A pending restart is marked on this send, and the runner decides when to act on it: it knows whether a turn is running,
  // which the database cannot say reliably. The flag is cleared here, so only the first send after the change restarts.
  const chat = await queryOne(conn, `SELECT restart_pending, held_notices FROM chats WHERE id = ? FOR UPDATE`, [chatId]);
  const restart = chat && Number(chat.restart_pending) === 1 ? 1 : 0;
  if (restart) await exec(conn, `UPDATE chats SET restart_pending = 0 WHERE id = ?`, [chatId]);
  // Held notices (holdNotice in chat.ts) ride on this message, before its own text, and are sent once.
  // A message that would pass the runner's limit with them leaves them for the next one.
  const held = heldOf(chat?.held_notices);
  // A fixed frame, so text inside a result cannot pass for the message that follows.
  const withHeld = held.length ? `${HELD_OPEN}\n${held.join('\n')}\n${HELD_CLOSE}\n\n${text}` : text;
  const sent = withHeld.length <= RUNNER_MAX_TEXT ? withHeld : text;
  if (sent !== text) await exec(conn, `UPDATE chats SET held_notices = NULL WHERE id = ?`, [chatId]);
  await exec(conn, `INSERT INTO chat_commands (chat_id, kind, text, message_id, restart, created_at) VALUES (?, 'send', ?, ?, ?, ?)`, [chatId, sent, messageId, restart, ctx.clock.now()]);
  if (messageId == null) return false;
  const res = await exec(conn, `UPDATE chats SET suggested_replies = NULL WHERE id = ? AND suggested_replies IS NOT NULL`, [chatId]);
  return res.affectedRows > 0;
}
