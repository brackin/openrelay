// Only a complete browser unread summary can advance this lower bound.
// Keep one viewer per connection. Never remember uncommitted reads.
import { type Db, one, shape, text } from '../db';

type Range = { viewer: string; version: string; first: string };
const previous = new WeakMap<Db, Range>();

export function unreadRange(db: Db, viewer: string) {
  if (db.isTransaction) return;
  const state = one(
    db,
    shape({ version: text, latest: text }),
    `SELECT revision || '/' || data_version AS version,
      CAST(COALESCE((SELECT MAX(seq) FROM messages),0) AS TEXT) AS latest
    FROM unread_revision, pragma_data_version WHERE typeof(revision)='integer'`,
  );
  if (!state) {
    previous.delete(db);
    return;
  }
  const saved = previous.get(db);
  const first = saved?.viewer === viewer && saved.version === state.version ? saved.first : '0';
  return {
    first,
    latest: state.latest,
    remember(firstUnread: unknown) {
      // Keep the last message inclusive when there were no unread messages.
      const start = typeof firstUnread === 'number' ? String(firstUnread) : state.latest;
      previous.set(db, { viewer, version: state.version, first: start });
    },
  };
}
