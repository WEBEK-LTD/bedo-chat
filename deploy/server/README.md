# Bedo Family on a server of your own

Three things for a cPanel/WHM server (CloudLinux, AlmaLinux, Rocky Linux or Red Hat 8, 9 or 10). Each one needs the one
before it, and none of them changes the live site by being installed:

1. **Copies** (`install.sh`, `bedo-copy`; D-71 and D-72 in `docs/DECISIONS.md`): a PostgreSQL 17 of its own, filled with
   complete, checked copies of the site's database, photos and files: every night, and whenever the button in the Admin
   Dashboard is pressed.
2. **A trial** (`api/install.sh`, `bedo-api`; D-73): the whole site on such a copy, to try it on a phone. It can reach nobody.
3. **The site itself** (`live/install.sh`, `bedo-live`; D-76): its database and its program on this server. One command
   moves the site here, and another one moves it back.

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

**Once the site works on this server** (see below), a copy is taken of its database here instead of the old one, and says
so: nothing of it comes over the network then, and it is complete also while the old database is away. Only the list of the
photos and files still comes from there, because they stay where they are.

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
| `/opt/bedo-api` | Node.js, the program (this one and the one before), `cloudflared`, and the command. Nothing with another checksum than the one in `program.sh` is opened, and the program is made by a user that exists only meanwhile and can write in one folder |
| `/usr/local/bin/bedo-api` | a link to the command |
| the system user `bedo-trial` | the program and its check work as this user |
| only during a trial | the database and the role `bedo_trial` and `bedo-trial`, one line in `/etc/bedo-db/pg_hba.conf`, `/var/lib/bedo-trial` (photos, files, codes), `/run/bedo-trial` (keys), and the units `bedo-trial*` in `/run/systemd/system` |

To remove it again; the copies stay:

```bash remove-api
bedo-api trial stop
rm -rf /opt/bedo-api /usr/local/bin/bedo-api /run/bedo-trial.lock /root/bedo-api
userdel bedo-trial
```

## The site itself on this server

`live/install.sh` brings everything that the site needs here and starts it beside the live site, which goes on as before.
The site moves later, with a command, on a day that you choose.

**Before it:** the site has this version (it has to know of a server); this server has a complete copy and is connected with
the Admin Dashboard; `docs/owner-sql/site-move-functions.sql` was run once in the old database (it only adds functions).

In WHM → Terminal, as root, with the commit that the site has in place of `COMMIT`:

```bash
rm -rf /root/bedo-live && mkdir -p /root/bedo-live && curl -fsSL https://codeload.github.com/WEBEK-LTD/bedo-chat/tar.gz/COMMIT | tar xz -C /root/bedo-live --strip-components=1 && bash /root/bedo-live/deploy/server/live/install.sh
```

It asks for two things on the way, once:

- **The site's keys.** Admin Dashboard → **Server copies** shows the same code as the window. Compare them, and say yes there
  with a code of the authenticator app (Super Admin only). The keys come sealed for this server, and only the site's program
  can read them here. They are tried: WhatsApp, photos and files, the signals of new messages, Apple and Google each have to
  take them. Nobody gets a message from that.
- **The way from the website.** The window shows a link. Open it where you are signed in to Cloudflare, choose the site's
  domain and press **Authorize**. `api.bedochat.com` leads to this server then, through a call that the server makes to
  Cloudflare. No port is opened. A new address can take up to half an hour until it is known everywhere; the installer waits.
  Cloudflare looks at every request on this way. If the check says that it takes the site for a robot, turn **Bot Fight
  Mode** off in its dashboard, under **Security**. That, and "Under Attack", have to stay off for this domain as long as the
  site works here.

It ends with `READY`. If it stops before that, it says why, and the same line goes on from there.

The line can run again on any day, also when the site works here: what is whole stays, and what is broken or missing is made
again. So it is also what to do when the site is down because of this server. Put the word `main` in the place of the commit
then, which is always the newest version; `bedo-live status` shows this line when something does not run.

The command:

| Command | What it does |
| --- | --- |
| `bedo-live status` | says where the site works, up to when the other database has everything, and what runs here |
| `bedo-live check` | tries everything that a move needs. It changes nothing |
| `bedo-live move` | moves the site here. It asks before it begins |
| `bedo-live back` | moves the site back to the old database, with everything that was written here. It asks before it begins |
| `bedo-live update` | brings the newest version of the program now. It comes by itself a few minutes after a merge |
| `bedo-live keys` | gets the site's keys from the website again, as long as the site does not work here |
| `bedo-live key NAME` | gives one of the site's keys another value here, for example `bedo-live key FCM_SERVICE_ACCOUNT` (several names when they belong together). It is asked for without being shown, tried like the others, and left out when it does not work |
| `bedo-live link` | makes the way from the website again |
| `bedo-live remove` | takes all of this away, as long as the site does not work here. What may be only here goes to the copies (`kept`) |

**What a move is.** This server's database is brought up to date while the site goes on. Then the old one is closed, the
last seconds are carried over, and both are compared, value for value. Only when they are the same, this one is opened, and
the site is asked whether it works. That takes some seconds; what people write meanwhile waits in their app and is sent by
itself. If anything is not right, the site goes on with the database that it came from. The command belongs to the system,
not to the window: closing the window stops nothing. A move that is cut off all the same (the power, the network, one of the
databases) is brought to its end or undone by the next look, a minute later.

**Nothing newer is written over.** What this server's database gives to the old one has a number, which both keep. If this
server comes back with its disk of an earlier day, because a backup of the whole server was put back, it does not know that
number any more. Then the site goes on with the old database, which has what came after that day. The same happens when
somebody opened the old one by hand while this server was gone. What was only here is written into a file first
(`kept/kept-….dump` beside the live database), `bedo-live status` says what was found, and the site can move here again.

**After it** the old database at Supabase goes on as a reserve and gets what is new every minute. The dashboard's **Site
monitoring** shows up to when it has everything and how much space is left on this server; the Super Admins get a WhatsApp
when it is an hour behind, or when less than 5 GB are free. Photos, files and the signals of new messages stay at Supabase.

**If this server is ever lost for good**, the site goes on with the old database after one line in Supabase's SQL editor. It
is at the top of `docs/owner-sql/site-move-functions.sql`. What was written since the reserve got its last update, normally
less than a minute, is lost then, so nothing does this by itself. A new server is set up like the first one; until the site
moves there, it goes on with the old database.

**New versions.** Every minute the server looks at the branch `main`. A new version is made here, tried beside the one that
works, and takes over without a gap. One that cannot be made or does not start is left out and tried again every hour;
`bedo-live status` says why. Updates of the database are run with it, and reach the old database too. The website's own
build waits for this at its end. Only what root runs (`deploy/server`) and the versions of Node.js, pnpm and cloudflared
stay as they are until the installer runs again: use the line above with `main` when one of them changed.

| Where | What |
| --- | --- |
| `/opt/bedo-live` | PostgreSQL 17 (the same as for the copies), Node.js, the program (this one and the one before), `cloudflared`, and the command |
| `/etc/bedo-live` | settings; the site's keys (`keys.json`) and the key of the way through Cloudflare (`link.json`), both 0400 and each for one system user only |
| `/var/lib/bedo-live` | the live database (in `/home` when `/var/lib` has less than 5 GB free) |
| `/etc/systemd/system/bedo-live*` | `bedo-live-db` (the database), `bedo-live.socket` and `bedo-live@1`, `@2` (the program, twice, so that one can start again unnoticed), `bedo-live-link@1`, `@2` (the way from the website), `bedo-live-keep` (every minute: what is new goes to the other database), `bedo-live-keeper@` (a move), `bedo-live-update` (new versions) |
| `/usr/local/bin/bedo-live` | a link to the command |
| the system users `bedo-live` and `bedo-link` | the program, and the way from the website |

The database has no network port here either. `bedo-live remove` takes all of it away again and leaves the copies. It says
which two entries are left at Cloudflare.

## Remove it again

This deletes the copies on this server too, and what `bedo-live remove` brought to them (`kept`). The database at Supabase
is not touched. The site itself has to be away from here first (`bedo-live back`, then `bedo-live remove`).

```bash remove
if [ -e /opt/bedo-live ]; then echo 'The site itself is on this server. First: bedo-live remove'; else
  for unit in bedo-ask.service bedo-copy.timer bedo-copy.service bedo-db.service; do systemctl disable --now "$unit"; done
  rm -rf /opt/bedo-db /etc/bedo-db /var/lib/bedo-db /home/bedo-db /root/bedo-server /usr/local/bin/bedo-copy /etc/systemd/system/bedo-db.service /etc/systemd/system/bedo-copy.service /etc/systemd/system/bedo-copy.timer /etc/systemd/system/bedo-ask.service
  systemctl daemon-reload
  userdel bedo-db
fi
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

The live site has its parts too (`live`, `live_updates`, `live_cuts`, `live_eight`; `test/live.sh`). `test/live` plays
everybody around the server: the website with its own database, Cloudflare, Supabase, WhatsApp, Apple, Google and GitHub, and
twelve people who write all the time. Afterwards every message has to be there once, in both databases. They go through the
installer with everything that it refuses, the move, restarts, copies, the way back, newer versions (a good one, one that
cannot be made, one that does not start), and moves that are cut off at a random moment by the power, the network, a killed
program, either database or Cloudflare.
