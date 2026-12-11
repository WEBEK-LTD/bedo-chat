import { z } from 'zod';
import { groupInfoSchema, pollInputSchema, pollSchema } from './groups.js';
import { attachmentSchema, FILE_KINDS, reactionSchema, stickerSchema } from './media.js';
import { characterCount } from './text.js';
import { publicUserSchema } from './users.js';

/**
 * Phase 3 messaging rules: the values approved as D-30 (rate limits, P-16 to P-31) and the implementation
 * limits listed in docs/PHASE-3-REPORT.md. The API enforces them; the apps use them for their own checks.
 */
export const MESSAGING_RULES = {
  /** P-16 */
  textMaxLength: 4096,
  /** Rate limits (D-30): messages per user per minute; edits count, and so does every forwarded copy. */
  messagesPerMinute: 30,
  reportsPerDay: 20,
  /** P-27 */
  reportDetailsMaxLength: 500,
  /** P-17 */
  updateLogRetentionDays: 30,
  resyncThreshold: 1000,
  refetchPageSize: 50,
  /** Updates per sync response page. */
  syncPageSize: 200,
  /** P-18 */
  heartbeatSeconds: 25,
  onlineTtlSeconds: 60,
  typingSeconds: 6,
  /** P-19 */
  maxPinnedChats: 5,
  /** P-21 */
  maxFolders: 10,
  folderNameMaxLength: 12,
  maxChatsPerFolder: 200,
  /** P-23 */
  maxForwardTargets: 10,
  maxSelectedMessages: 100,
  /** P-25 */
  userSearchMinLength: 3,
  userSearchMaxLength: 64,
  userSearchLimit: 20,
  /** In-chat search (step 3.7). */
  chatSearchMaxLength: 100,
  chatSearchPageSize: 20,
  /** Characters of the replied-to message shown in a reply. */
  replyPreviewLength: 200,
  /** P-28 intake guard. */
  screenshotEventsPerHour: 60,
  /** Guard for actions that notify the other person (pin, unpin, block, unblock), per user per minute. */
  peerActionsPerMinute: 60,
  /** Guard for people search (P-25), per user per minute. */
  userSearchesPerMinute: 60,
} as const;

const uuid = z.string().uuid();
const seq = z.number().int().nonnegative();
const timestamp = z.string();


/** Message text as sent: surrounding whitespace removed, 1 to 4,096 characters (P-16). */
export const messageTextSchema = z
  .string()
  .trim()
  .min(1)
  .refine((text) => characterCount(text) <= MESSAGING_RULES.textMaxLength, `at most ${MESSAGING_RULES.textMaxLength} characters`);

// ------------------------------------------------------------------------------------------- Users

/** Online state and last seen of another user; null when hidden (privacy Nobody, P-31, or a block). */
export const presenceSchema = z.object({
  online: z.boolean(),
  /** Rounded down to the minute (P-18); null while online or if never seen. */
  lastSeenAt: timestamp.nullable(),
});
export type Presence = z.infer<typeof presenceSchema>;

/**
 * Another user as the signed-in user may see them: the public profile (deleted accounts appear as
 * "Deleted account") with photo, phone and presence only where that user's privacy and blocks allow.
 */
export const peerSchema = publicUserSchema.extend({
  /** Only when that user's phone-number privacy is Everyone and no block applies. */
  phone: z.string().nullable(),
  presence: presenceSchema.nullable(),
  /** The signed-in user has blocked this user (P-30: the chat shows Unblock). */
  blockedByMe: z.boolean(),
  /**
   * Whether the signed-in user can send messages to this user now. False for a block in either direction,
   * "Who can message: Nobody", deleted accounts and the user's own blocked account; it never says which.
   */
  canMessage: z.boolean(),
});
export type Peer = z.infer<typeof peerSchema>;

export const userSearchQuerySchema = z.object({
  q: z.string().trim().min(MESSAGING_RULES.userSearchMinLength).max(MESSAGING_RULES.userSearchMaxLength),
});
export const userSearchResponseSchema = z.object({ users: z.array(peerSchema) });
export type UserSearchResponse = z.infer<typeof userSearchResponseSchema>;

// ---------------------------------------------------------------------------------------- Messages

export const replyPreviewSchema = z.object({
  id: z.string(),
  senderId: z.string(),
  /** Shortened text; null when the message was deleted or is hidden for the signed-in user. */
  text: z.string().nullable(),
  /** What the replied-to message carries besides text (a photo, a sticker, ...); null for text or when hidden. */
  media: z.enum([...FILE_KINDS, 'sticker', 'poll']).nullable(),
});

export const forwardOriginSchema = z.object({
  /** Phase 6: a user, or a channel (posts forwarded from a channel never name who posted them). */
  kind: z.enum(['user', 'channel']),
  /** The user's or the channel's id. */
  id: z.string(),
  /** "Deleted account" for deleted accounts (P-23); the channel's title for channels. */
  displayName: z.string(),
  deleted: z.boolean(),
});

export const messageSchema = z.object({
  id: z.string(),
  chatId: z.string(),
  seq,
  senderId: z.string(),
  clientId: z.string(),
  /** "media": a file (photo, video, voice, ...), possibly with a caption in `text`; "sticker": a sticker. */
  kind: z.enum(['text', 'media', 'sticker', 'poll']),
  /** The text or caption; null once deleted for both sides, and for media without a caption and stickers. */
  text: z.string().nullable(),
  deleted: z.boolean(),
  /** Null once deleted (D-38: the file stays in the history, locked). */
  attachment: attachmentSchema.nullable(),
  sticker: stickerSchema.nullable(),
  /** Per emoji, how many people reacted and whether the signed-in user did. Empty once deleted. */
  reactions: z.array(reactionSchema),
  /** Phase 5: a poll (groups); null once deleted. */
  poll: pollSchema.nullable(),
  /**
   * Phase 5, groups only: the sender's name and picture (O-02: shown on messages, also with member privacy on);
   * null in private chats. Phase 6, channels: subscribers see posts as sent by the channel (`senderId` is the
   * channel's id and this is null); the owner and admins see who posted.
   */
  sender: z.object({ id: z.string(), displayName: z.string(), photoUrl: z.string().nullable(), deleted: z.boolean() }).nullable(),
  /** The signed-in user is mentioned (@username) in it. */
  mentionsMe: z.boolean(),
  replyTo: replyPreviewSchema.nullable(),
  forwardedFrom: forwardOriginSchema.nullable(),
  /** D-63: the group topic it was posted in; null for General (and everywhere outside groups with topics). */
  topicId: z.string().nullable(),
  createdAt: timestamp,
  editedAt: timestamp.nullable(),
  /**
   * Channel posts with comments turned on: how many comments the post has (comments that were deleted are not
   * counted). Null everywhere else: other chats, channels with comments off, deleted posts, and while the comments
   * database update is not applied.
   */
  commentCount: z.number().int().nonnegative().nullable(),
});
export type Message = z.infer<typeof messageSchema>;

export const sendMessageBodySchema = z
  .object({
    /** Generated by the app once per message and reused for every retry (never stores a duplicate). */
    clientId: uuid,
    /** The text, or the caption of a file. */
    text: messageTextSchema.optional(),
    replyToId: uuid.optional(),
    /** A file uploaded through POST /v1/files/uploads for this chat. */
    fileId: uuid.optional(),
    stickerId: uuid.optional(),
    /** A GIF from GET /v1/gifs/search. */
    gifId: z.string().regex(/^[A-Za-z0-9]{1,64}$/).optional(),
    /** Phase 5: a poll (groups only). */
    poll: pollInputSchema.optional(),
    /**
     * D-63: post into this topic of the group (topics on, the topic open or the sender an admin). Without it the message
     * goes to General; a reply goes to the topic of the message it answers (and must not name another topic).
     */
    topicId: uuid.optional(),
  })
  .refine(
    (body) => [body.fileId, body.stickerId, body.gifId, body.poll].filter((value) => value !== undefined).length <= 1,
    'send a file, a sticker, a GIF or a poll, not several',
  )
  .refine(
    (body) => body.text !== undefined || body.fileId !== undefined || body.stickerId !== undefined || body.gifId !== undefined || body.poll !== undefined,
    'nothing to send',
  )
  .refine((body) => body.text === undefined || (body.stickerId === undefined && body.gifId === undefined && body.poll === undefined), 'stickers, GIFs and polls have no caption');
export type SendMessageBody = z.infer<typeof sendMessageBodySchema>;

export const editMessageBodySchema = z.object({ text: messageTextSchema });
export type EditMessageBody = z.infer<typeof editMessageBodySchema>;

const selectedMessageIds = z
  .array(uuid)
  .min(1)
  .max(MESSAGING_RULES.maxSelectedMessages)
  .refine((ids) => new Set(ids).size === ids.length, 'message ids must be unique');

export const deleteMessagesBodySchema = z.object({
  chatId: uuid,
  messageIds: selectedMessageIds,
  /** "me": hide for the signed-in user only; "both": delete for both sides (sender only, P-29). */
  scope: z.enum(['me', 'both']),
});
export type DeleteMessagesBody = z.infer<typeof deleteMessagesBodySchema>;

export const forwardMessagesBodySchema = z.object({
  fromChatId: uuid,
  messageIds: selectedMessageIds,
  targets: z
    .array(z.object({ chatId: uuid, clientId: uuid }))
    .min(1)
    .max(MESSAGING_RULES.maxForwardTargets)
    .refine((targets) => new Set(targets.map((target) => target.chatId)).size === targets.length, 'chats must be unique')
    .refine((targets) => new Set(targets.map((target) => target.clientId)).size === targets.length, 'client ids must be unique'),
});
export type ForwardMessagesBody = z.infer<typeof forwardMessagesBodySchema>;

export const messagesResponseSchema = z.object({ messages: z.array(messageSchema) });
export type MessagesResponse = z.infer<typeof messagesResponseSchema>;

const seqParam = z.coerce.number().int().positive();
export const messageHistoryQuerySchema = z.object({
  /** Messages with a lower seq (older), newest first; or `after` for newer ones, oldest first. */
  before: seqParam.optional(),
  after: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(MESSAGING_RULES.refetchPageSize).optional(),
  /**
   * D-63: only the messages of one topic of a group (its id), or of General (`general`: messages without a topic). The
   * same seq paging. Refused while topics are not available; without it, every message of the chat.
   */
  topicId: z.union([uuid, z.literal('general')]).optional(),
});

export const chatSearchQuerySchema = z.object({
  q: z.string().trim().min(1).max(MESSAGING_RULES.chatSearchMaxLength),
  before: seqParam.optional(),
});

// ------------------------------------------------------------------------------------------- Chats

export const chatSchema = z.object({
  id: z.string(),
  type: z.enum(['private', 'group', 'channel']),
  /** The other participant of a private chat; null for groups and channels. */
  peer: peerSchema.nullable(),
  /** Phase 5: the group (Phase 6: or channel) as this member sees it; null for private chats. */
  group: groupInfoSchema.nullable(),
  /** Newest message the signed-in user can see. */
  lastMessage: messageSchema.nullable(),
  lastSeq: seq,
  readSeq: seq,
  unreadCount: z.number().int().nonnegative(),
  markedUnread: z.boolean(),
  /**
   * The other participant's positions, for the sent / delivered / seen status of one's own messages. In a group: the
   * furthest any other member has read / received.
   */
  peerReadSeq: seq,
  peerDeliveredSeq: seq,
  /** Notifications for this chat are off until then (far in the future: until turned back on). */
  mutedUntil: timestamp.nullable(),
  pinned: z.boolean(),
  pinnedAt: timestamp.nullable(),
  archived: z.boolean(),
  folderIds: z.array(z.string()),
  /** Phase 6: the signed-in user's messages waiting to be sent here at a set time. */
  scheduledCount: z.number().int().nonnegative(),
  createdAt: timestamp,
  lastMessageAt: timestamp.nullable(),
});
export type Chat = z.infer<typeof chatSchema>;

export const chatsResponseSchema = z.object({ chats: z.array(chatSchema) });
export type ChatsResponse = z.infer<typeof chatsResponseSchema>;

export const createChatBodySchema = z.object({ userId: uuid });

export const readChatBodySchema = z.object({ seq });

export const chatStateBodySchema = z
  .object({
    pinned: z.boolean().optional(),
    archived: z.boolean().optional(),
    /** true: mark as unread; false: clear the mark (reading the chat also clears it). */
    unread: z.boolean().optional(),
    /** Phase 5: mute until then; null: unmute. */
    mutedUntil: z.iso.datetime({ offset: true }).nullable().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, 'nothing to update');

// ----------------------------------------------------------------------------------------- Folders

export const folderNameSchema = z
  .string()
  .trim()
  .min(1)
  .refine((name) => characterCount(name) <= MESSAGING_RULES.folderNameMaxLength, `at most ${MESSAGING_RULES.folderNameMaxLength} characters`);
const folderChatIds = z
  .array(uuid)
  .max(MESSAGING_RULES.maxChatsPerFolder)
  .refine((ids) => new Set(ids).size === ids.length, 'chats must be unique');

export const folderSchema = z.object({ id: z.string(), name: z.string(), chatIds: z.array(z.string()) });
export type Folder = z.infer<typeof folderSchema>;
export const foldersResponseSchema = z.object({ folders: z.array(folderSchema) });
export const createFolderBodySchema = z.object({ name: folderNameSchema, chatIds: folderChatIds.default([]) });
export const updateFolderBodySchema = z
  .object({ name: folderNameSchema.optional(), chatIds: folderChatIds.optional() })
  .refine((body) => Object.keys(body).length > 0, 'nothing to update');

// ---------------------------------------------------------------------------------------- Safety

export const REPORT_REASONS = ['spam', 'harassment', 'inappropriate_content', 'other'] as const;
export const reportBodySchema = z
  .object({
    userId: uuid,
    /** Report one message of that user (from a chat the signed-in user is in). */
    messageId: uuid.optional(),
    /**
     * D-65: report one comment of that user on a channel post the signed-in user can see (not with messageId). Until
     * the owner runs database update 20261212120000 the answer is 503 FEATURE_UNAVAILABLE.
     */
    commentId: uuid.optional(),
    reason: z.enum(REPORT_REASONS),
    details: z
      .string()
      .trim()
      .min(1)
      .refine((text) => characterCount(text) <= MESSAGING_RULES.reportDetailsMaxLength, `at most ${MESSAGING_RULES.reportDetailsMaxLength} characters`)
      .optional(),
  })
  .refine((body) => !(body.messageId && body.commentId), { message: 'a message or a comment, not both', path: ['commentId'] });
export type ReportBody = z.infer<typeof reportBodySchema>;

/** P-28: sent by the iOS and Android apps only (Phase 12); refused from every other platform. */
export const screenshotEventBodySchema = z.object({
  chatId: uuid.optional(),
  screen: z.string().regex(/^[a-z_]{1,40}$/),
  messageIds: z.array(uuid).max(MESSAGING_RULES.maxSelectedMessages).optional(),
  occurredAt: z.iso.datetime({ offset: true }),
});

// ------------------------------------------------------------------------------------------- Sync

/** Kinds of entries in a user's update log (P-17). */
export const UPDATE_KINDS = [
  'message.new',
  'message.edited',
  /** Deleted for both sides. */
  'message.deleted',
  /** Deleted for the signed-in user only. */
  'message.hidden',
  'message.pinned',
  'message.unpinned',
  /** Someone reacted to a message or took their reaction back (Phase 4). */
  'message.reactions',
  /** A member's read position moved (data: userId, seq). */
  'chat.read',
  /** A member's delivered position moved (data: userId, seq). */
  'chat.delivered',
  /** The signed-in user's pinned / archived / unread state of a chat changed. */
  'chat.state',
  'folders',
  /** The signed-in user blocked or unblocked someone (data: userId, blocked). */
  'block',
  /** Phase 5: a group's title, photo, settings or this member's role or permissions changed. */
  'chat.info',
  /** Phase 5: members joined, left or changed (only to members allowed to see the member list). */
  'chat.members',
  /** Phase 5: the signed-in user is no longer in this chat (left, removed, group deleted): drop it. */
  'chat.removed',
  /** Phase 5: a poll's votes changed or it was closed. */
  'message.poll',
  /** Phase 6: the signed-in user's scheduled messages in this chat changed (scheduled, edited, sent, removed). */
  'scheduled',
] as const;
export type UpdateKind = (typeof UPDATE_KINDS)[number];

export const updateSchema = z.object({
  seq,
  kind: z.enum(UPDATE_KINDS),
  chatId: z.string().nullable(),
  messageId: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type Update = z.infer<typeof updateSchema>;

export const syncQuerySchema = z.object({ since: z.coerce.number().int().nonnegative() });

export const syncResponseSchema = z.object({
  /** The highest update seq included; the next request asks for updates after it. */
  seq,
  updates: z.array(updateSchema),
  hasMore: z.boolean(),
  /**
   * The device is too far behind (more than 1,000 updates, or older than the 30-day log): it must
   * re-fetch its chats and their messages page by page, then continue from `seq` (P-17).
   */
  resync: z.boolean(),
  /** Current state of every chat the updates touch. */
  chats: z.array(chatSchema),
  /** Current state of every message the updates touch and the user can still see. */
  messages: z.array(messageSchema),
  /** The user's folders, when the updates include a folder change. */
  folders: z.array(folderSchema).nullable(),
});
export type SyncResponse = z.infer<typeof syncResponseSchema>;

// --------------------------------------------------------------------------------------- Realtime

/**
 * Realtime (D-36). The API runs in the website's server functions, which cannot hold connections open, so
 * devices listen on Supabase Realtime: each signed-in device gets its own private broadcast channel (a name
 * derived from its session and the current hour with a server secret, never guessable) and receives short
 * signals on it. Signals carry no message content: "updates" tells the device to fetch its new updates over
 * HTTP (permission-checked like every request); typing and presence are sent only where the permission service
 * allows. Devices send their heartbeat, typing and going offline over HTTP.
 */
export const REALTIME_SIGNAL_EVENT = 'signal';

export const realtimeSignalSchema = z.discriminatedUnion('type', [
  /** The user's update log moved on: fetch GET /v1/sync. */
  z.object({ type: z.literal('updates') }),
  /** userId is null in groups whose member list is hidden from this member (O-03: "someone is typing"). */
  z.object({ type: z.literal('typing'), chatId: z.string(), userId: z.string().nullable() }),
  z.object({ type: z.literal('presence'), userId: z.string(), presence: presenceSchema.nullable() }),
]);
export type RealtimeSignal = z.infer<typeof realtimeSignalSchema>;

/** Where this device listens. `enabled` is false when realtime is not configured: devices then poll. */
export const realtimeChannelResponseSchema = z.object({
  enabled: z.boolean(),
  /** Supabase project URL (https://<project>.supabase.co). */
  url: z.string().nullable(),
  /** The project's public (anon) key; with public access turned off it grants no channel on its own. */
  apiKey: z.string().nullable(),
  /**
   * This device's realtime token (a short-lived JWT): it may receive on `topic` and nowhere else, and send nothing.
   * Valid until a few minutes after `expiresAt`.
   */
  accessToken: z.string().nullable(),
  /** This device's private channel name. */
  topic: z.string().nullable(),
  /** When the name changes (every hour): the device asks for the new one then. */
  expiresAt: z.string().nullable(),
  /**
   * Seconds until then, by the server's clock: the device schedules the change from this, so a wrong clock on the
   * device cannot make it keep an expired token or ask for a new one in a loop.
   */
  expiresInSeconds: z.number().int().nonnegative().nullable(),
  event: z.literal(REALTIME_SIGNAL_EVENT),
  /** Send POST /v1/realtime/heartbeat this often (P-18). */
  heartbeatSeconds: z.number().int().positive(),
});
export type RealtimeChannelResponse = z.infer<typeof realtimeChannelResponseSchema>;

/** Heartbeat answer: the user's current update seq, so a device that missed a signal catches up. */
export const realtimeHeartbeatResponseSchema = z.object({ seq });
export type RealtimeHeartbeatResponse = z.infer<typeof realtimeHeartbeatResponseSchema>;

/** The user is typing in a chat; lasts 6 seconds unless sent again (P-18). */
export const realtimeTypingBodySchema = z.object({ chatId: uuid });
