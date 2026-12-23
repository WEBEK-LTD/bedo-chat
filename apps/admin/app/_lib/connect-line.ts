/**
 * The line to run on the owner's server (D-72): it installs the programs of deploy/server or brings them up to date, in the
 * very version this site was built from, and connects the server with the one-time code. Without a known version (on a
 * developer's computer) it only connects. deploy/server/README.md has the same line.
 */
export function connectLine(code: string, commit = process.env.BEDO_COMMIT): string {
  if (!commit) return `bedo-copy connect ${code}`;
  return `mkdir -p /root/bedo-server && curl -fsSL https://codeload.github.com/WEBEK-LTD/bedo-chat/tar.gz/${commit} | tar xz -C /root/bedo-server --strip-components=3 --wildcards '*/deploy/server/*' && bash /root/bedo-server/install.sh ${code}`;
}
