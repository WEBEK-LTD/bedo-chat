import type { Metadata } from 'next';
import { LoginScreen } from '../_components/login-screen';
import { Screens } from '../_components/screens';

export const metadata: Metadata = { title: 'Sign in · Bedo Family' };

/** The site's second address (spec §23). */
export default function LoginPage() {
  return (
    <Screens own="login">
      <LoginScreen />
    </Screens>
  );
}
