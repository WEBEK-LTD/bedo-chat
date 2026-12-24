import { ChatShell } from './_components/chat-shell';
import { Screens } from './_components/screens';

/** Chat interface (spec §23): the only screen after sign-in. Account settings open inside it. */
export default function ChatPage() {
  return (
    <Screens own="chat">
      <ChatShell />
    </Screens>
  );
}
