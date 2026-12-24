'use client';

import { type ComponentType, lazy, type ReactNode, Suspense, useEffect } from 'react';
import { keepInvite } from '../_lib/invite';
import { useSession } from '../_lib/session';
import { Loading } from './ui';

type Screen = 'chat' | 'login';
const PATHS: Record<Screen, string> = { chat: '/', login: '/login' };

const loadChat = () => import('./chat-shell').then(({ ChatShell }) => ({ default: ChatShell }));
const loadLogin = () => import('./login-screen').then(({ LoginScreen }) => ({ default: LoginScreen }));

/** The other screen's code comes when it is needed. When it does not come (another version is out), its page is opened. */
const other = (screen: Screen, load: () => Promise<{ default: ComponentType }>) =>
  lazy(() =>
    load().catch(() => {
      window.location.replace(PATHS[screen]);
      return new Promise<never>(() => undefined);
    }),
  );
const OTHER = { chat: other('chat', loadChat), login: other('login', loadLogin) };

/**
 * The site's two screens (spec §23): the chats for who is signed in and has a name (P-03), signing in for everybody else.
 * D-75: each address is a ready file that starts with its own screen, and going from one screen to the other happens
 * here, without asking the site for anything. The address follows.
 */
export function Screens({ own, children }: { own: Screen; children: ReactNode }) {
  const { state } = useSession();
  const known = state.status !== 'loading';
  const shown: Screen = !known ? own : state.status === 'signedIn' && state.me.profileComplete ? 'chat' : 'login';

  useEffect(() => {
    if (!known) return;
    if (shown === 'login') {
      keepInvite();
      document.title = 'Sign in · Bedo Family';
    }
    if (window.location.pathname !== PATHS[shown]) window.history.replaceState(null, '', PATHS[shown]);
  }, [known, shown]);

  useEffect(() => {
    if (!known || shown !== 'login') return;
    // Whoever signs in needs the chats next: they are fetched before, while nothing else is going on.
    const timer = setTimeout(() => void loadChat().catch(() => undefined), 1500);
    return () => clearTimeout(timer);
  }, [known, shown]);

  if (shown === own) return children;
  const Other = OTHER[shown];
  return (
    <Suspense fallback={<Loading />}>
      <Other />
    </Suspense>
  );
}
