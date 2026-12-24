-- Photos and files are not in the site's database, but Supabase's record of each one is in the old one: one line for each,
-- with its size, its MD5 (- when there is none), what to ask the site for, and the whole record.
select to_regclass('storage.objects') is not null as has_files \gset
\if :has_files
\o :files
select concat_ws(e'\t', case when metadata->>'size' ~ '^[0-9]{1,15}$' then metadata->>'size' else '0' end,
  coalesce(substring(metadata->>'eTag' from '^"?([0-9a-f]{32}(?:-[0-9]+)?)"?$'), '-'), jsonb_build_object('bucket', bucket_id, 'name', name), to_jsonb(o))
from storage.objects o order by bucket_id collate "C", name collate "C";
\o
\if :ERROR
\else
-- Only a list with all of its lines counts.
\setenv LISTED :ROW_COUNT
\! [ "$(wc -l < "$WORK/files.part")" = "$LISTED" ] && mv "$WORK/files.part" "$WORK/files.tsv"
\endif
\endif
