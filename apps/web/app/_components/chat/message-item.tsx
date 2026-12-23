'use client';

import type { Chat, Message } from '@bedo/contracts';
import { Icon, type IconName } from '@bedo/ui';
import { useState } from 'react';
import { MEDIA_LABEL } from '../../_lib/messaging/media';
import type { PendingMessage } from '../../_lib/messaging/store';
import { canPost, type DeliveryStatus, deliveryStatus, STATUS_LABEL, timeOf } from './format';
import { PollView } from './groups';
import { AttachmentView, ReactionChips, ReactionPicker, StickerView } from './media';
import { ActionMenu, type MenuItem, useContextMenu } from './menu';
import { TopicDot } from './topics';
import { Avatar } from '../ui';

const STATUS_ICON: Record<DeliveryStatus, IconName> = {
  sending: 'schedule',
  failed: 'error',
  sent: 'check',
  delivered: 'done_all',
  seen: 'done_all',
};

function StatusMark({ status }: { status: DeliveryStatus }) {
  return (
    <Icon
      name={STATUS_ICON[status]}
      size={16}
      title={STATUS_LABEL[status]}
      className={status === 'failed' ? 'text-danger' : undefined}
    />
  );
}

export interface MessageActions {
  onToggleSelect: () => void;
  onReply: () => void;
  onEdit: () => void;
  onCopy: () => void;
  onShare: () => void;
  onForward: () => void;
  onPin: (pin: boolean) => void;
  onSelect: () => void;
  onDelete: () => void;
  onReport: () => void;
  onJumpToReply: () => void;
  /** Phase 4: open a photo or video full screen, save a file, react. */
  onOpenMedia: () => void;
  onSaveFile: () => void;
  onReact: (emoji: string | null) => void;
  /** Phase 5: a tapped #hashtag searches the chat for it. */
  onHashtag: (tag: string) => void;
  /** Channel posts with comments on: opens the post's comments. */
  onComments?: () => void;
  onNotice?: (message: string) => void;
}

/** Web addresses in a message: http(s) links and bare www. addresses. */
const LINK_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"]+/giu;
/** Punctuation that ends a sentence, not the address ("see https://example.com." or "(www.example.com)"). */
const LINK_TRAILING = /[.,!?;:'")\]}،؛؟]+$/u;

/** The address a link opens: only http and https (never javascript: or other schemes); null if it is not one. */
function linkTarget(raw: string): URL | null {
  try {
    const url = new URL(/^www\./i.test(raw) ? `https://${raw}` : raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

type TextPart = string | { kind: 'mention' | 'tag'; value: string } | { kind: 'link'; value: string; href: string; external: boolean };

/** @mentions and #hashtags in a stretch of text without links (Phase 5). */
function mentionParts(text: string, parts: TextPart[]): void {
  // \p{M}: Arabic diacritics (and other combining marks) belong to the word, so "#مَرحبا" is one hashtag.
  const pattern = /(^|[^\p{L}\p{M}\p{N}_@#])([@#][\p{L}\p{M}\p{N}_]{2,64})/gu;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const start = (match.index ?? 0) + match[1]!.length;
    if (start > last) parts.push(text.slice(last, start));
    const token = match[2]!;
    parts.push({ kind: token.startsWith('@') ? 'mention' : 'tag', value: token });
    last = start + token.length;
  }
  if (last < text.length) parts.push(text.slice(last));
}

/** Splits a message into plain text, links, @mentions and #hashtags. */
export function textParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let last = 0;
  for (const match of text.matchAll(LINK_PATTERN)) {
    const start = match.index ?? 0;
    const value = match[0].replace(LINK_TRAILING, '');
    const url = value ? linkTarget(value) : null;
    if (!url) continue;
    if (start > last) mentionParts(text.slice(last, start), parts);
    // Bedo Family's own links (also written www.bedochat.com or http://) open here, at this site's own address; every
    // other site opens outside.
    const here = typeof window === 'undefined' ? null : window.location;
    const own = here !== null && (url.hostname === here.hostname || url.hostname === `www.${here.hostname}`);
    const href = own ? `${here.origin}${url.pathname}${url.search}${url.hash}` : url.href;
    parts.push({ kind: 'link', value, href, external: !own });
    last = start + value.length;
  }
  if (last < text.length) mentionParts(text.slice(last), parts);
  return parts;
}

/**
 * Text with links that open (only the address itself is the link), @mentions highlighted and #hashtags as buttons
 * that search the chat (Phase 5). A link to another site opens in the browser (in the apps: outside the app); a
 * Bedo Family link opens here.
 */
export function RichText({ text, onHashtag }: { text: string; onHashtag: (tag: string) => void }) {
  const parts = textParts(text);
  return (
    <p dir="auto" className="whitespace-pre-wrap break-words">
      {parts.map((part, index) =>
        typeof part === 'string' ? (
          part
        ) : part.kind === 'link' ? (
          <a
            key={index}
            href={part.href}
            {...(part.external ? { target: '_blank', rel: 'noopener noreferrer nofollow' } : {})}
            onClick={(event) => event.stopPropagation()}
            className="break-all text-accent underline underline-offset-2"
          >
            {part.value}
          </a>
        ) : part.kind === 'mention' ? (
          <span key={index} className="font-medium text-accent">
            {part.value}
          </span>
        ) : (
          <button key={index} type="button" onClick={() => onHashtag(part.value)} className="text-accent hover:underline">
            {part.value}
          </button>
        ),
      )}
    </p>
  );
}

/** "Leave a comment", "1 comment", "12 comments". */
export function commentsLabel(count: number): string {
  if (count === 0) return 'Leave a comment';
  return count === 1 ? '1 comment' : `${count} comments`;
}

/**
 * The comment count of a channel post when its channel has comments on, else null. Messages kept on this device from
 * before comments existed have no count at all.
 */
export function commentCountOf(chat: Chat, message: Message): number | null {
  if (chat.type !== 'channel' || !chat.group?.commentsEnabled || message.deleted) return null;
  return typeof message.commentCount === 'number' ? message.commentCount : null;
}

/** Under a channel post with comments on: how many, and opens them. */
function CommentsButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  return (
    <button
      type="button"
      data-testid="comments-button"
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
      className="mt-1 flex w-full items-center gap-2 border-t border-line/60 pt-1.5 text-left text-sm font-medium text-accent hover:underline"
    >
      <Icon name="comment" size={18} />
      <span className="flex-1">{commentsLabel(count)}</span>
      <Icon name="chevron_right" size={18} />
    </button>
  );
}

/** What a reply shows of the message it answers. */
export function replyText(reply: NonNullable<Message['replyTo']>): string {
  if (reply.text) return reply.text;
  return reply.media ? MEDIA_LABEL[reply.media] : 'Deleted message';
}

/** One message: text, reply and forward headers, edited mark, status of one's own messages, actions. */
export function MessageItem({
  message,
  chat,
  mine,
  showAvatar = true,
  pinned,
  selecting,
  selected,
  topic = null,
  ...actions
}: {
  message: Message;
  chat: Chat;
  mine: boolean;
  showAvatar?: boolean;
  pinned: boolean;
  selecting: boolean;
  selected: boolean;
  /** D-63: in a group's All view with topics on, the topic the message is in (null: General or not shown). */
  topic?: { title: string; color: number } | null;
} & MessageActions) {
  const canAct = !message.deleted;
  const canSend = canPost(chat);
  const group = chat.group;
  const canPin = group ? group.permissions.includes('pin_messages') || group.adminRights.includes('pin_messages') : canSend;
  const canReact = canSend || chat.type === 'channel';
  const [picking, setPicking] = useState(false);
  const myReaction = message.reactions.find((reaction) => reaction.mine)?.emoji ?? null;
  const items: MenuItem[] = [
    ...(canAct && canSend ? [{ label: 'Reply', icon: 'reply' as const, onSelect: actions.onReply }] : []),
    // Channel subscribers cannot post, but they react (D-40).
    ...(canAct && canReact ? [{ label: 'React', icon: 'add_reaction' as const, onSelect: () => setPicking(true) }] : []),
    ...(canAct && mine && canSend && message.kind !== 'sticker' && message.kind !== 'poll' ? [{ label: message.kind === 'media' && !message.text ? 'Add caption' : 'Edit', icon: 'edit' as const, onSelect: actions.onEdit }] : []),
    ...(canAct && message.text ? [{ label: 'Copy text', icon: 'content_copy' as const, onSelect: actions.onCopy }] : []),
    ...(canAct && message.attachment ? [{ label: 'Save file', icon: 'download' as const, onSelect: actions.onSaveFile }] : []),
    ...(canAct && message.text ? [{ label: 'Share', icon: 'share' as const, onSelect: actions.onShare }] : []),
    ...(canAct ? [{ label: 'Forward', icon: 'forward' as const, onSelect: actions.onForward }] : []),
    ...(canAct && (canPin || (!group && pinned)) ? [{ label: pinned ? 'Unpin' : 'Pin', icon: pinned ? ('keep_off' as const) : ('keep' as const), onSelect: () => actions.onPin(!pinned) }] : []),
    { label: 'Select', icon: 'check_circle', onSelect: actions.onSelect },
    { label: 'Delete', icon: 'delete', danger: true, onSelect: actions.onDelete },
    // A channel's posts are reported through its admins, not by sender (subscribers do not see who posted).
    ...(!mine && canAct && message.senderId !== chat.id && !(chat.peer?.deleted ?? message.sender?.deleted ?? false) ? [{ label: 'Report', icon: 'flag' as const, danger: true, onSelect: actions.onReport }] : []),
  ];
  // Telegram-like: hold a message (or right-click it) for the same menu.
  const press = useContextMenu('Message actions', items, !selecting);
  const status = mine ? deliveryStatus(message, chat) : null;
  // Phase 15: who sent it, with their picture: the other person in a private chat, the sender in a group. Not for
  // one's own messages, nor channel posts (they come from the channel).
  const author = mine
    ? null
    : chat.type === 'private'
      ? chat.peer
        ? { displayName: chat.peer.displayName, photoUrl: chat.peer.photoUrl }
        : null
      : chat.type === 'group' && message.sender
        ? { displayName: message.sender.displayName, photoUrl: message.sender.photoUrl }
        : null;

  // Phase 16.13: a photo or video fills its bubble edge to edge, as in Telegram: the caption (if any) underneath at the
  // picture's width, and with no caption the time sits on the picture.
  const visual = !message.deleted && (message.attachment?.kind === 'photo' || message.attachment?.kind === 'video') ? message.attachment : null;
  const visualSize = visual ? photoBubbleWidth(visual, Boolean(message.text)) : null;
  const visualAtTop = Boolean(visual) && !(message.sender && !mine) && !message.forwardedFrom && !message.replyTo;
  const commentCount = actions.onComments ? commentCountOf(chat, message) : null;
  const visualAtBottom = Boolean(visual) && !message.text && !message.poll && message.reactions.length === 0 && commentCount === null;
  const radius = 'var(--bedo-radius-bubble)';
  const tail = '6px';

  return (
    <div id={`message-${message.id}`} className={`group flex items-start gap-2 rounded-sm py-0.5 transition-colors ${mine ? 'flex-row-reverse' : ''}`}>
      {author ? (
        <div className="w-[34px] shrink-0 self-end" aria-hidden={showAvatar ? undefined : true}>
          {showAvatar ? (
            <span title={author.displayName} data-testid="sender-avatar">
              <Avatar name={author.displayName} photoUrl={author.photoUrl} size={34} />
            </span>
          ) : null}
        </div>
      ) : null}
      {selecting ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label="Select message"
          onClick={actions.onToggleSelect}
          className="mt-2 grid size-6 shrink-0 place-items-center text-accent"
        >
          <Icon name={selected ? 'check_circle' : 'radio_button_unchecked'} size={22} />
        </button>
      ) : null}
      {press.menu}
      <div
        {...press.bind}
        data-testid="message-bubble"
        className={`bedo-press relative max-w-[min(78%,560px)] ${message.mentionsMe && !message.deleted ? 'ring-2 ring-accent/60 ' : ''}${message.sticker && !message.deleted ? 'bg-transparent px-0' : `bedo-bubble ${mine ? 'bedo-bubble-out' : 'bedo-bubble-in'} px-3`} py-1.5 ${message.deleted ? 'italic opacity-75' : ''}`}
        onClick={selecting ? actions.onToggleSelect : undefined}
        style={visualSize ? { width: visualSize } : undefined}
      >
        {picking ? (
          <ReactionPicker
            current={myReaction}
            onPick={(emoji) => {
              setPicking(false);
              actions.onReact(emoji);
            }}
            onClose={() => setPicking(false)}
          />
        ) : null}
        {message.sender && !mine && !message.deleted ? <p className="text-[13px] font-semibold text-accent">{message.sender.displayName}</p> : null}
        {message.mentionsMe && !message.deleted ? <span className="sr-only">Mentions you</span> : null}
        {topic ? (
          <p className="flex items-center gap-1 text-xs text-ink-secondary">
            <TopicDot color={topic.color} size={8} />
            <span className="truncate">{topic.title}</span>
          </p>
        ) : null}
        {message.forwardedFrom ? (
          <p className="flex items-center gap-1 text-xs text-accent">
            <Icon name="forward" size={14} />
            Forwarded from {message.forwardedFrom.displayName}
          </p>
        ) : null}
        {message.replyTo ? (
          <button type="button" onClick={actions.onJumpToReply} className="mb-1 mt-0.5 block w-full rounded-[6px] border-l-[3px] border-accent bg-accent/10 py-1 pl-2 pr-2 text-left">
            <span className="block text-xs font-semibold text-accent">{message.replyTo.senderId === message.senderId ? 'Reply' : 'In reply to'}</span>
            <span className="block truncate text-xs opacity-80">{replyText(message.replyTo)}</span>
          </button>
        ) : null}
        {visual ? (
          <div
            className={`-mx-3 overflow-hidden ${visualAtTop ? '-mt-1.5' : 'mt-1'} ${visualAtBottom ? '-mb-1.5' : 'mb-1'}`}
            style={{
              borderTopLeftRadius: visualAtTop ? radius : 0,
              borderTopRightRadius: visualAtTop ? radius : 0,
              borderBottomLeftRadius: visualAtBottom ? (mine ? radius : tail) : 0,
              borderBottomRightRadius: visualAtBottom ? (mine ? tail : radius) : 0,
            }}
          >
            <AttachmentView message={message} attachment={visual} onOpen={actions.onOpenMedia} fill />
          </div>
        ) : !message.deleted && message.attachment ? (
          <div className="my-1">
            <AttachmentView message={message} attachment={message.attachment} onOpen={actions.onOpenMedia} />
          </div>
        ) : null}
        {!message.deleted && message.sticker ? <StickerView sticker={message.sticker} /> : null}
        {!message.deleted && message.poll ? (
          <PollView message={message} poll={message.poll} mine={mine} canManage={Boolean(group?.adminRights.includes('delete_messages'))} onNotice={actions.onNotice ?? (() => undefined)} />
        ) : null}
        {message.deleted ? (
          <p className="whitespace-pre-wrap break-words">This message was deleted.</p>
        ) : message.text ? (
          <RichText text={message.text} onHashtag={actions.onHashtag} />
        ) : null}
        <ReactionChips reactions={message.reactions} disabled={!canReact} onToggle={(emoji, isMine) => actions.onReact(isMine ? null : emoji)} />
        <p
          className={
            visualAtBottom
              ? 'pointer-events-none absolute bottom-1.5 right-1.5 flex items-center gap-1 rounded-full bg-scrim/55 px-1.5 py-px text-[11px] text-white'
              : `mt-0.5 flex items-center justify-end gap-1 text-[11px] ${mine ? 'opacity-70' : 'text-ink-secondary'}`
          }
        >
          {pinned ? <Icon name="keep" size={12} title="Pinned" /> : null}
          {message.editedAt && !message.deleted ? <span>edited</span> : null}
          <time dateTime={message.createdAt}>{timeOf(message.createdAt)}</time>
          {status ? <StatusMark status={status} /> : null}
        </p>
        {commentCount !== null && actions.onComments && !selecting ? <CommentsButton count={commentCount} onOpen={actions.onComments} /> : null}
      </div>
      {selecting ? null : (
        <div className={`flex items-center self-center opacity-40 focus-within:opacity-100 md:opacity-0 md:group-hover:opacity-100 ${mine ? 'flex-row-reverse' : ''}`}>
          <ActionMenu label="Message actions" items={items} align={mine ? 'right' : 'left'} />
          {canAct && canReact ? (
            <button type="button" aria-label="React" onClick={() => setPicking(true)} className="hidden size-8 place-items-center rounded-full text-ink-secondary hover:bg-surface md:grid">
              <Icon name="add_reaction" size={18} />
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** A photo bubble's width: the picture's (at most 320px, see displaySize in media.tsx), a little wider for a caption. */
function photoBubbleWidth(attachment: { width: number | null; height: number | null }, caption: boolean): number {
  const max = 320;
  const width = attachment.width ?? max;
  const height = attachment.height ?? Math.round(max * 0.75);
  const shown = Math.max(120, Math.round(width * Math.min(max / width, max / height, 1)));
  return caption ? Math.max(shown, 240) : shown;
}

/** A message stored on this device and not yet acknowledged (sending), or refused (failed, with retry). */
export function PendingItem({ item, onRetry, onDiscard }: { item: PendingMessage; onRetry: () => void; onDiscard: () => void }) {
  return (
    <div className="flex flex-row-reverse items-start gap-2 py-0.5">
      <div className="bedo-bubble bedo-bubble-out max-w-[min(78%,560px)] px-3 py-1.5">
        <p dir="auto" className="whitespace-pre-wrap break-words">{item.text}</p>
        <p className="mt-0.5 flex items-center justify-end gap-1 text-[11px] opacity-70">
          <time dateTime={item.createdAt}>{timeOf(item.createdAt)}</time>
          <StatusMark status={item.status === 'failed' ? 'failed' : 'sending'} />
        </p>
        {item.status === 'failed' ? (
          <div className="mt-1 flex flex-wrap items-center justify-end gap-2 text-xs">
            <span className="text-danger">{item.error ?? (item.waitsFor === 'server' ? 'Not sent yet. Trying again soon.' : 'Not sent. Will retry when you are back online.')}</span>
            <button type="button" onClick={onRetry} className="flex items-center gap-1 text-accent">
              <Icon name="refresh" size={14} />
              Retry
            </button>
            <button type="button" onClick={onDiscard} className="flex items-center gap-1 text-ink-secondary">
              <Icon name="delete" size={14} />
              Remove
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
