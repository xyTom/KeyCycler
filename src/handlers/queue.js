import { EVENT_TYPE, STATUS } from "../constants.js";
import { splitBatches } from "../lib/batch.js";

export async function handleQueue(batch, env, _ctx) {
  const updates = [];
  const promote = env.KEY_DB.prepare(`UPDATE keys SET status=?, last_checked=?, last_error=NULL
    WHERE key_id=? AND status=? AND COALESCE(last_checked, 0) < ?`);
  const invalidate = env.KEY_DB.prepare(`UPDATE keys SET status=?, last_checked=?, last_error=?
    WHERE key_id=? AND status IN (?, ?) AND COALESCE(last_checked, 0) < ?`);
  for (const message of batch.messages) {
    const event = message.body;
    if (!event || !/^[0-9a-f]{64}$/.test(event.key_id) || !Number.isSafeInteger(event.observed_at) ||
        event.observed_at <= 0 || event.observed_at > Date.now()) continue;
    const { key_id: id, observed_at: at } = event;
    if (event.type === EVENT_TYPE.PROMOTE_ACTIVE) {
      updates.push(promote.bind(STATUS.ACTIVE, at, id, STATUS.UNKNOWN, at));
    } else if (event.type === EVENT_TYPE.MARK_INVALID && event.last_error === "invalid_api_key") {
      updates.push(invalidate.bind(STATUS.INVALID, at, event.last_error, id, STATUS.UNKNOWN, STATUS.ACTIVE, at));
    }
  }
  // Untimestamped pre-upgrade records cannot be ordered safely; they are
  // intentionally ignored. The migration notes explain how to drain first.
  for (const chunk of splitBatches(updates, 200)) await env.KEY_DB.batch(chunk);
}
