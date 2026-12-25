import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
  attachments?: Array<{ name: string; type: string; data: string }>;
  timestamp?: number;
  delivery?: 'pending' | 'failed';
}

interface StoredChat {
  userId: string;
  sessionId?: string;
  snapshotId?: string;
  messages: ChatMessage[];
  lastUpdated: number;
}

const keyFor = (user: string, id: string) => `vecto_coach_chat_${user}_${id}`;

// A service notice and its unanswered question must not be treated as a
// prior model turn, including when the driver resends the original question.
export function confirmedHistory(messages: ChatMessage[]) {
  return messages.filter((m, i) => !m.delivery &&
    !(m.role === 'user' && messages[i + 1]?.delivery) && m.content.trim());
}

function readStored(key: string, userId: string, snapshotId?: string, sessionId?: string) {
  const stored = localStorage.getItem(key);
  if (!stored) return null;
  const parsed: StoredChat = JSON.parse(stored);
  if (parsed.userId !== userId || parsed.snapshotId !== snapshotId ||
      (parsed.sessionId && parsed.sessionId !== sessionId) || !Array.isArray(parsed.messages)) return null;
  return parsed.messages.filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
    .map((m): ChatMessage => m.role === 'assistant' && (m.delivery === 'pending' || !m.content)
      ? { role: 'assistant', delivery: 'failed', content: 'Reply interrupted. Check saved changes before trying again.' } : m);
}

interface Thread {
  identity: symbol;
  storageKey: string | null;
  snapshotId?: string;
  messages: ChatMessage[];
}

function persist(thread: Thread, userId: string, sessionId?: string) {
  if (!thread.storageKey) return false;
  try {
    const messages = thread.messages.map(m => m.delivery === 'pending' && m.content ? { ...m, content: '' } : m);
    const data: StoredChat = { userId, sessionId, snapshotId: thread.snapshotId, messages, lastUpdated: Date.now() };
    localStorage.setItem(thread.storageKey, JSON.stringify(data));
    return true;
  } catch { return false; } // Private browsing or full storage: retain the in-memory conversation.
}

export function useChatPersistence(userId: string, snapshotId?: string, admittedSnapshotId?: string, sessionId?: string) {
  // Coach can answer before the first GPS receipt. Bind that temporary
  // conversation once, only inside the same authenticated session. Subsequent
  // source replacements (including losing the source) get a fresh identity.
  const [first, setFirst] = useState({ userId, sessionId, snapshotId });
  if (first.userId !== userId || first.sessionId !== sessionId || (!first.snapshotId && snapshotId)) {
    setFirst({ userId, sessionId, snapshotId });
  }
  const initial = !!sessionId && (!first.snapshotId || first.snapshotId === snapshotId);
  const source = initial ? null : snapshotId;
  const identity = useMemo(() => Symbol('coach-thread'), [userId, sessionId, source]);
  const storageKey = snapshotId ? keyFor(userId, snapshotId) : initial ? keyFor(userId, 'session:' + sessionId) : null;
  const [chat, setChat] = useState<Thread | null>(null);
  const active = useRef<typeof chat>(null);
  const previousKey = useRef(admittedSnapshotId);
  useLayoutEffect(() => {
    previousKey.current = admittedSnapshotId;
  }, [admittedSnapshotId]);

  useLayoutEffect(() => () => { active.current = null; }, [identity]);
  useLayoutEffect(() => {
    const load = (initial: boolean) => {
      let messages: ChatMessage[] = [];
      try {
        // Older versions saved admitted threads under the clone. Only restore
        // one for a verified pair on first load, never over an active stream.
        const alias = previousKey.current;
        messages = (storageKey ? readStored(storageKey, userId, snapshotId, sessionId) : null) ??
          (initial && alias && alias !== snapshotId ? readStored(keyFor(userId, alias), userId, alias, sessionId) : null) ?? [];
      } catch { /* private browsing and malformed caches start with an empty thread */ }
      const provisional = initial && snapshotId && active.current?.identity === identity && !active.current.snapshotId
        ? active.current : null;
      if (provisional) messages = [...messages, ...provisional.messages];
      active.current = { identity, storageKey, snapshotId, messages };
      if (provisional?.messages.length && provisional.storageKey && persist(active.current, userId, sessionId)) {
        try { localStorage.removeItem(provisional.storageKey); } catch { /* Storage unavailable. */ }
      }
      setChat(active.current);
    };
    load(true);
    const changed = (event: StorageEvent) => {
      if (storageKey && event.key === storageKey && !active.current?.messages.some(m => m.delivery === 'pending')) load(false);
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [identity, storageKey, userId, sessionId, snapshotId]);

  // Apply each delta once, outside a React updater (Strict Mode may replay
  // updaters). Persist the question and final receipt, never partial claims.
  const setMessages = useCallback((value: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => {
    if (active.current?.identity !== identity) return;
    const messages = typeof value === 'function' ? value(active.current.messages) : value;
    active.current = { ...active.current, messages };
    setChat(active.current);
    if (messages.some(m => m.delivery === 'pending' && m.content)) return;
    persist(active.current, userId, sessionId);
  }, [identity, userId, sessionId]);

  const clearMessages = useCallback(() => {
    if (active.current?.identity !== identity) return;
    active.current = { ...active.current, messages: [] };
    setChat(active.current);
    if (active.current.storageKey) localStorage.removeItem(active.current.storageKey);
  }, [identity]);

  const isLoaded = chat?.identity === identity;
  return { messages: isLoaded ? chat.messages : [], setMessages, clearMessages, isLoaded, identity };
}
