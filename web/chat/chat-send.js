// @ts-check
// Sending from a composer, and showing a message this page posted. A send keeps an attempt (an
// idempotency key and its payload) in the draft until the server confirms it, so Retry saves the
// message once. A response that arrives after the identity changed is ignored; one that arrives
// after the user moved to another conversation or thread updates that draft but not the view.
/** @import { Draft, Message, NewMessage, SendAttempt, Thread } from '../types.js' */
/** @import { Branch, Chat, ChatState, PaneName } from './chat-state.js' */
import { rejected, unauthorized } from '../shared/api-client.js';
import { $ } from '../shared/dom.js';
import { confirmedText } from '../messages/send-receipt.js';
import { CHANGE_INTERVAL, PANES, liveInterval, paused, stillOpen } from './chat-state.js';
import { messageTooLong } from '../../scripts/shared/message-text.mjs';
import { selectedThread } from './chat-people.js';
import { saveDrafts, draft, switchReplyDraft } from './chat-drafts.js';
import { attentionChoice, clearFeedback, part, renderComposer, sendable } from './chat-composer.js';
import { renderBranch, renderFeed, renderPane } from './chat-transcript.js';
import { renderSidebar } from './chat-sidebar.js';
import { applyNewerEdit } from './paged-feed.js';
import { refresh } from './chat-sync.js';

// A top-level message belongs in the open channel's transcript; in a DM every message does.
/** @param {ChatState} state @param {Message} message */
function inFeed(state, message) {
  return (
    state.feed.threadId === message.thread_id &&
    (state.threads.get(message.thread_id)?.kind === 'direct' ||
      (!message.topic_root_id && !message.reply_to))
  );
}
// A live update can beat the POST response and include newer text, replies or a
// changed thread status. A receipt only confirms the send, never resets that state.
/** @param {Map<string,Message>} items @param {Message} message */
function addPosted(items, message) {
  const existing = items.get(message.id);
  if (existing) applyNewerEdit(existing, message);
  else items.set(message.id, message);
  return !existing;
}
// One timer covers up to eight recent DM messages or topics in this channel.
// Closing a reply pane leaves its count visible in the channel.
/** @param {ChatState} state @param {Message} message */
function watchForReply(state, message) {
  if (message.thread_id !== state.feed.threadId) return;
  const direct = state.threads.get(message.thread_id)?.kind === 'direct';
  const root = direct ? undefined : (message.topic_root_id ?? message.id);
  const target = root ?? message.id;
  const watching = state.awaitingReplies.filter((sent) => sent.selection === state.selection);
  if (watching.some((sent) => sent.target === target && sent.seq >= message.seq)) return;
  state.awaitingReplies = watching.filter((sent) => sent.target !== target).slice(-7);
  state.awaitingReplies.push({
    target,
    seq: message.seq,
    started: performance.now(),
    selection: state.selection,
    root,
  });
}
// Shows a message this page just posted in its transcript, then syncs. The change snapshot
// already marks the new message, so the sync reloads what it touched without forcing everything
// else (directory, task cards) to load again.
/** @param {Chat} chat @param {Message | null | undefined} message */
export function receivePostedMessage(chat, message) {
  const { state } = chat;
  if (message && inFeed(state, message)) {
    const added = addPosted(state.feed.items, { reply_count: 0, unread_count: 0, ...message });
    renderFeed(chat, { added });
  }
  if (message && state.branch && message.topic_root_id === state.branch.root.id) {
    const added = addPosted(state.branch.items, message);
    renderBranch(chat, { added });
  }
  if (message) watchForReply(state, message);
  // A POST response can race an older snapshot, even without a live hint.
  if (message && state.syncing && message.thread_id === state.feed.threadId)
    state.changeQueued = true;
  void refresh(chat);
}
/**
 * @param {ChatState} state @param {PaneName} prefix
 * @param {{ key: string | null, value: Draft, thread: Thread | null | undefined }} send
 */
function canSend(state, prefix, { key, value, thread }) {
  if (!key || state.sending.has(key) || !sendable(state, prefix, { value, thread })) return false;
  if (!messageTooLong(value.text)) return true;
  const status = part(prefix, 'send-error');
  status.textContent = 'This message is too long. Shorten it before sending.';
  status.hidden = false;
  return false;
}
// A new attempt for the draft, to the people it notifies. A draft whose chosen people all left
// opens the attention menu instead. Returns whether the attempt was made.
/**
 * @param {Chat} chat @param {PaneName} prefix
 * @param {{ value: Draft, thread: Thread | null | undefined }} draftView
 */
function prepareAttempt({ state }, prefix, { value, thread }) {
  const attention = attentionChoice(state, prefix, value);
  if (attention.needsRecipient) {
    part(prefix, 'attention').open = true;
    $(`#${prefix}-targets input`)?.focus();
    return false;
  }
  /** @type {NewMessage} */
  const data = {
    thread_id: /** @type {Thread} sendable checked it. */ (thread).id,
    type: 'text',
    content: value.text,
  };
  if (prefix === 'topic') {
    data.expected_recipients = attention.expected;
    data.reply_to =
      value.anchor?.id ??
      /** @type {Branch} The topic composer shows an open reply thread. */ (state.branch).root.id;
  }
  if (prefix === 'topic' && attention.automatic) data.notify = 'reply';
  else if (attention.everyone) data.notify = 'all';
  else data.mentions = attention.selected;
  delete value.failed;
  value.attempt = { key: crypto.randomUUID(), data };
  if (!saveDrafts(state, PANES[prefix].key(state))) {
    value.attempt = null;
    const status = part(prefix, 'send-error');
    status.hidden = false;
    status.textContent = 'Couldn’t save the retry key. Free some browser storage and send again.';
    return false;
  }
  return true;
}
/** @typedef {{recipient_count: number, inactive_skipped?: number, warning?: string}} DeliverySummary */
/** @param {DeliverySummary | undefined} delivery */
function deliveryNote(delivery) {
  if (!delivery) return '';
  if (!delivery.recipient_count) return 'Saved here. No other active recipients.';
  if (delivery.warning) return 'Sent to everyone · ' + delivery.recipient_count + ' recipients';
  if (delivery.inactive_skipped)
    return 'Sent to ' + delivery.recipient_count + ' · ' + delivery.inactive_skipped + ' inactive';
  return '';
}
// Transcript confirmation unlocks the composer before the POST supplies its
// delivery summary. Typing, changing the audience or sending again revokes
// ownership of the note, even if the new draft later becomes empty.
/** @param {Chat} chat @param {PaneName} prefix
 * @param {{request:Promise<any>, message:Message, attempt:SendAttempt}} pending */
async function lateDelivery(chat, prefix, { request, message, attempt }) {
  const same = stillOpen(chat.state, { thread: prefix === 'topic' });
  const note = part(prefix, 'send-note');
  note.dataset.deliveryMessage = message.id;
  const result = await request.catch(() => null);
  if (!same() || note.dataset.deliveryMessage !== message.id) return;
  delete note.dataset.deliveryMessage;
  if (!result?.delivery || result.message?.id !== message.id) return;
  try {
    confirmedText(result.message, { ...attempt.data, key: attempt.key, sender: message.sender_id });
  } catch {
    return;
  }
  note.dataset.delivery = deliveryNote(result.delivery);
  renderComposer(chat, prefix);
}
// The server saved the message: the draft empties, and its composer says so while it shows.
/**
 * @param {Chat} chat @param {PaneName} prefix
 * @param {{ key: string | null, value: Draft, message: Message, delivery?: DeliverySummary, request: Promise<any> }} sent
 */
function confirmSend(chat, prefix, { key, value, message, delivery, request }) {
  const { state } = chat;
  const attempt = value.attempt;
  value.text = '';
  value.targets = [];
  value.attempt = null;
  delete value.expected;
  delete value.manual;
  if (key && value.anchor) switchReplyDraft(state, key);
  saveDrafts(state, key);
  if (PANES[prefix].key(state) === key) {
    renderComposer(chat, prefix, { restore: true });
    part(prefix, 'send-result').textContent = 'Message sent.';
    part(prefix, 'send-note').dataset.delivery = deliveryNote(delivery);
    if (attempt && !delivery && !draft(state, prefix).text)
      void lateDelivery(chat, prefix, { request, message, attempt });
  }
  reconcileReceipt(chat, prefix, message);
}
// The held-POST fallback returns the exact object from this view. That
// sync already painted the message and removed its preview. Arm the
// reply watch without starting a second read of the same snapshot.
/** @param {Chat} chat @param {PaneName} prefix @param {Message} message */
function reconcileReceipt(chat, prefix, message) {
  const { state } = chat;
  if (PANES[prefix].view(state)?.items.get(message.id) !== message)
    return receivePostedMessage(chat, message);
  watchForReply(state, message);
  if (!state.syncing && !state.changeQueued && !state.forceSync)
    chat.actions.scheduleLive(liveInterval(chat));
}
// A refused send drops its attempt and shows why; any other failure keeps it for Retry send. An
// ended session says nothing here: the sign-in page takes over.
/** @param {Chat} chat @param {PaneName} prefix @param {{ key: string | null, value: Draft, error: any }} failure */
function failSend({ state }, prefix, { key, value, error }) {
  if (value.attempt && error.code === 'identity_changed') value.attempt.identityChanged = true;
  else if (rejected(error)) {
    value.attempt = null;
    value.failed = true;
  }
  if (
    prefix === 'topic' &&
    ['audience_changed', 'choose_recipients', 'invalid_mentions'].includes(error.code)
  ) {
    // Preserve the text and anchor but require an explicit choice after a roster race.
    value.targets = [];
    value.manual = true;
    delete value.expected;
  }
  saveDrafts(state, key);
  if (unauthorized(error)) return;
  if (PANES[prefix].key(state) === key) {
    const status = part(prefix, 'send-error');
    status.hidden = false;
    status.textContent =
      value.attempt && !value.attempt.identityChanged
        ? 'The send wasn’t confirmed. Use Retry send; the same message will only be saved once.'
        : error.message;
  }
}
// Release the busy controls in the original pane. Restore focus only if it has not moved.
/** @param {Chat} chat @param {PaneName} prefix @param {{ key: string | null, confirmed: boolean, refocus: () => boolean }} send */
function settleSend(chat, prefix, { key, confirmed, refocus }) {
  const { state } = chat;
  state.sending.delete(key);
  // The user may have left while the request was in flight. Its draft was hidden until now.
  if (!confirmed && key && (state.view !== 'chat' || PANES[prefix].key(state) !== key)) {
    if (prefix === 'topic' && state.feed.items.has(key.split(':')[1]))
      renderFeed(chat, { deferMetadata: true });
    else renderSidebar(chat);
  }
  if (PANES[prefix].key(state) === key) {
    renderComposer(chat, prefix);
    // Confirmation replaced the preview while the send was busy; a failure still needs a retry row.
    if (!confirmed) renderPane(chat, prefix);
    if (refocus()) part(prefix, 'message').focus({ preventScroll: true });
  }
}
// A committed message can reach the transcript while its POST is still in
// flight. Only the exact saved text and key can stand in for the response.
/** @param {ChatState} state @param {PaneName} prefix @param {SendAttempt} attempt */
function transcriptReceipt(state, prefix, attempt) {
  const view = PANES[prefix].view(state);
  if (!view || !state.me) return;
  let match;
  for (const message of view.items.values()) {
    if (message.sender_id !== state.me.id || message.idempotency_key !== attempt.key) continue;
    if (match || message.content !== attempt.data.content) return;
    match = message;
  }
  if (!match) return;
  try {
    return confirmedText(match, { ...attempt.data, key: attempt.key, sender: state.me.id });
  } catch {
    // An incomplete transcript cannot settle the attempt. Wait for the POST.
  }
}
// Give the POST time to return the delivery summary. If a change hint was
// lost, request a normal sync. Never replay a write or change a later draft.
/** @param {Chat} chat @param {PaneName} prefix
 * @param {{request:Promise<any>, attempt:SendAttempt, current:()=>boolean, fresh:boolean}} pending */
async function awaitReceipt(chat, prefix, { request, attempt, current, fresh }) {
  // A retry can already have an old matching row. Leave that confirmation
  // to the server's replay response.
  if (!fresh) return request;
  let timer,
    done = false;
  const receipt = new Promise((resolve) => {
    async function check() {
      if (done || !current()) return;
      if (paused()) {
        timer = setTimeout(check, CHANGE_INTERVAL);
        return;
      }
      let message = transcriptReceipt(chat.state, prefix, attempt);
      if (!message) {
        await refresh(chat);
        if (done || !current()) return;
        message = transcriptReceipt(chat.state, prefix, attempt);
      }
      if (message) resolve({ message });
      else timer = setTimeout(check, CHANGE_INTERVAL);
    }
    timer = setTimeout(check, 1200);
  });
  try {
    return await Promise.race([request, receipt]);
  } finally {
    done = true;
    clearTimeout(timer);
  }
}
/** @param {Chat} chat @param {PaneName} prefix */
export async function send(chat, prefix) {
  const { state, api } = chat;
  const key = PANES[prefix].key(state),
    value = draft(state, prefix),
    thread = selectedThread(state, prefix);
  if (!canSend(state, prefix, { key, value, thread })) return;
  const fresh = !value.attempt;
  if (fresh && !prepareAttempt(chat, prefix, { value, thread })) return;
  const epoch = state.epoch,
    attempt = /** @type {SendAttempt} Made above if there was none. */ (value.attempt),
    same = stillOpen(state, { thread: prefix === 'topic' });
  const submit = part(prefix, 'send'),
    returnToComposer = document.activeElement === submit;
  let confirmed = false;
  state.sending.add(key);
  delete attempt.identityChanged;
  clearFeedback(prefix);
  // The retry key and draft are durable before dispatch. Paint the preview while the POST runs.
  const request = api('/messages', { method: 'POST', data: attempt.data, key: attempt.key });
  renderComposer(chat, prefix);
  renderPane(chat, prefix, { pin: true, pendingOnly: true });
  try {
    const result = await awaitReceipt(chat, prefix, {
      request,
      attempt,
      fresh,
      current: () =>
        same() &&
        !!key &&
        state.drafts.get(key) === value &&
        value.attempt === attempt &&
        value.text === attempt.data.content,
    });
    if (epoch !== state.epoch) return;
    const message = confirmedText(result.message, {
      ...attempt.data,
      key: attempt.key,
      sender: state.me?.id,
    });
    confirmed = true;
    confirmSend(chat, prefix, { key, value, message, delivery: result.delivery, request });
  } catch (error) {
    if (epoch !== state.epoch) return;
    failSend(chat, prefix, { key, value, error });
    if (['audience_changed', 'invalid_mentions'].includes(error.code)) void refresh(chat, true);
  } finally {
    // A confirmed click-send keeps writing easy; later navigation or focus
    // elsewhere must not be pulled back by a slow response.
    if (epoch === state.epoch)
      settleSend(chat, prefix, {
        key,
        confirmed,
        refocus: () =>
          confirmed &&
          returnToComposer &&
          same() &&
          (document.activeElement === submit || document.activeElement === document.body),
      });
  }
}
