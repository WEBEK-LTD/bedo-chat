import { z } from 'zod';

/**
 * D-72: complete copies of the database, photos and files on the owner's own server, asked for and followed on the page
 * "Server copies" of the Admin Dashboard (Super Admin). The server (deploy/server/bedo-copy) always calls the site and
 * the site never calls it: every minute it asks whether a copy is wanted, and while it takes one it says how far it is.
 */
export const SERVER_COPY_RULES = {
  /** The one-time code for connecting a server works this long. */
  codeMinutes: 15,
  /** Wrong codes accepted from one address in that time. */
  codeAttempts: 10,
  /** Copies asked for in the dashboard within 24 hours: each one reads the whole database, and that traffic is limited. */
  perDay: 6,
  /** Files in one request for links, and how long the links work. */
  filesPerRequest: 100,
  linkMinutes: 10,
  /** The connected server calls every minute; after this long without a call the dashboard says so. */
  silentAfterMinutes: 5,
  /** D-76: how long the server's question for the site's keys waits for a yes, and the sealed keys for the server. */
  keysMinutes: 15,
  sealedKeysMinutes: 5,
} as const;

/** Header with the connected server's token. */
export const COPY_SERVER_HEADER = 'x-bedo-copies';

export const SERVER_COPY_STATES = ['waiting', 'running', 'complete', 'failed'] as const;
export type ServerCopyState = (typeof SERVER_COPY_STATES)[number];
export const SERVER_COPY_STEPS = ['reading', 'writing', 'comparing', 'files'] as const;
export type ServerCopyStep = (typeof SERVER_COPY_STEPS)[number];

const timestamp = z.string();
const count = z.number().int().nonnegative();

// ------------------------------------------------------------------------------------- the Admin Dashboard

export const adminServerCopySchema = z.object({
  id: z.string(),
  /** waiting: asked for, the server has not begun; complete: the same as the live database, value for value. */
  state: z.enum(SERVER_COPY_STATES),
  /** The admin who asked for it; null: the nightly copy, or one started on the server itself. */
  requestedBy: z.string().nullable(),
  requestedAt: timestamp,
  startedAt: timestamp.nullable(),
  finishedAt: timestamp.nullable(),
  step: z.enum(SERVER_COPY_STEPS).nullable(),
  /** What is in the copy (null until it is complete). */
  tables: count.nullable(),
  rows: count.nullable(),
  users: count.nullable(),
  chats: count.nullable(),
  messages: count.nullable(),
  /** Photos and files kept with it; null: only the database was copied. */
  files: count.nullable(),
  fileBytes: count.nullable(),
  /** Photos and files that could not be fetched (tried again with the next copy). */
  missingFiles: count.nullable(),
  seconds: count.nullable(),
  reason: z.string().nullable(),
});
export type AdminServerCopy = z.infer<typeof adminServerCopySchema>;

/** D-76: the connected server asks for the site's keys, so that the site can run there. */
export const adminServerKeysRequestSchema = z.object({
  /** waiting: for a Super Admin's yes; sealed: the keys are ready for the server; taken: it has them. */
  state: z.enum(['waiting', 'sealed', 'taken', 'refused']),
  /** The same code stands in the window on the server. */
  code: z.string(),
  askedAt: timestamp,
  expiresAt: timestamp,
});

export const adminServerCopiesSchema = z.object({
  /** The connected server; null: none yet. `answering` is false when it has not called for some minutes. */
  server: z.object({ name: z.string(), connectedAt: timestamp, connectedBy: z.string().nullable(), lastSeenAt: timestamp, answering: z.boolean() }).nullable(),
  /** D-76: the site itself runs on the owner's server. False: on Netlify and Supabase, and the server only has copies. */
  siteIsHere: z.boolean(),
  /** What the live site holds right now, counted as the copies are. The files are null when their number is not known. */
  live: z.object({ users: count, chats: count, messages: count, files: count.nullable(), fileBytes: count.nullable() }),
  /** The copy that is waiting or being taken. */
  current: adminServerCopySchema.nullable(),
  /** The newest complete copy on the connected server; without a server, the newest one that was taken. */
  newest: adminServerCopySchema.nullable(),
  /**
   * The last copies that ended, the newest first. `onServer`: the connected server told of it, so it is there. The others
   * are of a server that was connected before. (Once it is connected a server tells within a minute which copies it has.)
   */
  copies: z.array(adminServerCopySchema.extend({ onServer: z.boolean() })),
  /** Null: the server does not ask for the site's keys. */
  keys: adminServerKeysRequestSchema.nullable(),
});
export type AdminServerCopies = z.infer<typeof adminServerCopiesSchema>;

/** The yes to the server's question for the keys: the code that both show, and a new code of the authenticator app. */
export const adminServerKeysBodySchema = z.object({
  code: z.string().trim().min(1).max(64),
  totpCode: z.string().regex(/^\d{6}$/, 'must be 6 digits'),
});

/** Shown once: only its hash is stored. */
export const adminServerCopyCodeSchema = z.object({ code: z.string(), expiresAt: timestamp });
export type AdminServerCopyCode = z.infer<typeof adminServerCopyCodeSchema>;

// ------------------------------------------------------------------------------------- the owner's server

export const copyServerConnectBodySchema = z.object({
  code: z.string().trim().min(1).max(64),
  /** The name the server has for itself, shown in the dashboard. */
  server: z.string().trim().min(1).max(200),
});
export const copyServerConnectResponseSchema = z.object({ token: z.string() });

export const copyServerNextResponseSchema = z.object({ wanted: z.boolean() });

/** The server's name for one copy: when it began there, in UTC (20261224_015907). */
export const copyAttemptSchema = z.string().regex(/^\d{4}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])_([01]\d|2[0-3])[0-5]\d[0-5]\d$/);

export const copyServerReportBodySchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('running'), attempt: copyAttemptSchema, step: z.enum(SERVER_COPY_STEPS) }),
  z.object({
    state: z.literal('complete'),
    attempt: copyAttemptSchema,
    finishedAt: z.iso.datetime(),
    seconds: count,
    tables: count,
    rows: count,
    users: count,
    chats: count,
    messages: count,
    /** Null: the photos and files were left out (copies from before D-72, or no links could be had). */
    files: count.nullable(),
    fileBytes: count.nullable(),
    missingFiles: count.nullable(),
  }),
  z.object({ state: z.literal('failed'), attempt: copyAttemptSchema, finishedAt: z.iso.datetime(), seconds: count, reason: z.string().trim().min(1).max(500) }),
]);
export type CopyServerReport = z.infer<typeof copyServerReportBodySchema>;

export const copyServerFilesBodySchema = z.object({
  files: z
    .array(z.object({ bucket: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/), name: z.string().min(1).max(1024) }))
    .min(1)
    .max(SERVER_COPY_RULES.filesPerRequest),
});
/** One link for each file, in the order asked for; null: the file is not there any more. */
export const copyServerFilesResponseSchema = z.object({ links: z.array(z.string().nullable()) });

/**
 * D-76: the server asks for the site's keys, with a public key that exists only while it waits (packages/server-crypto).
 * It asks again and again with the same one until there is an answer.
 */
export const copyServerKeysBodySchema = z.object({ publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export const copyServerKeysResponseSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('waiting'), expiresAt: timestamp }),
  z.object({ state: z.literal('refused') }),
  /** The keys as JSON (name: text), sealed for that public key. */
  z.object({ state: z.literal('sealed'), keys: z.string() }),
]);
export type CopyServerKeys = z.infer<typeof copyServerKeysResponseSchema>;
/** What they are sealed for. */
export const SERVER_KEYS_PURPOSE = 'bedo site keys for the server v1';
