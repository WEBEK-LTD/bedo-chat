'use client';

import { inNativeApp } from './native-app';

/**
 * The Bedo Family apps in the stores (2026-12-11). Students who use the site in a phone's browser get no
 * notifications on iPhone and fewer on Android; the apps deliver them. iPhone Safari shows Apple's own Smart App
 * Banner (the apple-itunes-app meta tag in app/layout.tsx); Android browsers get the banner below the chat list.
 */
export const APP_STORE_ID = '6821603088';
export const APP_STORE_URL = `https://apps.apple.com/app/id${APP_STORE_ID}`;
export const PLAY_STORE_URL = 'https://play.google.com/store/apps/details?id=com.bedochat.app';

const SNOOZE_KEY = 'bedo-get-app-banner-snoozed-until';
const SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

function local(): Storage | null {
  try {
    return localStorage;
  } catch {
    return null;
  }
}

/** An Android phone's browser (not the Android app), where "Not now" was not chosen in the last 30 days. */
export function offerAndroidApp(): boolean {
  if (typeof navigator === 'undefined' || !/Android/i.test(navigator.userAgent) || inNativeApp()) return false;
  if (document.referrer.startsWith('android-app://')) return false;
  return Number(local()?.getItem(SNOOZE_KEY) ?? 0) <= Date.now();
}

export function snoozeAppBanner(): void {
  try {
    local()?.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS));
  } catch {
    // Storage blocked: the banner comes back next time.
  }
}
