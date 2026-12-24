/**
 * Phase 5: an invite link (https://bedochat.com/?join=<code>) opens its preview once signed in. Opened while signed out,
 * its code is remembered for after sign-in, in this tab only.
 */
const JOIN_KEY = 'bedo-join-code';
const JOIN_CODE = /^[A-Za-z0-9_-]{22}$/;

export function isInviteCode(code: string | null): code is string {
  return code !== null && JOIN_CODE.test(code);
}

const codeInAddress = () => new URLSearchParams(window.location.search).get('join');

export function keepInvite(): void {
  const code = codeInAddress();
  try {
    if (code) sessionStorage.setItem(JOIN_KEY, code);
  } catch {
    // Storage unavailable: the link has to be opened again after sign-in.
  }
}

/** The code of the invite link that led here, once. */
export function takeInvite(): string | null {
  let code = codeInAddress();
  try {
    code ??= sessionStorage.getItem(JOIN_KEY);
    sessionStorage.removeItem(JOIN_KEY);
  } catch {
    // Storage unavailable.
  }
  return isInviteCode(code) ? code : null;
}
