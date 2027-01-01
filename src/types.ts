// Shared TypeScript types: Env bindings, Principal, Message, Page and new messages.
import type { NativeWakeService } from './delivery/native-wake';
import type { McpEventsService } from './mcp/mcp-events';
import type { z } from 'zod/v4';
import {
  Message as MessageSchema,
  principalKind as principalKinds,
  type threadKind,
} from './api-schemas';
import { literal, maybe, num, optional, shape, text, type Db, type Decoded } from './db';
// The request context server/app.mjs passes: background work it drains before closing storage.
export interface RequestContext {
  waitUntil(promise: Promise<unknown>): void;
}
export interface Env {
  onMessageRead?: () => void;
  DB: Db;
  ASSETS: { fetch(request: Request): Promise<Response> };
  SETUP_SECRET: string;
  RELEASE_REVISION?: string;
  NATIVE_WAKE?: NativeWakeService;
  MCP_EVENTS?: McpEventsService;
  BROWSER_EVENTS?: {
    connect(principal: string, token: string, authorize: () => boolean): Promise<Response>;
  };
  RECEIVER_WAIT?: {
    wait(
      principalId: string,
      signal: AbortSignal,
      timeoutMs: number,
    ): Promise<'work' | 'timeout' | 'closed' | 'busy'>;
    notify(principalId: string): void;
  };
  AGENT_EVENTS?: {
    connect(principal: string, token: string, authorize: () => boolean): Promise<Response>;
    notify(recipients: string[]): void;
    connectionCount?(principal: string): number;
  };
}
export const principalKind = literal(...principalKinds.options);
export const isPrincipal = shape({
  id: text,
  name: text,
  kind: principalKind,
  description: text,
  avatar: maybe(text),
  revision: optional(num),
  active: num,
  archived_at: optional(maybe(text)),
  created_at: text,
});
/** A principals row; every kind has the same columns. */
export type Principal = Decoded<typeof isPrincipal>;
export const messageType = literal(...MessageSchema.shape.type.options);
/** What a sender supplies; each message type has its own content. */
export type MessageBody =
  | { type: 'text'; content: string }
  | { type: 'url'; content: string }
  | { type: 'json'; content: unknown }
  | { type: 'artifact'; content: { url: string } & Record<string, unknown> };
export interface Message {
  id: string;
  seq: number;
  thread_id: string;
  sender_id: string;
  type: MessageBody['type'];
  content: unknown;
  created_at: string;
  acked_at?: string | null;
  reply_to?: string;
  mentions?: string[];
  notify?: 'all';
  inherited?: true;
  requires_recipients?: true;
  topic_root_id?: string;
  /** When the sender last edited the content; absent while it reads as sent. */
  edited_at?: string;
}
export type NewThread = { title: string; members: string[]; kind: z.output<typeof threadKind> };
/** The conversation and audience resolved before writing a message. */
export interface MessagePlan {
  inactive_skipped?: number;
  thread_id: string;
  reply_to?: string | undefined;
  mentions?: string[] | undefined;
  audience: 'all' | 'selected' | 'inherited' | 'review';
  topic_root_id?: string | undefined;
  topic_followers?: string[] | undefined;
  recipients: string[];
  new_thread?: NewThread | undefined;
}
/** A message ready to write, with its delivery plan and retry identity. */
export type NewMessage = MessageBody &
  MessagePlan & {
    id: string;
    sender_id: string;
    idempotency_key: string;
    request_hash: string;
  };
export interface Page<T> {
  items: T[];
  next_cursor: string;
  has_more: boolean;
}
