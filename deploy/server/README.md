# The database on a server of your own

`install.sh` gives a cPanel/WHM server (CloudLinux, AlmaLinux, Rocky Linux or Red Hat 8, 9 or 10) a PostgreSQL 17 of its
own for Bedo Family, and `bedo-copy` fills it with complete, checked copies of the live database, photos and files at
Supabase: every night, and whenever the button in the Admin Dashboard is pressed. The site keeps using the old database all
the time: nothing here changes it. See D-71 and D-72 in `docs/DECISIONS.md`.

## Install

In WHM → Terminal, as root, with the commit to install in place of `COMMIT`:

```bash
mkdir -p /root/bedo-server && curl -fsSL https://codeload.github.com/WEBEK-LTD/bedo-chat/tar.gz/COMMIT | tar xz -C /root/bedo-server --strip-components=3 --wildcards '*/deploy/server/*' && bash /root/bedo-server/install.sh
```

It takes about a minute and ends with a few lines that begin with `SERVER` and end with `CHECK`. They are not secret. The
four `KEY` lines and `CHECK` go into `docs/owner-sql/new-server-read-only-user.sql`, which creates the user `bedo_copy` in
the old database: it may read everything and write nothing. Then:

```bash
bedo-copy now
```

From then on a copy is taken every night (15:20 UTC, when the site is quietest). `bedo-copy status` shows the last ones.
Running the installer again brings the programs and PostgreSQL up to date and
keeps the copies, the settings and the key.

## Connect it with the Admin Dashboard

Admin Dashboard → **Server copies** → **Connect a server** (Super Admin only) shows the line above with the commit of the
site and a one-time code (`BEDO_CODE`) that works for 15 minutes. Run it on the server: it brings the programs up to date
and connects the server. After that:

- **Copy now** takes a copy within a minute, and the page shows how it goes, the last copies, and the numbers of the live
  site next to those of the newest copy. Copies taken on the server itself are shown too, and one is taken every night.
- Photos and files are copied as well. Without the connection a copy has only the database, and says so.

It is always the server that calls: once a minute it asks `https://bedochat.com` whether a copy is wanted. Nothing on the
server is opened for this, and the site cannot reach it. The code becomes a token of the server's own
(`/etc/bedo-db/site.token`; the site keeps only its hash). With it the server can ask, report, and get links to photos and
files that work for ten minutes; it can change nothing on the site. **Disconnect** on the page makes it worthless at once.
A site that cannot be reached never stops a copy: the page is told afterwards.

## What a copy is

1. One read-only snapshot of the old database is opened. `pg_dump` reads it, and `compare.sql` describes it: the number of
   rows and a fingerprint of every value of every table, and the definitions of tables, functions, triggers, indexes,
   constraints and rights. People keep writing meanwhile; the snapshot does not move. Only the counters that number new
   rows do move, so `counters.sql` reads them before and after.
2. The copy is written into a new, empty database.
3. `compare.sql` describes that one too. Only when both answers are the same, line by line, and every counter stands
   between its two readings, is the copy accepted.
4. Photos and files are not in the database, but a list of them is: it is read in the same snapshot, with the size and the
   MD5 of each one. What is not on the server yet is fetched, checked by both, and kept once in `/var/lib/bedo-db/files`
   under its MD5. (A file that was uploaded in parts has no MD5, only a mark of another kind. It is checked by its size, and
   the copy says how many there are.) One that does not arrive as it should be is not kept; the copy says how many are
   missing, and the next one tries again. The copy of the database is in its place before this begins, so it stays complete
   whatever happens to the photos and files, also when the server is shut down meanwhile.

A copy that is cut off, refused or different is thrown away, and the earlier ones are not touched. The two newest stay as
databases (`bedo_<date>_<time>`), and every one stays as a file for 90 days in `/var/lib/bedo-db/copies`: the `.dump`, the
`.txt` it was compared by, and the `.files`, the list of photos and files (size, MD5, bucket and name, and Supabase's whole
record of it). A photo or file is deleted only when none of the kept lists has it any more.

## What it touches

| Where | What |
| --- | --- |
| `/opt/bedo-db` | PostgreSQL 17 from postgresql.org (only packages signed by the project's key, which is in this folder) and the programs. Not installed through the package manager: no `/usr/bin/psql`, nothing for cPanel to find or update |
| `/etc/bedo-db` | settings; the password for the old database, made on the server (`old-database.pass`, 0600); the token for the site (`site.token`, 0640) |
| `/var/lib/bedo-db` | the databases, the copies, the photos and files, and the log (in `/home` when `/var` has less than 5 GB free) |
| `/etc/systemd/system/bedo-*` | `bedo-db` (the database), `bedo-copy` (one copy), `bedo-copy.timer` (every night), `bedo-ask` (asks the site every minute; only once connected) |
| `/usr/local/bin/bedo-copy` | a link to the command |
| CSF, only if the server has it and only after a yes | `5432` in `TCP_OUT` (for going out), `user:bedo-db` in `csf.pignore`; both files are kept with the ending `.before-bedo-db` |
| the system's packages | only what is missing of `cpio`, `diffutils`, `libicu` and the like |

The database has no network port; only root and the system user `bedo-db` can open its socket. It may use 2 GB of memory
and two cores, a copy 1 GB. The old database shuts an address out after several refused sign-ins, so the installer never
signs in there, and after a refused one `bedo-copy` waits ten minutes.

## Try the whole site on this server

`api/install.sh` brings the site's own program here (D-73): the one that answers what the website and the apps ask, made
on the server from this source. `bedo-api trial` runs it on a copy of the newest copy of the database, checks it with every
account in it, and makes a link to try it on a phone. The live site, its database and the copies stay as they are, and
nothing runs when no trial does.

In WHM → Terminal, as root, on a server that has a complete copy already, with the commit to try in place of `COMMIT`:

```bash
rm -rf /root/bedo-api && mkdir -p /root/bedo-api && curl -fsSL https://codeload.github.com/WEBEK-LTD/bedo-chat/tar.gz/COMMIT | tar xz -C /root/bedo-api --strip-components=1 && bash /root/bedo-api/deploy/server/api/install.sh
```

It takes two or three minutes and ends with a trial. Later ones: `bedo-api trial`.

1. **A database of the trial's own** is made from the newest copy, and `trial.sql` takes out of it what leads to people or
   belongs to the live site alone: the phones that get notifications, the keys of WhatsApp, GIPHY and notifications, the
   authenticator secrets, links that set passwords, and every sign-in. The photos and files of the copy come along.
2. **The program** starts without any network. It can reach nobody, whatever is wrong in it: a code for signing in is a
   line in this window instead of a WhatsApp, notifications are off, and photos, files and the signals of new messages
   stay in the program.
3. **The check** uses it as phones do, and says four things: `TALK` (two made-up people sign in, write to each other and
   send a photo), `PEOPLE` (every account of the copy opens the app, has its groups and writes a message), `FILES` (every
   photo and file that the chats and profiles show is there) and `MANY` (200 phones open the app at the same moment, then
   ten people write as fast as they can). It says how many and how fast, and never what is in anybody's chats. Then the
   database is made anew.
4. **A link**, after a yes: `https://<words>.trycloudflare.com/trial/open/<key>`. It shows the pages of the live site with
   the trial behind them. The server calls Cloudflare for it, so no port is opened. Without the key in the link there is
   nothing to see. Only admins, and numbers that have no account yet, can sign in: the codes of students are not shown.

The trial ends with Ctrl-C, when the window is closed, with `bedo-api trial stop` from another window, and after four hours
at the latest. Then its database, its files, its keys and its units are gone. (Only a restart of the server in the middle of
one leaves its database behind: `bedo-api trial stop`.)

| Where | What |
| --- | --- |
| `/opt/bedo-api` | Node.js, the program (this one and the one before), `cloudflared`, and the command. Nothing with another checksum than the one in `install.sh` is opened, and the program is made by a user that exists only meanwhile and can write in one folder |
| `/usr/local/bin/bedo-api` | a link to the command |
| the system user `bedo-trial` | the program and its check work as this user |
| only during a trial | the database and the role `bedo_trial` and `bedo-trial`, one line in `/etc/bedo-db/pg_hba.conf`, `/var/lib/bedo-trial` (photos, files, codes), `/run/bedo-trial` (keys), and the units `bedo-trial*` in `/run/systemd/system` |

To remove it again; the copies stay:

```bash remove-api
bedo-api trial stop
rm -rf /opt/bedo-api /usr/local/bin/bedo-api /run/bedo-trial.lock /root/bedo-api
userdel bedo-trial
```

## Remove it again

This deletes the copies on this server too. The live database at Supabase is not touched.

```bash remove
for unit in bedo-ask.service bedo-copy.timer bedo-copy.service bedo-db.service; do systemctl disable --now "$unit"; done
rm -rf /opt/bedo-db /etc/bedo-db /var/lib/bedo-db /home/bedo-db /root/bedo-server /usr/local/bin/bedo-copy /etc/systemd/system/bedo-db.service /etc/systemd/system/bedo-copy.service /etc/systemd/system/bedo-copy.timer /etc/systemd/system/bedo-ask.service
systemctl daemon-reload
userdel bedo-db
```

What the installer added to CSF after a yes stays: `5432` in `TCP_OUT` (`/etc/csf/csf.conf`) and `user:bedo-db`
(`/etc/csf/csf.pignore`). Neither lets anybody in; take them out by hand if you like.

In the old database: `drop role bedo_copy;`

## Tests

`pnpm build && bash deploy/server/test/run.sh` (Docker). On clean servers: installing, copying while people write,
installing again, a restart, cleaning up and removing; copies that are cut off, killed, refused or changed by one letter,
one row, one counter, one function or one right; connecting with the dashboard, the button, a site that is away; photos and
files that arrive wrong, cut off or not at all, or while the server is shut down; a full disk; a server with CSF, a
PostgreSQL and a website of the same name of its own; releases 8, 9 and 10. `test/site.mjs` plays the site there and checks every call with the rules of `packages/contracts`.

The trial has parts of its own (`trial`, `trial_eight`, `trial_ten`): installing it, the check, a link used by a phone, who
gets a code, what the program and its front can reach, and every way in which a trial ends, also by a killed window or a
restart of the server. `cloudflared` is fetched and checked there, but never started: `test/tunnel.mjs` plays it, so no test
is ever on the internet.
