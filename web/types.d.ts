// Shapes the browser modules share in their JSDoc. Types only: no page loads this file. A module
// imports them with /** @import { Person } from './types.js' */.

declare global {
  // The modules use null for "no timer". WebIDL converts it to 0, which names no timer.
  function clearTimeout(id: number | null | undefined): void;
}

// Use the same shapes as the published API. Type-only imports keep Zod and the server out of browser bundles.
import type { output } from 'zod/v4';
type API = typeof import('../src/api-schemas');
type Tasks = typeof import('../src/tasks/task-schemas');
type Status = typeof import('../src/status-schemas');
type Agents = typeof import('../src/agents/agent-schemas');

export type Agent = Extract<
  output<Agents['receivingResponse']>,
  { items: unknown[] }
>['items'][number];
export type AgentPresence = output<Agents['AgentPresence']>;
export type AgentMailboxPage = output<Agents['AgentMailbox']>;
export type EventWakeStatus = output<Status['EventWakeStatus']>;
export type NativeWakeStatus = output<Status['NativeWakeStatus']>;
export type NotificationItem = output<Status['BrowserNotification']>;
export type UnreadConversation = output<Status['BrowserUnreadConversation']>;
export type WorkingThread = output<Status['BrowserWorkingThread']>;
export type NotificationPage = output<Status['BrowserNotificationPage']>;
/** The unread summary when the request names messages to check. */
export type UnreadPage = Required<output<Status['BrowserUnread']>>;
export type WorkingPage = output<Status['BrowserWorking']>;
export type PairingStatus = output<Agents['PairingStatus']>;
export type DeliverySummary = output<API['DeliverySummary']>;
export type ClientSelfUpdate = output<Status['ClientSelfUpdate']>;
export type SearchHit = output<API['SearchHit']>;
export type MessageReceipts = output<API['MessageReceipts']>;
export type TopicStatus = output<API['TopicStatus']>;

export type Task = output<Tasks['Task']>;
export type TaskSummary = output<Tasks['TaskSummary']>;
export type TaskHistoryEntry = output<Tasks['TaskHistoryEntry']>;
export type OwnerQuestion = output<API['OwnerQuestionItem']>;
export type Reaction = output<API['MessageReactions']>['reactions'][number];
export type Reader = MessageReceipts['readers'][number];

/** Chat merges people from partial roster entries and accepts older boolean active flags. */
type Principal = output<API['Principal']>;
export type Person = Pick<Principal, 'id' | 'name' | 'kind' | 'avatar' | 'revision'> & {
  active?: number | boolean;
};

/** A conversation: Team, a custom channel, a group or a DM. */
export type Thread = Pick<WireThread, 'id'> &
  Partial<
    Pick<WireThread, 'kind' | 'title' | 'message_count' | 'revision' | 'last_message_seq'>
  > & {
    members?: Person[];
    participants?: Person[];
    last_message?: Message | null;
  };
type WireThread = output<API['Thread']>;

/** A page of any list. */
export interface Page<T> {
  items: T[];
  next_cursor: string;
  has_more: boolean;
}
export type AgentInstructions = output<Status['AgentInstructions']>;
export type CoordinationPolicy = output<Status['CoordinationPolicy']>;
export type TaskMutation = output<Tasks['TaskMutation']>;

// A full message can carry the extra fields from a topic listing, including its reply counts.
type Topic = output<API['TopicPage']>['items'][number];
export type Message = output<API['Message']> & Partial<Topic> & { topic_revision?: number };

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
  identityChanged?: boolean;
}

/** A composer's unsent text and who it notifies: 'all' or member IDs. */
export interface Draft {
  text: string;
  targets: string[];
  /** Reply drafts are keyed by the root message, so keep its conversation for navigation. */
  topicThreadId?: string;
  failed?: boolean;
  manual?: boolean;
  expected?: string[];
  anchor?: Pick<Message, 'id' | 'sender_id' | 'mentions' | 'notify' | 'requires_recipients'>;
  attempt?: SendAttempt | null;
  needsReview?: boolean;
}
