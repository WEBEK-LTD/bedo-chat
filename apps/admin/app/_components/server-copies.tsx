'use client';

import {
  adminAllowServerKeys,
  adminDisconnectCopyServer,
  adminRefuseServerKeys,
  adminRequestServerCopy,
  adminServerCopies,
  type AdminServerCopies,
  adminServerCopyCode,
  type AdminServerCopyCode,
} from '@bedo/api-client';
import { SERVER_COPY_RULES, SERVER_COPY_STEPS, type ServerCopyStep } from '@bedo/contracts';
import { Icon, type IconName } from '@bedo/ui';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { ApiError, errorMessage, formatDateTime } from '../_lib/api';
import { connectLine } from '../_lib/connect-line';
import { SectionTitle, useLoader } from './console-ui';
import { Button, FormError, Notice, TextField } from './ui';

type Copy = NonNullable<AdminServerCopies['newest']>;
type EndedCopy = AdminServerCopies['copies'][number];
type Server = NonNullable<AdminServerCopies['server']>;
type KeysQuestion = NonNullable<AdminServerCopies['keys']>;

/** An answer that takes longer than this is not waited for any more. */
const GIVE_UP_MS = 20_000;

const STEP_LABELS: Record<ServerCopyStep, string> = {
  reading: 'Reading the live database',
  writing: 'Writing it into a new database',
  comparing: 'Comparing every table, value for value',
  files: 'Fetching new photos and files',
};

const number = (value: number | null) => (value === null ? '—' : value.toLocaleString());
const megabytes = (bytes: number) => `${(bytes / 1_048_576).toLocaleString(undefined, { maximumFractionDigits: bytes < 10_485_760 ? 1 : 0 })} MB`;
const plural = (value: number, one: string, many: string) => `${value.toLocaleString()} ${value === 1 ? one : many}`;
const took = (seconds: number) => (seconds < 120 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`);
const isOpen = (copy: Copy | null) => copy?.state === 'waiting' || copy?.state === 'running';
const timeOf = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { timeStyle: 'short' });

/** What went wrong when the keys were to be sent. */
function keysError(error: unknown): string {
  if (error instanceof ApiError && error.code === 'CONFLICT') return 'The server does not ask with this code any more. Compare the code again.';
  return errorMessage(error);
}

/** What went wrong when a copy was asked for. */
function requestError(error: unknown): string {
  if (error instanceof ApiError && error.code === 'CONFLICT') return 'No server is connected. Connect one first.';
  if (error instanceof ApiError && error.code === 'RATE_LIMITED') {
    const hours = Math.max(1, Math.ceil((error.retryAfterSeconds ?? 3600) / 3600));
    return `${SERVER_COPY_RULES.perDay} copies were asked for in the last 24 hours, and the traffic of the live database is limited. The next one can be asked for in ${plural(hours, 'hour', 'hours')}. The nightly copy is taken as always.`;
  }
  return errorMessage(error);
}

function Banner({ tone, icon, title, children }: { tone: 'good' | 'bad' | 'warning' | 'busy' | 'plain'; icon: IconName; title: string; children?: ReactNode }) {
  const styles = {
    good: { box: 'border-success/30 bg-success/10', icon: 'text-success' },
    bad: { box: 'border-danger/25 bg-danger/5', icon: 'text-danger' },
    warning: { box: 'border-[#e8a33d]/40 bg-[#e8a33d]/10', icon: 'text-[#b9741a]' },
    busy: { box: 'border-accent/25 bg-accent-soft/70', icon: 'text-accent' },
    plain: { box: 'border-line bg-surface', icon: 'text-ink-secondary' },
  }[tone];
  return (
    <section aria-label="State of the copies" aria-live="polite" className={`flex items-start gap-3 rounded-md border p-4 shadow-sm ${styles.box}`}>
      <Icon name={icon} size={26} className={`shrink-0 ${styles.icon} ${icon === 'progress_activity' ? 'motion-safe:animate-spin' : ''}`} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <p className="text-lg font-semibold" data-testid="copies-state">
          {title}
        </p>
        <div className="flex flex-col gap-3 text-sm text-ink-secondary">{children}</div>
      </div>
    </section>
  );
}

function Steps({ current }: { current: ServerCopyStep | null }) {
  const at = current === null ? -1 : SERVER_COPY_STEPS.indexOf(current);
  return (
    <ol className="mt-1 flex flex-col gap-2" aria-label="Steps">
      {SERVER_COPY_STEPS.map((step, index) => (
        <li key={step} aria-current={index === at ? 'step' : undefined} className={`flex items-center gap-2 ${index === at ? 'font-semibold text-ink' : ''}`}>
          <Icon
            name={index < at ? 'check_circle' : index === at ? 'progress_activity' : 'radio_button_unchecked'}
            size={20}
            className={`shrink-0 ${index < at ? 'text-success' : index === at ? 'text-accent motion-safe:animate-spin' : ''}`}
          />
          {STEP_LABELS[step]}
        </li>
      ))}
    </ol>
  );
}

/** The one thing to know: is a copy on its way, is the newest one on this server complete, or did the last one fail? */
function State({ data, server }: { data: AdminServerCopies; server: Server }) {
  const { current, newest } = data;
  const last = data.copies.find((copy) => copy.onServer);
  if (current?.state === 'waiting') {
    return server.answering ? (
      <Banner tone="busy" icon="schedule" title="Waiting for the server">
        <p>{server.name} asks the site once a minute, so the copy begins within a minute. It goes on when you close this page.</p>
      </Banner>
    ) : (
      <Banner tone="warning" icon="warning" title="The server is not answering">
        <p>
          {server.name} last called at {formatDateTime(server.lastSeenAt)}. The copy begins by itself when the server is back. To see why it does not call, run
          this on the server: <code className="font-mono text-ink">bedo-copy status</code>
        </p>
      </Banner>
    );
  }
  if (current) {
    return (
      <Banner tone="busy" icon="progress_activity" title="A copy is being taken">
        <p>Everyone can keep using the site: the live database is only read. This goes on when you close this page.</p>
        <Steps current={current.step} />
        {server.answering ? null : <p>The server has not said anything since {formatDateTime(server.lastSeenAt)}.</p>}
      </Banner>
    );
  }
  if (last?.state === 'failed') {
    return (
      <Banner tone="bad" icon="error" title="The last copy was not kept">
        <p>{last.reason}</p>
        <p>
          {newest ? `The earlier copies are as they were; the newest one is of ${formatDateTime(newest.startedAt)}. ` : ''}Nothing was changed on the live site. You can ask for
          another one.
        </p>
      </Banner>
    );
  }
  if (newest) {
    return (
      <Banner tone={newest.missingFiles ? 'warning' : 'good'} icon={newest.missingFiles ? 'warning' : 'check_circle'} title={`Complete copy of ${formatDateTime(newest.startedAt)}`}>
        <p>Every table on {server.name} is the same as in the live database at that moment, value for value.</p>
        {newest.files === null ? <p>Photos and files are not in this copy yet. The next copy fetches them.</p> : null}
        {newest.missingFiles ? <p>{plural(newest.missingFiles, 'photo or file', 'photos and files')} could not be fetched. The next copy tries again.</p> : null}
      </Banner>
    );
  }
  return (
    <Banner tone="plain" icon="schedule" title={`No copy on ${server.name} yet`}>
      <p>Press &quot;Copy now&quot; to take the first one.</p>
      {data.copies.length > 0 ? <p>The copies below are of a server that was connected before. If they are on this one too, it says so within a minute.</p> : null}
    </Banner>
  );
}

function Comparison({ data }: { data: AdminServerCopies }) {
  const { live, newest } = data;
  const rows: Array<{ label: string; icon: IconName; live: number | null; copy: number | null; note?: string }> = [
    { label: 'Accounts', icon: 'group', live: live.users, copy: newest?.users ?? null },
    { label: 'Chats', icon: 'groups', live: live.chats, copy: newest?.chats ?? null },
    { label: 'Messages', icon: 'chat', live: live.messages, copy: newest?.messages ?? null },
    { label: 'Photos and files', icon: 'perm_media', live: live.files, copy: newest?.files ?? null },
  ];
  return (
    <section aria-labelledby="compare-title" className="flex flex-col gap-3">
      <h2 id="compare-title" className="font-semibold">
        Live site and newest copy
      </h2>
      <div className="overflow-x-auto rounded-md border border-line bg-surface shadow-sm">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-left text-ink-secondary">
              <th scope="col" className="p-3 font-medium">
                <span className="sr-only">What</span>
              </th>
              <th scope="col" className="p-3 text-right font-medium">
                Live now
              </th>
              <th scope="col" className="p-3 text-right font-medium">
                Newest copy
              </th>
              <th scope="col" className="p-3 text-right font-medium">
                Difference
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((row) => {
              const more = row.live === null || row.copy === null ? null : row.live - row.copy;
              return (
                <tr key={row.label}>
                  <th scope="row" className="p-3 text-left font-medium">
                    <span className="flex items-center gap-2.5">
                      <Icon name={row.icon} size={20} className="hidden shrink-0 text-ink-secondary sm:block" />
                      {row.label}
                    </span>
                  </th>
                  <td className="p-3 text-right tabular-nums">{number(row.live)}</td>
                  <td className="p-3 text-right tabular-nums">{number(row.copy)}</td>
                  <td className="p-3 text-right tabular-nums text-ink-secondary">{more === null ? '—' : more > 0 ? `+${number(more)}` : number(more)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-ink-secondary">
        Photos and files on the live site: {live.fileBytes === null ? 'not known yet' : megabytes(live.fileBytes)}
        {newest?.fileBytes ? `, in the newest copy: ${megabytes(newest.fileBytes)}` : ''}. People keep writing after a copy, so the live site is always a little ahead.
      </p>
    </section>
  );
}

function LastCopies({ copies }: { copies: EndedCopy[] }) {
  return (
    <section aria-labelledby="last-title" className="flex flex-col gap-3">
      <h2 id="last-title" className="font-semibold">
        Last copies
      </h2>
      {copies.length === 0 ? (
        <p className="text-sm text-ink-secondary">None yet.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line rounded-md border border-line bg-surface text-sm shadow-sm" aria-label="Last copies">
          {copies.map((copy) => (
            <li key={copy.id} className="flex items-start gap-3 p-3">
              <Icon name={copy.state === 'complete' ? 'check_circle' : 'error'} size={20} className={`mt-0.5 shrink-0 ${copy.state === 'complete' ? 'text-success' : 'text-danger'}`} />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {copy.state === 'complete' ? 'Complete' : 'Not kept'} · {formatDateTime(copy.startedAt ?? copy.requestedAt)}
                </p>
                {copy.state === 'complete' ? (
                  <p className="text-ink-secondary">
                    {number(copy.rows)} rows in {number(copy.tables)} tables: {number(copy.users)} accounts, {number(copy.chats)} chats, {number(copy.messages)} messages
                    {copy.files === null ? ', without photos and files' : `, ${plural(copy.files, 'photo or file', 'photos and files')}`}
                    {copy.missingFiles ? ` (${number(copy.missingFiles)} could not be fetched)` : ''}
                  </p>
                ) : (
                  <p className="break-words text-ink-secondary">{copy.reason}</p>
                )}
                <p className="text-xs text-ink-secondary">
                  {copy.requestedBy ? `Asked for by ${copy.requestedBy}` : 'Taken by the server itself'}
                  {copy.seconds === null ? '' : ` · ${took(copy.seconds)}`}
                  {copy.onServer ? '' : ' · on a server that was connected before'}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The one-time code as the line to run on the server, until that server is connected or the time is over. */
function ConnectLine({ code }: { code: AdminServerCopyCode }) {
  const [copied, setCopied] = useState(false);
  const line = connectLine(code.code);
  return (
    <Notice>
      <p>
        Run this line on the server as root (in WHM: Terminal). It brings the server&apos;s programs up to date and connects it. It works once, until{' '}
        {timeOf(code.expiresAt)}.
      </p>
      <div className="mt-3 flex flex-col items-start gap-3">
        <code className="min-w-0 break-all rounded-sm border border-line bg-surface px-3 py-2.5 font-mono text-xs text-ink" data-testid="connect-line">
          {line}
        </code>
        <Button
          variant="secondary"
          onClick={() => {
            navigator.clipboard.writeText(line).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? 'Copied' : 'Copy the line'}
        </Button>
      </div>
      <p className="mt-3 text-ink-secondary">It takes about a minute. This page shows the server as soon as it is connected; the copies that are on it already stay.</p>
    </Notice>
  );
}

function Connection({
  server,
  siteIsHere,
  code,
  busy,
  onConnect,
  onDisconnect,
}: {
  server: Server | null;
  siteIsHere: boolean;
  code: AdminServerCopyCode | null;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const [asking, setAsking] = useState(false);
  return (
    <section aria-labelledby="server-title" className="flex flex-col gap-3 rounded-md border border-line bg-surface p-4 shadow-sm">
      <h2 id="server-title" className="font-semibold">
        Server
      </h2>
      {server ? (
        <div className="flex items-start gap-3 text-sm">
          <Icon name="dns" size={20} className={`mt-0.5 shrink-0 ${server.answering ? 'text-success' : 'text-danger'}`} />
          <div className="min-w-0">
            <p className="break-words font-medium" data-testid="server-name">
              {server.name}
            </p>
            <p className="text-ink-secondary">
              {server.answering ? 'Connected' : 'Not answering'}, last call {formatDateTime(server.lastSeenAt)}
            </p>
            <p data-testid="where-the-site-works">
              {siteIsHere ? (
                <>
                  <strong>The site works on this server.</strong> The old database at Supabase goes on as a reserve, and gets what is new every minute.
                </>
              ) : (
                <>
                  <strong>The site works with the old database at Supabase.</strong> This server has copies of it.
                </>
              )}
            </p>
            <p className="text-xs text-ink-secondary">
              Connected on {formatDateTime(server.connectedAt)}
              {server.connectedBy ? ` with a code of ${server.connectedBy}` : ''}
            </p>
          </div>
        </div>
      ) : (
        <p className="text-sm text-ink-secondary">
          No server is connected yet. A server with the programs of deploy/server calls this site every minute, asks whether a copy is wanted and takes it. The site cannot reach the server, so
          nothing on the server is open to the internet.
        </p>
      )}
      {code ? <ConnectLine code={code} /> : null}
      {asking && server ? (
        <Notice tone="warning">
          <p>The server can no longer ask for copies or fetch photos and files. Its nightly copy of the database goes on, and every copy on it stays.</p>
          <div className="mt-3 flex gap-2">
            <Button
              variant="danger"
              busy={busy}
              onClick={() => {
                setAsking(false);
                onDisconnect();
              }}
            >
              Disconnect
            </Button>
            <Button variant="secondary" onClick={() => setAsking(false)}>
              Cancel
            </Button>
          </div>
        </Notice>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button variant={server ? 'secondary' : 'primary'} busy={busy} onClick={onConnect}>
            {code ? 'Make a new line' : server ? 'Connect another server' : 'Connect a server'}
          </Button>
          {server ? (
            <Button variant="secondary" disabled={busy} onClick={() => setAsking(true)}>
              Disconnect
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}

/**
 * D-76: the server asks for the site's keys, and somebody waits in front of it. Both show the same code, so that nobody
 * says yes to another one; the authenticator code makes sure that it is the Super Admin who says it.
 */
function Keys({ server, question, busy, onAllow, onRefuse }: { server: Server; question: KeysQuestion; busy: boolean; onAllow: (totpCode: string) => void; onRefuse: () => void }) {
  const [totpCode, setTotpCode] = useState('');
  function send(event: FormEvent) {
    event.preventDefault();
    onAllow(totpCode);
    setTotpCode('');
  }
  const titles: Record<KeysQuestion['state'], string> = {
    waiting: `${server.name} asks for the site's keys`,
    sealed: `The keys are on their way to ${server.name}`,
    taken: `${server.name} has the site's keys`,
    refused: 'The server did not get the keys',
  };
  return (
    <section aria-labelledby="keys-title" className="flex flex-col gap-3 rounded-md border border-accent/25 bg-accent-soft/70 p-4 text-sm shadow-sm">
      <div className="flex items-center gap-3" aria-live="polite">
        <Icon name="key" size={26} className="shrink-0 text-accent" />
        <h2 id="keys-title" className="min-w-0 break-words text-lg font-semibold">
          {titles[question.state]}
        </h2>
      </div>
      {question.state === 'waiting' ? (
        <form className="flex flex-col items-start gap-4" onSubmit={send} noValidate>
          <p>
            With them the site can run on this server: they open what is encrypted in the database and send the sign-in codes and notifications. Whoever has them can do everything that the
            site does, so send them only if <strong>you have just started this on the server yourself</strong> and its window shows this code too:
          </p>
          <p className="rounded-sm border border-line bg-surface px-3 py-2.5 font-mono text-lg font-semibold tracking-wide" data-testid="keys-code">
            {question.code}
          </p>
          <TextField
            id="keys-totp"
            label="Authenticator code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={totpCode}
            onChange={(event) => setTotpCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" busy={busy} disabled={totpCode.length !== 6}>
              Send the keys
            </Button>
            <Button variant="secondary" disabled={busy} onClick={onRefuse}>
              Refuse
            </Button>
          </div>
          <p className="text-ink-secondary">They are encrypted for this server alone, so nobody can read them on the way. The question waits until {timeOf(question.expiresAt)}.</p>
        </form>
      ) : null}
      {question.state === 'sealed' ? <p>The server fetches them within a few seconds.</p> : null}
      {question.state === 'taken' ? <p>It goes on by itself in the window on the server.</p> : null}
      {question.state === 'refused' ? <p>Nothing was sent. If you want to send them after all, start it on the server again.</p> : null}
    </section>
  );
}

/**
 * D-72: complete copies of the database, photos and files on the owner's own server: a button that asks for one, how it
 * goes, and the numbers of the live site and of the newest copy side by side. The live site is only ever read.
 */
export function ServerCopies({ onSessionError }: { onSessionError: (error: unknown) => void }) {
  const [updateMissing, setUpdateMissing] = useState(false);
  /** When the newest request began, while its answer is on its way. */
  const asked = useRef<number | null>(null);
  const { data, setData, error, reload } = useLoader(
    () => {
      const now = Date.now();
      asked.current = now;
      return adminServerCopies()
        .catch((caught: unknown) => {
          setUpdateMissing(caught instanceof ApiError && caught.code === 'FEATURE_UNAVAILABLE');
          throw caught;
        })
        .finally(() => {
          if (asked.current === now) asked.current = null;
        });
    },
    onSessionError,
    [],
  );
  const [code, setCode] = useState<AdminServerCopyCode | null>(null);
  const [connectedBefore, setConnectedBefore] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const waiting = code !== null || isOpen(data?.current ?? null) || data?.keys?.state === 'waiting' || data?.keys?.state === 'sealed';
  // Every few seconds while something is on its way, else twice a minute; not while the page is in the background. Asking
  // again drops the answer that is on its way, so on a slow connection that one is waited for.
  useEffect(() => {
    const timer = setInterval(
      () => {
        const answerIsComing = asked.current !== null && Date.now() - asked.current < GIVE_UP_MS;
        if (document.visibilityState === 'visible' && !answerIsComing) reload();
      },
      waiting ? 3_000 : 30_000,
    );
    return () => clearInterval(timer);
  }, [waiting]);

  // The line is of no use any more once a server was connected with it, or when its time is over.
  const connectedAt = data?.server?.connectedAt ?? null;
  useEffect(() => {
    if (code && connectedAt !== connectedBefore) setCode(null);
  }, [code, connectedAt, connectedBefore]);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(null), Math.max(0, new Date(code.expiresAt).getTime() - Date.now()));
    return () => clearTimeout(timer);
  }, [code]);

  /** What a button changed. The page is asked for once more: an answer from before the change may still be on its way. */
  function show(changed: AdminServerCopies) {
    setData(changed);
    reload();
  }

  async function act(work: () => Promise<void>, explain: (error: unknown) => string = errorMessage) {
    setBusy(true);
    setActionError(null);
    try {
      await work();
    } catch (caught) {
      onSessionError(caught);
      setActionError(explain(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex max-w-5xl flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <SectionTitle note="Everything on your own server: the database, photos and files. The live site is only read, and nothing on it is changed or deleted.">Server copies</SectionTitle>
        {data?.server ? (
          <Button busy={busy} disabled={isOpen(data.current)} onClick={() => void act(async () => show(await adminRequestServerCopy()), requestError)}>
            Copy now
          </Button>
        ) : null}
      </div>
      <FormError message={actionError ?? error} />
      {error && updateMissing ? <p className="text-sm text-ink-secondary">This page works once its database update has been run (docs/owner-sql/update-20261224120000-server-copies.sql).</p> : null}
      {data === null && !error ? <p className="text-sm text-ink-secondary">Loading…</p> : null}
      {data ? (
        <>
          {data.server && data.keys ? (
            <Keys
              key={data.keys.code}
              server={data.server}
              question={data.keys}
              busy={busy}
              onAllow={(totpCode) =>
                void act(async () => {
                  try {
                    show(await adminAllowServerKeys({ code: data.keys!.code, totpCode }));
                  } catch (caught) {
                    reload();
                    throw caught;
                  }
                }, keysError)
              }
              onRefuse={() => void act(async () => show(await adminRefuseServerKeys()))}
            />
          ) : null}
          {data.server ? <State data={data} server={data.server} /> : null}
          {data.server || data.newest ? <Comparison data={data} /> : null}
          {data.server || data.copies.length > 0 ? <LastCopies copies={data.copies} /> : null}
          <Connection
            server={data.server}
            siteIsHere={data.siteIsHere}
            code={code}
            busy={busy}
            onConnect={() =>
              void act(async () => {
                setConnectedBefore(connectedAt);
                setCode(await adminServerCopyCode());
              })
            }
            onDisconnect={() => void act(async () => show(await adminDisconnectCopyServer()))}
          />
        </>
      ) : null}
    </div>
  );
}
