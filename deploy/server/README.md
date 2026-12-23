# The database on a server of your own

`install.sh` gives a cPanel/WHM server (CloudLinux, AlmaLinux, Rocky Linux or Red Hat 8, 9 or 10) a PostgreSQL 17 of its
own for Bedo Family, and `bedo-copy` fills it with complete, checked copies of the live database at Supabase. The site
keeps using the old database all the time: nothing here changes it. See D-71 in `docs/DECISIONS.md`.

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

From the first complete copy on, one is taken every night (15:20 UTC, when the site is quietest).
`bedo-copy status` shows the last ones. Running the installer again brings the programs and PostgreSQL up to date and
keeps the copies, the settings and the key.

## What a copy is

1. One read-only snapshot of the old database is opened. `pg_dump` reads it, and `compare.sql` describes it: the number of
   rows and a fingerprint of every value of every table, and the definitions of tables, functions, triggers, indexes,
   constraints and rights. People keep writing meanwhile; the snapshot does not move. Only the counters that number new
   rows do move, so `counters.sql` reads them before and after.
2. The copy is written into a new, empty database.
3. `compare.sql` describes that one too. Only when both answers are the same, line by line, and every counter stands
   between its two readings, is the copy accepted.

A copy that is cut off, refused or different is thrown away, and the earlier ones are not touched. The two newest stay as
databases (`bedo_<date>_<time>`), and every one stays as a file for 90 days in `/var/lib/bedo-db/copies`: the `.dump`, and
the `.txt` it was compared by. Photos and other files are not in the database and are not part of a copy yet.

## What it touches

| Where | What |
| --- | --- |
| `/opt/bedo-db` | PostgreSQL 17 from postgresql.org (only packages signed by the project's key, which is in this folder) and the programs. Not installed through the package manager: no `/usr/bin/psql`, nothing for cPanel to find or update |
| `/etc/bedo-db` | settings; the password for the old database, made on the server (`old-database.pass`, 0600) |
| `/var/lib/bedo-db` | the databases, the copies and the log (in `/home` when `/var` has less than 5 GB free) |
| `/etc/systemd/system/bedo-*` | `bedo-db` (the database), `bedo-copy` (one copy), `bedo-copy.timer` (every night) |
| `/usr/local/bin/bedo-copy` | a link to the command |
| CSF, only if the server has it and only after a yes | `5432` in `TCP_OUT` (for going out), `user:bedo-db` in `csf.pignore`; both files are kept with the ending `.before-bedo-db` |
| the system's packages | only what is missing of `cpio`, `diffutils`, `libicu` and the like |

The database has no network port; only root and the system user `bedo-db` can open its socket. It may use 2 GB of memory
and two cores, a copy 1 GB. The old database shuts an address out after several refused sign-ins, so the installer never
signs in there, and after a refused one `bedo-copy` waits ten minutes.

## Remove it again

This deletes the copies on this server too. The live database at Supabase is not touched.

```bash remove
systemctl disable --now bedo-ask.service bedo-copy.timer bedo-copy.service bedo-db.service
rm -rf /opt/bedo-db /etc/bedo-db /var/lib/bedo-db /home/bedo-db /usr/local/bin/bedo-copy /etc/systemd/system/bedo-db.service /etc/systemd/system/bedo-copy.service /etc/systemd/system/bedo-copy.timer /etc/systemd/system/bedo-ask.service
systemctl daemon-reload
userdel bedo-db
```

In the old database: `drop role bedo_copy;`

## Tests

`pnpm build && bash deploy/server/test/run.sh` (Docker). On clean servers: installing, copying while people write,
installing again, a restart, cleaning up and removing; copies that are cut off, killed, refused or changed by one letter,
one row, one counter, one function or one right; a server with CSF and a PostgreSQL of its own; releases 8, 9 and 10.
