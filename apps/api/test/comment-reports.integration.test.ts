import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { defaultMigrationsDir } from '@bedo/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CommentReportsSchemaService } from '../src/groups/comment-reports-schema.service.js';
import { adminClient, createTestAdmin, type TestAdmin } from './admin-helpers.js';
import { FakeMediaStorage, type IntegrationEnv, query, setupIntegrationEnv, startApp } from './integration-env.js';
import { client, createUser, resetMessageLimit, type TestUser } from './messaging-helpers.js';

const enabled = Boolean(process.env.TEST_DATABASE_URL);
/** The update this feature needs (D-65). */
const COMMENT_REPORTS_VERSION = '20261212120000';
const COMMENT_REPORTS_MIGRATION = '20261212120000_comment_reports.sql';
/** The live database until the owner runs update 20261212120000. */
const BEFORE_COMMENT_REPORTS = '20261115130000';
/**
 * The suites can all be run against an older database (BEDO_TEST_MIGRATE_THROUGH, BEDO_TEST_WITHOUT_CHANNEL_COMMENTS);
 * the first suite here needs the update, so it then steps aside (the second one covers that case).
 */
const updateMissing =
  process.env.BEDO_TEST_WITHOUT_CHANNEL_COMMENTS === '1' || (process.env.BEDO_TEST_MIGRATE_THROUGH !== undefined && process.env.BEDO_TEST_MIGRATE_THROUGH < COMMENT_REPORTS_VERSION);

type Api = ReturnType<typeof client>;
type Dashboard = Awaited<ReturnType<typeof adminClient>>;

interface Harness {
  ctx: IntegrationEnv;
  app: NestFastifyApplication;
  api: (user: TestUser) => Api;
  newUser: (name: string) => Promise<TestUser>;
  newChannel: (owner: TestUser, title: string, members: TestUser[]) => Promise<string>;
  resetLimits: () => Promise<void>;
}

async function harness(options: { migrateThrough?: string } = {}): Promise<Harness> {
  const ctx = await setupIntegrationEnv({}, options);
  const app = await startApp(ctx.env, undefined, { storage: new FakeMediaStorage() });
  const users: TestUser[] = [];
  const api = (user: TestUser) => client(app, user);
  return {
    ctx,
    app,
    api,
    async newUser(name) {
      const user = await createUser(ctx, app, name);
      users.push(user);
      return user;
    },
    async newChannel(owner, title, members) {
      await query(ctx.ownerUrl, `insert into app.user_permissions (user_id, create_channels) values ($1, true) on conflict (user_id) do update set create_channels = true`, [owner.id]);
      const created = await api(owner).post('/v1/channels', { title, isPublic: true });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      for (const member of members) expect((await api(member).post(`/v1/channels/${created.body.id}/join`)).status).toBe(200);
      return created.body.id as string;
    },
    async resetLimits() {
      for (const user of users) {
        await resetMessageLimit(ctx, user.id);
        await query(ctx.ownerUrl, 'delete from app.rate_counters where key like $1', [`rl:%:${user.id}`]);
      }
    },
  };
}

interface ReportView {
  id: string;
  chat: { id: string; type: string; title: string | null } | null;
  message: unknown;
  comment: {
    id: string;
    reportedText: string | null;
    currentText: string | null;
    deleted: boolean;
    removedByAdmin: boolean;
    post: { id: string; text: string | null; deleted: boolean };
  } | null;
  decision: { decision: string } | null;
}

describe.runIf(enabled && !updateMissing)('D-65 reporting comments on channel posts (real Postgres, runtime role)', () => {
  let h: Harness;
  let owner: TestUser;
  let author: TestUser;
  let reader: TestUser;
  let outsider: TestUser;
  let moderatorAccount: TestAdmin;
  let moderator: Dashboard;
  let superAdmin: Dashboard;
  let api: (user: TestUser) => Api;

  beforeAll(async () => {
    h = await harness();
    api = h.api;
    owner = await h.newUser('Rhea Owner');
    author = await h.newUser('Abel Author');
    reader = await h.newUser('Rosa Reporter');
    outsider = await h.newUser('Otis Outsider');
    moderatorAccount = await createTestAdmin(h.ctx, h.app, 'moderator');
    moderator = await adminClient(h.app, moderatorAccount);
    superAdmin = await adminClient(h.app, await createTestAdmin(h.ctx, h.app, 'super_admin'));
  });

  afterAll(async () => {
    await h?.app.close();
    await h?.ctx.teardown();
  });

  beforeEach(async () => {
    await h.resetLimits();
  });

  /** A channel with the author and the reader subscribed, comments on, one post and one comment of each. */
  async function setup(title: string) {
    const channelId = await h.newChannel(owner, title, [author, reader]);
    expect((await api(owner).put(`/v1/channels/${channelId}/comments`, { enabled: true })).status).toBe(200);
    const post = await api(owner).send(channelId, `Post of ${title}`);
    expect(post.status).toBe(200);
    const postId = post.body.id as string;
    const bad = await api(author).post(`/v1/messages/${postId}/comments`, { clientId: randomUUID(), text: 'A rude comment' });
    expect(bad.status, JSON.stringify(bad.body)).toBe(200);
    const own = await api(reader).post(`/v1/messages/${postId}/comments`, { clientId: randomUUID(), text: 'My own comment' });
    expect(own.status).toBe(200);
    return { channelId, postId, commentId: bad.body.id as string, ownCommentId: own.body.id as string };
  }

  const report = (user: TestUser, body: Record<string, unknown>) => api(user).post('/v1/reports', { reason: 'harassment', ...body });
  const findReport = async (admin: Dashboard, commentId: string, status: 'open' | 'decided' = 'open') =>
    ((await admin.get(`/v1/admin/reports?status=${status}`)).body.reports as ReportView[]).find((item) => item.comment?.id === commentId);

  it('reports someone else’s comment, with its channel and text, and refuses what may not be reported', async () => {
    const { channelId, postId, commentId, ownCommentId } = await setup('Reporting');
    const sent = await report(reader, { userId: author.id, commentId, details: 'Insulting' });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const stored = await query(h.ctx.ownerUrl, 'select reporter_id, reported_user_id, conversation_id, message_id, comment_id, reason, details, message_text from app.reports where comment_id = $1', [commentId]);
    expect(stored.rows).toEqual([
      { reporter_id: reader.id, reported_user_id: author.id, conversation_id: channelId, message_id: null, comment_id: commentId, reason: 'harassment', details: 'Insulting', message_text: 'A rude comment' },
    ]);

    // One's own comment, the wrong person, someone outside the channel, a comment that does not exist, both a message
    // and a comment.
    expect((await report(reader, { userId: reader.id, commentId: ownCommentId })).status).toBe(400);
    expect((await report(reader, { userId: author.id, commentId: ownCommentId })).status).toBe(400);
    expect((await report(reader, { userId: owner.id, commentId })).status).toBe(404);
    expect((await report(outsider, { userId: author.id, commentId })).status).toBe(404);
    expect((await report(reader, { userId: author.id, commentId: randomUUID() })).status).toBe(404);
    expect((await report(reader, { userId: author.id, commentId, messageId: postId })).status).toBe(400);
    expect((await report(reader, { userId: author.id, commentId: 'not-an-id' })).status).toBe(400);

    // Allowed while comments are turned off: the comment is still there.
    expect((await api(owner).put(`/v1/channels/${channelId}/comments`, { enabled: false })).status).toBe(200);
    expect((await report(reader, { userId: author.id, commentId, reason: 'spam' })).status).toBe(200);
    expect((await api(owner).put(`/v1/channels/${channelId}/comments`, { enabled: true })).status).toBe(200);

    // Not a deleted comment.
    const gone = await api(author).post(`/v1/messages/${postId}/comments`, { clientId: randomUUID(), text: 'Deleted soon' });
    expect((await api(author).del(`/v1/comments/${gone.body.id}`)).status).toBe(200);
    expect((await report(reader, { userId: author.id, commentId: gone.body.id })).status).toBe(404);
    // Not after leaving the channel.
    expect((await api(reader).post(`/v1/groups/${channelId}/leave`)).status).toBe(200);
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(404);
    // Not under a deleted post.
    expect((await api(reader).post(`/v1/channels/${channelId}/join`)).status).toBe(200);
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(200);
    expect((await api(owner).post('/v1/messages/delete', { chatId: channelId, messageIds: [postId], scope: 'both' })).status).toBe(200);
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(404);
    expect(await query(h.ctx.ownerUrl, 'select count(*)::int as n from app.reports where comment_id = $1', [commentId]).then((result) => result.rows[0]!.n)).toBe(3);

    // Message reports work as before.
    const dm = await api(reader).openChat(author);
    const message = await api(author).send(dm.id, 'A direct message');
    expect((await report(reader, { userId: author.id, messageId: message.body.id })).status).toBe(200);
  });

  it('shows comment reports in the Admin Dashboard; a moderator removes the comment for everyone, kept in the history', async () => {
    const { channelId, postId, commentId, ownCommentId } = await setup('Removal');
    const reply = await api(owner).post(`/v1/messages/${postId}/comments`, { clientId: randomUUID(), text: 'Please be kind', replyToId: commentId });
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(200);
    expect((await report(owner, { userId: author.id, commentId, reason: 'other' })).status).toBe(200);
    // Edited after the report: the dashboard shows both texts.
    expect((await api(author).patch(`/v1/comments/${commentId}`, { text: 'A rude comment, edited' })).status).toBe(200);

    const open = await moderator.get('/v1/admin/reports');
    expect(open.status).toBe(200);
    const views = (open.body.reports as ReportView[]).filter((item) => item.comment?.id === commentId);
    expect(views).toHaveLength(2);
    const view = views.find((item) => (item as unknown as { reporter: { id: string } }).reporter.id === reader.id)!;
    expect(view).toMatchObject({
      chat: { id: channelId, type: 'channel', title: 'Removal' },
      message: null,
      comment: {
        id: commentId,
        reportedText: 'A rude comment',
        currentText: 'A rude comment, edited',
        deleted: false,
        removedByAdmin: false,
        post: { id: postId, text: 'Post of Removal', kind: 'text', deleted: false },
      },
      reportedUser: { id: author.id },
      decision: null,
    });
    // O-18: only the reported comment, never the other comments under the post.
    expect(JSON.stringify(open.body)).not.toContain('My own comment');
    expect(JSON.stringify(open.body)).not.toContain('Please be kind');
    // Message reports keep comment: null.
    expect((open.body.reports as ReportView[]).filter((item) => item.message !== null).every((item) => item.comment === null)).toBe(true);

    const decided = await moderator.post(`/v1/admin/reports/${view.id}/decision`, { decision: 'message_removed', note: 'Removed after review' });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(decided.body).toMatchObject({ comment: { id: commentId, deleted: true, removedByAdmin: true, currentText: null, reportedText: 'A rude comment' }, decision: { decision: 'message_removed', note: 'Removed after review' } });
    expect((await moderator.post(`/v1/admin/reports/${view.id}/decision`, { decision: 'dismissed' })).status).toBe(409);

    // Removed for everyone: gone from the list and the count, a reply to it says it was deleted.
    const listed = await api(reader).get(`/v1/messages/${postId}/comments`);
    expect(listed.body.comments.map((item: { id: string }) => item.id)).toEqual([ownCommentId, reply.body.id]);
    expect(listed.body.count).toBe(2);
    expect(listed.body.comments[1].replyTo).toEqual({ id: commentId, authorName: 'Abel Author', text: null });
    expect((await api(author).patch(`/v1/comments/${commentId}`, { text: 'again' })).status).toBe(404);
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(404);

    // The row stays, as removed by that admin; the history keeps the text with the admin as the actor (D-17).
    const row = (await query(h.ctx.ownerUrl, 'select text, deleted_at is not null as deleted, deleted_by, removed_by_admin from app.channel_comments where id = $1', [commentId])).rows[0];
    expect(row).toEqual({ text: null, deleted: true, deleted_by: null, removed_by_admin: moderatorAccount.id });
    const history = await query(h.ctx.ownerUrl, 'select action, previous_text, new_text, actor_type, actor_id, session_id from audit.channel_comment_revisions where comment_id = $1 order by id', [commentId]);
    expect(history.rows).toEqual([
      { action: 'edited', previous_text: 'A rude comment', new_text: 'A rude comment, edited', actor_type: 'user', actor_id: author.id, session_id: author.sessionId },
      { action: 'deleted', previous_text: 'A rude comment, edited', new_text: null, actor_type: 'admin', actor_id: moderatorAccount.id, session_id: null },
    ]);
    const log = await query(h.ctx.ownerUrl, `select action from app.audit_log where target_id = $1`, [view.id]);
    expect(log.rows).toEqual([{ action: 'report.message_removed' }]);

    // The second report about the same comment: removing again changes nothing; the decision is kept.
    const second = views.find((item) => item.id !== view.id)!;
    const again = await superAdmin.post(`/v1/admin/reports/${second.id}/decision`, { decision: 'message_removed' });
    expect(again.status).toBe(200);
    expect(again.body.comment).toMatchObject({ deleted: true, removedByAdmin: true });
    expect(await query(h.ctx.ownerUrl, 'select count(*)::int as n from audit.channel_comment_revisions where comment_id = $1', [commentId]).then((result) => result.rows[0]!.n)).toBe(2);
    expect((await findReport(moderator, commentId, 'decided'))?.decision?.decision).toBe('message_removed');

    // The database itself: an admin removal needs its admin revision in the same transaction, and names one remover.
    await expect(
      query(h.ctx.runtimeUrl, `update app.channel_comments set text = null, deleted_at = now(), removed_by_admin = $1 where id = $2`, [moderatorAccount.id, ownCommentId]),
    ).rejects.toThrow(/audit record/);
    await expect(
      query(
        h.ctx.runtimeUrl,
        `with r as (insert into audit.channel_comment_revisions (comment_id, conversation_id, post_message_id, author_id, action, previous_text, actor_type, actor_id)
                    values ($2, $3, $4, $5, 'deleted', 'My own comment', 'user', $5) returning 1)
         update app.channel_comments set text = null, deleted_at = now(), removed_by_admin = $1 where id = $2`,
        [moderatorAccount.id, ownCommentId, channelId, postId, reader.id],
      ),
    ).rejects.toThrow(/admin's audit record/);
    await expect(
      query(h.ctx.runtimeUrl, `update app.channel_comments set text = null, deleted_at = now(), deleted_by = $1, removed_by_admin = $2 where id = $3`, [reader.id, moderatorAccount.id, ownCommentId]),
    ).rejects.toThrow(/channel_comments_deleted_by/);
    await expect(query(h.ctx.runtimeUrl, `update app.channel_comments set removed_by_admin = null where id = $1`, [commentId])).rejects.toThrow(/deleted/);
    await expect(query(h.ctx.runtimeUrl, `update app.reports set comment_id = null where comment_id = $1`, [commentId])).rejects.toThrow(/permission denied/);
    expect((await api(reader).get(`/v1/messages/${postId}/comments`)).body.count).toBe(2);
  });

  it('suspends the author, bans only as a Super Admin, and dismisses, as for messages', async () => {
    const { commentId } = await setup('Suspension');
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(200);
    const view = (await findReport(moderator, commentId))!;
    expect((await moderator.post(`/v1/admin/reports/${view.id}/decision`, { decision: 'user_banned' })).status).toBe(403);
    const suspended = await moderator.post(`/v1/admin/reports/${view.id}/decision`, { decision: 'user_suspended', note: 'Repeated insults' });
    expect(suspended.status, JSON.stringify(suspended.body)).toBe(200);
    expect(suspended.body).toMatchObject({ decision: { decision: 'user_suspended' }, comment: { id: commentId, deleted: false } });
    expect((await superAdmin.get(`/v1/admin/users/${author.id}`)).body.user.status).toBe('suspended');
    // The comment stays; the author is signed out (the access token is refused).
    expect((await api(author).get('/v1/me')).status).toBe(403);
    expect(await query(h.ctx.ownerUrl, 'select text from app.channel_comments where id = $1', [commentId]).then((result) => result.rows[0]!.text)).toBe('A rude comment');

    // Another report about it: dismissed changes nothing; a Super Admin may ban.
    expect((await report(owner, { userId: author.id, commentId, reason: 'spam' })).status).toBe(200);
    const next = (await findReport(moderator, commentId))!;
    expect((await moderator.post(`/v1/admin/reports/${next.id}/decision`, { decision: 'dismissed' })).body.decision.decision).toBe('dismissed');
    expect(await query(h.ctx.ownerUrl, 'select text from app.channel_comments where id = $1', [commentId]).then((result) => result.rows[0]!.text)).toBe('A rude comment');
    expect((await report(reader, { userId: author.id, commentId })).status).toBe(200);
    const last = (await findReport(moderator, commentId))!;
    expect((await superAdmin.post(`/v1/admin/reports/${last.id}/decision`, { decision: 'user_banned' })).status).toBe(200);
    expect((await superAdmin.get(`/v1/admin/users/${author.id}`)).body.user.status).toBe('banned');
  });

  it('counts comment reports towards the daily report limit', async () => {
    const other = await h.newUser('Lena Limit');
    const channelId = await h.newChannel(owner, 'Limit', [other, reader]);
    expect((await api(owner).put(`/v1/channels/${channelId}/comments`, { enabled: true })).status).toBe(200);
    const post = await api(owner).send(channelId, 'Limit post');
    const target = await api(other).post(`/v1/messages/${post.body.id}/comments`, { clientId: randomUUID(), text: 'Reported a lot' });
    for (let i = 0; i < 20; i += 1) {
      expect((await report(reader, { userId: other.id, commentId: target.body.id })).status).toBe(200);
    }
    expect((await report(reader, { userId: other.id, commentId: target.body.id })).status).toBe(429);
    expect((await report(reader, { userId: other.id })).status).toBe(429);
  });
});

describe.runIf(enabled)('D-65 before the comment reports update is run (database through 20261115130000)', () => {
  let h: Harness;
  let owner: TestUser;
  let author: TestUser;
  let reader: TestUser;
  let moderator: Dashboard;
  let api: (user: TestUser) => Api;

  beforeAll(async () => {
    h = await harness({ migrateThrough: BEFORE_COMMENT_REPORTS });
    api = h.api;
    owner = await h.newUser('Pia Owner');
    author = await h.newUser('Paul Author');
    reader = await h.newUser('Pat Reader');
    moderator = await adminClient(h.app, await createTestAdmin(h.ctx, h.app, 'moderator'));
  });

  afterAll(async () => {
    await h?.app.close();
    await h?.ctx.teardown();
  });

  beforeEach(async () => {
    await h.resetLimits();
  });

  it('has neither app.reports.comment_id nor app.channel_comments.removed_by_admin', async () => {
    const found = await query(
      h.ctx.ownerUrl,
      `select (select count(*)::int from information_schema.columns where table_schema = 'app'
                and ((table_name = 'reports' and column_name = 'comment_id') or (table_name = 'channel_comments' and column_name = 'removed_by_admin'))) as columns,
              to_regclass('app.channel_comments') is not null as comments`,
    );
    expect(found.rows[0]).toEqual({ columns: 0, comments: true });
  });

  it('keeps every report, admin and comment endpoint working, and comment reports answer FEATURE_UNAVAILABLE', async () => {
    const channelId = await h.newChannel(owner, 'Old database', [author, reader]);
    // Comments, as with D-62 alone.
    expect((await api(owner).put(`/v1/channels/${channelId}/comments`, { enabled: true })).body.group.commentsEnabled).toBe(true);
    const post = await api(owner).send(channelId, 'An old post');
    const postId = post.body.id as string;
    const comment = await api(author).post(`/v1/messages/${postId}/comments`, { clientId: randomUUID(), text: 'An old comment' });
    expect(comment.status, JSON.stringify(comment.body)).toBe(200);
    const reply = await api(reader).post(`/v1/messages/${postId}/comments`, { clientId: randomUUID(), text: 'A reply', replyToId: comment.body.id });
    expect(reply.status).toBe(200);
    expect((await api(author).patch(`/v1/comments/${comment.body.id}`, { text: 'An old comment, edited' })).status).toBe(200);
    const listed = await api(reader).get(`/v1/messages/${postId}/comments`);
    expect(listed.status).toBe(200);
    expect(listed.body.count).toBe(2);
    expect((await api(reader).del(`/v1/comments/${reply.body.id}`)).status).toBe(200);
    expect((await api(reader).get(`/v1/chats/${channelId}/messages`)).body.messages[0].commentCount).toBe(1);

    // Reporting a comment: not available, and it does not count towards the daily limit.
    for (let i = 0; i < 25; i += 1) {
      const refused = await api(reader).post('/v1/reports', { userId: author.id, commentId: comment.body.id, reason: 'spam' });
      expect(refused.status).toBe(503);
      expect(refused.body.error.code).toBe('FEATURE_UNAVAILABLE');
    }
    expect((await api(reader).post('/v1/reports', { userId: author.id, commentId: comment.body.id, messageId: postId, reason: 'spam' })).status).toBe(400);

    // Reporting users and messages, and the Admin Dashboard's reports, exactly as before.
    expect((await api(reader).post('/v1/reports', { userId: author.id, reason: 'spam' })).status).toBe(200);
    const dm = await api(reader).openChat(author);
    const message = await api(author).send(dm.id, 'A rude message');
    expect((await api(reader).post('/v1/reports', { userId: author.id, messageId: message.body.id, reason: 'harassment', details: 'Rude' })).status).toBe(200);
    const channelPost = await api(owner).send(channelId, 'A reported post');
    expect((await api(reader).post('/v1/reports', { userId: owner.id, messageId: channelPost.body.id, reason: 'other' })).status).toBe(200);
    const open = await moderator.get('/v1/admin/reports');
    expect(open.status).toBe(200);
    const reports = open.body.reports as Array<ReportView & { reportedUser: { id: string } }>;
    expect(reports).toHaveLength(3);
    expect(reports.every((item) => item.comment === null)).toBe(true);
    const messageReport = reports.find((item) => (item.message as { id: string } | null)?.id === message.body.id)!;
    expect(messageReport).toMatchObject({ message: { reportedText: 'A rude message', deleted: false }, chat: { type: 'private' } });
    const removed = await moderator.post(`/v1/admin/reports/${messageReport.id}/decision`, { decision: 'message_removed' });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body).toMatchObject({ message: { deleted: true, removedByAdmin: true }, comment: null, decision: { decision: 'message_removed' } });
    const userReport = reports.find((item) => item.message === null)!;
    expect((await moderator.post(`/v1/admin/reports/${userReport.id}/decision`, { decision: 'message_removed' })).status).toBe(400);
    expect((await moderator.post(`/v1/admin/reports/${userReport.id}/decision`, { decision: 'user_suspended' })).body.decision.decision).toBe('user_suspended');
    const postReport = reports.find((item) => (item.message as { id: string } | null)?.id === channelPost.body.id)!;
    expect((await moderator.post(`/v1/admin/reports/${postReport.id}/decision`, { decision: 'dismissed' })).status).toBe(200);
    expect((await moderator.get('/v1/admin/reports?status=decided')).body.reports).toHaveLength(3);
    expect((await moderator.get('/v1/admin/reports')).body.reports).toHaveLength(0);
    expect((await moderator.get('/v1/admin/stats')).status).toBe(200);
    expect((await moderator.get(`/v1/admin/users/${author.id}`)).body.counts.reportsAgainst).toBe(2);
    // Deleting a comment still works (the constraint as before the update).
    expect((await api(owner).del(`/v1/comments/${comment.body.id}`)).status).toBe(200);
  });

  it('turns comment reports on within a minute of the owner running the update, without a new deploy', async () => {
    // (The author of the previous test was suspended.)
    const later = await h.newUser('Lou Later');
    const channelId = await h.newChannel(owner, 'Updated later', [later, reader]);
    expect((await api(owner).put(`/v1/channels/${channelId}/comments`, { enabled: true })).status).toBe(200);
    const post = await api(owner).send(channelId, 'A later post');
    const comment = await api(later).post(`/v1/messages/${post.body.id}/comments`, { clientId: randomUUID(), text: 'A later comment' });
    expect(comment.status).toBe(200);
    // The owner runs the update (the migration itself, as the update script embeds it).
    await query(h.ctx.ownerUrl, readFileSync(path.join(defaultMigrationsDir(), COMMENT_REPORTS_MIGRATION), 'utf8'));
    // Until this instance looks again (every minute while missing), it stays unavailable and the rest works.
    expect((await api(reader).post('/v1/reports', { userId: later.id, commentId: comment.body.id, reason: 'spam' })).body.error.code).toBe('FEATURE_UNAVAILABLE');
    expect((await moderator.get('/v1/admin/reports')).status).toBe(200);
    // The next look (simulated: the cached answer expires).
    h.app.get(CommentReportsSchemaService).forget();
    expect((await api(reader).post('/v1/reports', { userId: later.id, commentId: comment.body.id, reason: 'spam' })).status).toBe(200);
    const view = ((await moderator.get('/v1/admin/reports')).body.reports as ReportView[]).find((item) => item.comment?.id === comment.body.id)!;
    expect(view.comment).toMatchObject({ reportedText: 'A later comment', currentText: 'A later comment', post: { id: post.body.id } });
    const removed = await moderator.post(`/v1/admin/reports/${view.id}/decision`, { decision: 'message_removed' });
    expect(removed.body.comment).toMatchObject({ deleted: true, removedByAdmin: true });
    expect((await api(reader).get(`/v1/messages/${post.body.id}/comments`)).body.count).toBe(0);
  });
});
