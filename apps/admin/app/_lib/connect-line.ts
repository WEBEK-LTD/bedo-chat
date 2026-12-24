/**
 * The line to run on the owner's server (D-72): it installs the programs of deploy/server or brings them up to date, in the
 * very version this site was built from, and connects the server with the one-time code. The code is a variable and not an
 * argument, because every user of a server can see the arguments of running programs. Without a known version (on a
 * developer's computer) the line only connects. deploy/server/README.md has the same line.
 */
export function connectLine(code: string, commit = process.env.BEDO_COMMIT): string {
  if (!commit) return `bedo-copy connect ${code}`;
  return `mkdir -p /root/bedo-server && curl -fsSL https://codeload.github.com/WEBEK-LTD/bedo-chat/tar.gz/${commit} | tar xz -C /root/bedo-server --strip-components=3 --wildcards '*/deploy/server/*' && BEDO_CODE=${code} bash /root/bedo-server/install.sh`;
}
