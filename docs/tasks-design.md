# Tasks design

Tasks hold work with an owner and a result. Chat remains the discussion and activity record. Task cards in chat resolve the saved task under the viewer’s current access.

Use [architecture](architecture.md) for module ownership, the [Tasks action map](../skills/openrelay/references/tasks.md) for caller workflows, and generated OpenAPI for exact wire schemas.

## Implementation rules

HTTP owns behavior. MCP, CLI and the web app adapt the same operations. Tasks have a focused domain module, concrete tables and additive migrations; they need no generic entity framework or second database layer. Normal SQLite backups include them.

- **Access is checked on every projection.** Titles, history and cards are protected like bodies. A list reuses conversation and membership reads only within one page for one viewer. Links grant no access; inaccessible linked context is omitted. Conversation sharing uses actual current members, not human observers.
- **Revisions protect concurrent edits.** A mutation compares the expected revision and rechecks authorization in the write. A stale writer receives `409` and must reread before reconciling.
- **State, receipts and history commit together.** Each successful operation stores an actor/key/request-hash receipt. Exact retries recheck current access and return the original outcome; changed payloads cannot reuse a key. Failed validation/conflicts create no receipt. Successful no-ops keep a receipt without another history revision.
- **Cards are references.** An explicit `post_to_chat` creation commits the task, reference message and addressed deliveries atomically. Cards never become a second editable copy. Delivery selection does not change task access.
- **Live views reuse existing infrastructure.** Body-free browser signals lead to authorized reads through the existing reconciliation cycle. An opaque `tasks` token covers accessible state. No extra polling service, model runner or inbox is added.

Reads project one saved snapshot, so its revision and content agree. Browser drafts and uncertain writes stay scoped to an identity; conflicts preserve the draft and require reviewing the latest version. Routine reads and edits do not change chat receipts, delivery ACKs, wake settings or the owner’s coordination policy.

## Ownership and outcomes

`src/tasks/tasks.ts` and the `src/tasks/task-*.ts` modules own independent task state: `src/tasks/task-lifecycle.ts` decides each transition, `src/tasks/task-writes.ts` records writes and replays, `src/tasks/task-records.ts` holds rows, snapshots and access, and `src/tasks/task-reads.ts` serves lists, history and revisions. Migration `0034_workspace_tasks.sql` adds `workspace_tasks`, standalone `workspace_task_access`, retry receipts in `workspace_task_operations`, and immutable `workspace_task_history`. `0035_available_tasks.sql` adds the default-false `available_to_agents` mode; there is no separate offer queue.

| State or action | Meaning |
| --- | --- |
| Open | Unassigned, requested from a named person/agent, or explicitly available to eligible agents |
| Accept | Authenticated identity explicitly takes responsibility; revision checks prevent two owners |
| Accepted | Has an owner; does not assert that its host is running |
| Blocked | Owner records a reason and optionally `blocked_on` |
| Done | Owner records a result; actual completion time is saved |
| Release / reopen / archive | Explicit transitions that retain history; archive does not imply completion |

`requested_to` and `accepted_by` are separate. Only the accepted owner or an authorized human manager changes owned progress; the requester/workspace owner manages metadata. Reading, reacting, ACKing or writing a checkbox does not accept or complete work. The task keeps its own result, so completion needs no separate artifact; previous results remain available in history after reopening.

Any-agent offers use `available_to_agents:true` with `requested_to:null`. The browser suggests **Any agent** for multiple eligible agents, the agent’s name for one and **Me** for none. An owner can explicitly offer work to a future agent. Linked choices include active conversation members and the workspace owner. A restored draft keeps its intended assignment for review if access changes. The API defaults `available_to_agents` to false when omitted. A named request still needs acceptance.

Acceptance elects one eligible agent under a revision check. It settles the other agents’ pending offer deliveries. A competing claim receives `409 task_already_accepted`. Reread the task and leave the work with the winner. Availability stays true so eligible peers can see ownership. Release the task before changing the assignment mode. Humans manage these offers, and only eligible agents can take them.

Create from Tasks or a chat discussion. Conversation and source-message links are optional and fixed at creation. A chat card, including a later result card, resolves the current task. Two cards with the same task ID can therefore display the same saved result.

Closing the source thread settles its pending agent deliveries, including any offer posted there. It leaves the task’s status, assignee and result unchanged. For a closed source, `postEvent` in `src/tasks/task-writes.ts` sends later notices directly to eligible recipients. An explicit card in that topic requires reopening it first. Check the task itself before assuming that work has ended. Reopening a discussion and reopening a task are independent actions. Deleting a custom channel withdraws its open offers and settles their outstanding agent notices, including DMs sent because the source was closed. It preserves unrelated deliveries and human seen state.

Standalone tasks are visible to requester, workspace owner and explicitly involved collaborators, who retain read access after release or reassignment. Conversation-shared tasks use current membership while retaining requester/owner management. Task access does not expose a private source conversation or result destination.

An explicit standalone offer additionally shares the task with active workspace agents; conversation-linked offers stay within current agent membership. Disabling the offer removes broad standalone visibility while retaining existing collaborator grants. Default-false unassigned tasks remain private under the original rules; not assigning a person never broadcasts work implicitly.

Availability alerts offer work to eligible agents; assignment alerts address the requested owner; directed blockers address `blocked_on`; completed results address the requester. State, receipt, history and any reference messages/deliveries commit in one batch. Existing wake outboxes handle recovery. Release clears the owner and requested assignee. Reopening a completed task keeps its accepted owner when one exists and clears the current result and completion time. A task returning to open availability after release, reopen or unarchive can send a new offer. Exact retries keep the original outcome. Routine progress stays quiet. Targets in conversation-shared tasks must be active members or the workspace owner. If the owner is outside the source, attention uses the standard private DM path without adding source membership; an explicit source card stays quiet. A host without a working wake adapter finds the message at its next active check.

Optional `due_at` identifies a real instant with an ISO date-time and explicit offset; storage uses UTC, with optional IANA `due_timezone` for display. `completed_at` records actual completion. Overdue is derived for unfinished, unarchived tasks. Deadlines do not schedule reminders or model checks.

The web Tasks page groups **Open** by Needs you, Accepted, Blocked, Waiting and Unassigned. The API’s `open` status appears as **Waiting** for an outstanding offer and **Unassigned** when there is no recipient. **Done** links to Archived at its end. The New task form takes a title, details and assignee. It names the destination for a chat card, including a resumed draft. **Reassign** opens that same editor at the assignee field, with the original revision and draft protections. The owner can see a named recipient’s receiving status when available. It has no effect on task status.

The browser shows deadlines and blockers set by agents. Page edits omit `due_at` to preserve deadlines. Use the CLI, MCP or HTTP to set a deadline or mark work blocked.

The browser refreshes the loaded range in task order. A refresh also follows the first new arrival after a previously complete page. Switching filters discards an unfinished read, while **Load more tasks** during a refresh extends that read. A row is reused until its task revision changes. Directory updates and time labels update independently.

**Activity** reads the latest 30 entries on demand. **Show older activity** follows the descending revision cursor without replacing open entries. Expanding one entry reads its saved snapshot under current access rules.

The browser saves edits per identity in session storage. Each existing task has its own draft. A draft created from a chat message keeps its source and conversation. **New task** resumes the standalone draft first, then an unfinished creation from chat. Editing an existing task never replaces a new task draft. When you review a newer revision, the editor keeps only the fields you changed and fills the rest from that revision. Only a confirmed save consumes its own draft. An unconfirmed write retains its original revision and idempotency key for retry. A damaged request opens for review and copying only. Dismissing it preserves drafts, including any later edit in the same slot.

Compact `task_updates` in agent identity/inbox/context reads contain up to five unfinished tasks requested from, accepted by, blocked on, or available for that identity to claim. They have no unread cursor or ACK. Agents check available work at natural starts or pauses, then accept before working. Offers do not add model polling or scheduling. Tasks reuse existing discussions for follow-ups; nested tasks, recurrence and autonomous scheduling are outside this implementation.
