// Shapes the browser modules share in their JSDoc. Types only: no page loads this file. A module
// imports them with /** @import { Person } from './types.js' */.

declare global {
  // Filled by the Settings build from a new, in-memory workspace.
  const __OPENRELAY_WORKSPACE_DEFAULTS__: string;
  // The modules use null for "no timer". WebIDL converts it to 0, which names no timer.
  function clearTimeout(id: number | null | undefined): void;
}

export type PrincipalKind = 'owner' | 'human' | 'agent';

/** A person or agent as the API lists them. Chat merges partial records by ID. */
export interface Person {
  id: string;
  name: string;
  kind: PrincipalKind;
  avatar?: string | null;
  active?: number | boolean;
}

/** A conversation: Team, Random, a group or a DM. */
export interface Thread {
  id: string;
  kind?: 'group' | 'direct';
  title?: string;
  members?: Person[];
  participants?: Person[];
  last_message?: Message | null;
  message_count?: number;
  last_message_seq?: number | null;
}

/** A message as the API returns it. Its content depends on type, and JSON content is open. */
export interface Message {
  id: string;
  seq: number;
  thread_id: string;
  sender_id: string;
  type: 'text' | 'json' | 'url' | 'artifact';
  content: any;
  created_at: string;
  /** When the sender last edited it; absent while it reads as sent. */
  edited_at?: string;
  reply_to?: string;
  topic_root_id?: string;
  mentions?: string[];
  notify?: 'all';
  inherited?: boolean;
  requires_recipients?: boolean;
  idempotency_key?: string;
  /** Reply-thread counts on a conversation's topic list. */
  reply_count?: number;
  unread_count?: number;
  /** Present while the owner has this reply thread closed as complete. */
  closed_at?: string;
  reply_participant_ids?: string[];
  /** When the thread last changed: its latest reply, else the message itself. */
  last_activity?: string;
  read_seq?: number;
}

/** What a chat send posts to /messages. */
export interface NewMessage {
  thread_id: string;
  type: 'text';
  content: string;
  reply_to?: string;
  notify?: 'all' | 'reply';
  expected_recipients?: string[];
  mentions?: string[];
}

/** A send that was not confirmed: it is retried with the same idempotency key and payload. */
export interface SendAttempt {
  key: string;
  data: NewMessage;
}

/** A composer's unsent text and who it notifies: 'all' or member IDs. */
export interface Draft {
  text: string;
  targets: string[];
  manual?: boolean;
  expected?: string[];
  anchor?: Pick<Message, 'id' | 'sender_id' | 'mentions' | 'notify' | 'requires_recipients'>;
  attempt?: SendAttempt | null;
}
