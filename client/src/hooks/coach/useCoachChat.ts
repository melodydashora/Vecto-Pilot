// client/src/hooks/coach/useCoachChat.ts
// Encapsulates the Coach chat lifecycle: SSE streaming, action-tag
// parsing, persistence, attachments, and abort. Pure chat — no audio concerns.
//
// 2026-04-26: Extracted from RideshareCoach.tsx (Step 3 of COACH_PASS2_PHASE_B_PLAN).
// Internal variable names (`fullResponse`, `isStreaming`) preserved per plan contract.

import { useState, useRef, useCallback, useEffect, type RefObject } from 'react';
import { withRequestDeadline } from '@/lib/request-deadline';
import { confirmedHistory, useChatPersistence, type ChatMessage } from '@/hooks/useChatPersistence';
import { useMemory } from '@/hooks/useMemory';
import { STORAGE_KEYS } from '@/constants/storageKeys';
import { API_ROUTES } from '@/constants/apiRoutes';
import { applyDonePayload, coachRefreshNotice, coachRefreshRequested } from '@/utils/coach/actionsResult';
import { askCoachBrain } from '@/lib/voice/coachBrain';
import { readCoachEvents } from '@/utils/coach/readCoachEvents';
import { coachRequestBody } from '@/utils/coach/requestBody';
import { confirmedCoachReply } from '@/utils/coach/confirmedReply';
import type { DonePayloadMeta, OfferRulesReceipt, CoachSnapshotRefreshHandler } from '@/utils/coach/actionsResult';

export interface CoachAttachment {
  name: string;
  type: string;
  data: string;
}

const MAX_ATTACHMENTS = 10;
// Reserve space for the question, snapshot and a potential refreshed reply.
const PAYLOAD_BUDGET_BYTES = 9 * 1024 * 1024;

const ACCEPTED_NON_IMAGE_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
]);

function isAcceptedFile(file: File): boolean {
  if (file.type.startsWith('image/')) return true;
  if (ACCEPTED_NON_IMAGE_TYPES.has(file.type)) return true;
  return /\.(pdf|doc|docx|txt)$/i.test(file.name);
}

async function compressImageToDataUrl(file: File, maxDim = 2048, quality = 0.85): Promise<string> {
  if (!file.type.startsWith('image/')) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
  }

  const bitmap = await createImageBitmap(file);
  const ratio = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const w = Math.max(1, Math.round(bitmap.width * ratio));
  const h = Math.max(1, Math.round(bitmap.height * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Canvas 2D context unavailable');
  }
  ctx.drawImage(bitmap, 0, 0, w, h);
  bitmap.close();

  return canvas.toDataURL('image/jpeg', quality);
}

export interface CoachValidationError {
  field: string;
  message: string;
}

export interface CoachSnapshotPayload {
  city?: string;
  state?: string;
  timezone?: string;
  hour?: number;
  day_part_key?: string;
}

export interface UseCoachChatParams {
  userId: string;
  sessionId?: string;
  snapshotId?: string;
  /** Same-session original source, even after admission creates a Strategy snapshot. */
  threadSnapshotId?: string;
  /** Independent current location; never the conversation/Strategy identity. */
  coachSnapshotId?: string;
  strategyId?: string;
  snapshot?: CoachSnapshotPayload;
  strategyReady?: boolean;
  /** Fired once SSE stream completes successfully with the assembled assistant response. */
  onStreamComplete?: (fullResponse: string, meta: { userMessage: string }) => void;
  /** Fired on each SSE delta as it arrives (for streaming consumers like read-aloud chunks). */
  onStreamDelta?: (delta: string) => void;
  /** Fired when the server reports notes were saved via action tags (caller refetches). */
  onNotesSaved?: () => void;
  onOfferRulesSaved?: (receipt: OfferRulesReceipt) => void;
  onRefreshCoachSnapshot?: CoachSnapshotRefreshHandler;
  /**
   * 2026-08-14 (unified voice thread): stable conversation id shared with the
   * voice session. Read at send() time; when set, the server threads all
   * messages — typed AND voice-brain — under one coach_conversations id
   * (chat.js honors clientConversationId). Null/absent → server mints per
   * message (pre-existing behavior).
   */
  conversationIdRef?: RefObject<string | null>;
}

export interface UseCoachChatReturn {
  threadIdentity: symbol;
  messages: ChatMessage[];
  setMessages: (m: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[])) => void;
  isMessagesLoaded: boolean;

  isStreaming: boolean;
  send: (text: string, attachmentsOverride?: CoachAttachment[], onAccepted?: () => void) => Promise<void>;
  abort: () => void;

  validationErrors: CoachValidationError[];

  attachments: CoachAttachment[];
  setAttachments: React.Dispatch<React.SetStateAction<CoachAttachment[]>>;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  folderInputRef: React.RefObject<HTMLInputElement | null>;
  cameraInputRef: React.RefObject<HTMLInputElement | null>;
  handleFileSelect: (e: React.ChangeEvent<HTMLInputElement>) => void;
  /** Append a pre-encoded data URL as an attachment (used by CameraCaptureModal). */
  appendAttachmentFromDataUrl: (dataUrl: string, name?: string) => void;
  /** Filenames currently being compressed — chip UI shows a spinner for these. */
  compressingFiles: Set<string>;

  messagesEndRef: React.RefObject<HTMLDivElement | null>;
}

export function useCoachChat({
  userId,
  sessionId,
  snapshotId,
  threadSnapshotId = snapshotId,
  coachSnapshotId,
  strategyId,
  snapshot,
  strategyReady = false,
  onStreamComplete,
  onStreamDelta,
  onNotesSaved,
  onOfferRulesSaved,
  onRefreshCoachSnapshot,
  conversationIdRef,
}: UseCoachChatParams): UseCoachChatReturn {
  const { messages: msgs, setMessages: setMsgs, isLoaded: _isChatLoaded, identity: threadIdentity } =
    useChatPersistence(userId, threadSnapshotId, snapshotId, sessionId);

  const [isStreaming, setIsStreaming] = useState(false);
  const [attachments, setAttachments] = useState<CoachAttachment[]>([]);
  const [validationErrors, setValidationErrors] = useState<CoachValidationError[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const [compressingFiles, setCompressingFiles] = useState<Set<string>>(new Set());

  // 2026-09-11 (desktop-coach-review.md item 3): stream identity fence. A stream
  // that started under one (userId, snapshotId) must not touch messages state,
  // localStorage (useChatPersistence keys by identity), or the delta/done/notes
  // callbacks once this hook serves another identity or has unmounted. The
  // cleanup runs on identity change AND on unmount: abort the in-flight request,
  // bump the generation so late deltas / done payloads are dropped, and clear
  // isStreaming here because the stale send()'s finally is fenced and must not
  // clobber a newer stream's flag.
  const generationRef = useRef(0);
  useEffect(() => {
    return () => {
      generationRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
      setAttachments([]);
      setCompressingFiles(new Set());
      setValidationErrors([]);
      setIsStreaming(false);
    };
  }, [threadIdentity]);

  const { logConversation, summarizeConversation } = useMemory({
    userId,
    loadOnMount: false,
  });

  const logCurrentConversation = useCallback(async () => {
    if (msgs.length < 2 || msgs[msgs.length - 1]?.delivery) return;
    const { topic, summary } = summarizeConversation(confirmedHistory(msgs));
    if (topic && summary) {
      await logConversation(topic, summary);
      console.log('[RideshareCoach] Conversation logged to memory');
    }
  }, [msgs, logConversation, summarizeConversation]);

  useEffect(() => {
    if (!isStreaming && msgs.length >= 2) {
      const timer = setTimeout(() => {
        logCurrentConversation();
      }, 500);
      return () => clearTimeout(timer);
    }
  }, [isStreaming, msgs.length, logCurrentConversation]);

  const scrollToBottom = useCallback(() => {
    const log = messagesEndRef.current?.parentElement;
    if (log && log.scrollHeight - log.scrollTop - log.clientHeight < 100) log.scrollTop = log.scrollHeight;
  }, []);

  const handleFileSelect = useCallback(async (e: React.ChangeEvent<HTMLInputElement>) => {
    const filesList = e.currentTarget.files;
    if (!filesList) return;
    const inputEl = e.currentTarget;
    const generation = generationRef.current;

    // Filter: only accepted types. Folder pickers return everything in the dir;
    // we drop unsupported files quietly with a count message.
    const accepted = Array.from(filesList).filter(isAcceptedFile);
    const droppedByType = filesList.length - accepted.length;

    // Cap: never exceed MAX_ATTACHMENTS in total.
    const remaining = MAX_ATTACHMENTS - attachments.length - compressingFiles.size;
    if (remaining <= 0) {
      setValidationErrors([{ field: 'attachments', message: `Max ${MAX_ATTACHMENTS} attachments` }]);
      setTimeout(() => setValidationErrors([]), 5000);
      if (inputEl) inputEl.value = '';
      return;
    }
    const toProcess = accepted.slice(0, remaining);
    const droppedByCap = accepted.length - toProcess.length;

    if (droppedByType > 0 || droppedByCap > 0) {
      const parts: string[] = [];
      if (droppedByType > 0) parts.push(`${droppedByType} unsupported`);
      if (droppedByCap > 0) parts.push(`${droppedByCap} over ${MAX_ATTACHMENTS}-file cap`);
      setValidationErrors([{ field: 'attachments', message: `Skipped: ${parts.join(', ')}` }]);
      setTimeout(() => setValidationErrors([]), 5000);
    }

    // Mark each file as "compressing" while we run it through the helper.
    setCompressingFiles(prev => {
      const next = new Set(prev);
      toProcess.forEach((file, i) => next.add(`${i}·${file.name}`));
      return next;
    });

    // Compress in parallel; each promise individually appends + clears its compressing state.
    await Promise.all(
      toProcess.map(async (file, index) => {
        try {
          const data = await compressImageToDataUrl(file);
          if (generationRef.current !== generation) return;
          setAttachments(prev => [...prev, {
            name: file.name,
            type: file.type.startsWith('image/') ? 'image/jpeg' : file.type,
            data,
          }]);
        } catch {
          if (generationRef.current === generation) {
            setValidationErrors([{ field: 'attachments', message: 'A file could not be read. Choose another file.' }]);
          }
        } finally {
          setCompressingFiles(prev => {
            const next = new Set(prev);
            next.delete(`${index}·${file.name}`);
            return next;
          });
        }
      })
    );

    if (inputEl) inputEl.value = '';
  }, [attachments.length, compressingFiles.size]);

  const appendAttachmentFromDataUrl = useCallback((dataUrl: string, name?: string) => {
    setAttachments(prev => {
      if (prev.length >= MAX_ATTACHMENTS) {
        setValidationErrors([{ field: 'attachments', message: `Max ${MAX_ATTACHMENTS} attachments` }]);
        setTimeout(() => setValidationErrors([]), 5000);
        return prev;
      }
      return [...prev, {
        name: name ?? `camera-${Date.now()}.jpg`,
        type: 'image/jpeg',
        data: dataUrl,
      }];
    });
  }, []);

  const abort = useCallback(() => {
    controllerRef.current?.abort();
  }, []);

  const send = useCallback(async (text: string, attachmentsOverride?: CoachAttachment[], onAccepted?: () => void) => {
    const messageText = text.trim();
    const filesToSend = attachmentsOverride ?? attachments;
    if (!messageText && filesToSend.length === 0) return;
    // React's busy state updates on the next render. The controller is the
    // synchronous admission lock, including callbacks captured by an older render.
    if (isStreaming || controllerRef.current || compressingFiles.size || !_isChatLoaded) return;

    // Precheck: total attachment payload must fit under server's 10 MB limit
    // with headroom for message + thread history + snapshot + IDs.
    const totalAttachmentBytes = filesToSend.reduce((sum, a) => sum + a.data.length, 0);
    if (totalAttachmentBytes > PAYLOAD_BUDGET_BYTES) {
      setValidationErrors([{
        field: 'attachments',
        message: 'Attachments are too large. Try fewer files or a smaller photo.',
      }]);
      setTimeout(() => setValidationErrors([]), 5000);
      return;
    }

    const history = confirmedHistory(msgs);
    const body = coachRequestBody({
      userId, message: messageText || '(analyzing files)', snapshotId,
      coachSnapshotId, strategyId, conversationId: conversationIdRef?.current ?? undefined,
      attachments: filesToSend,
      snapshot: snapshot ? {
        city: snapshot.city, state: snapshot.state, timezone: snapshot.timezone,
        hour: snapshot.hour, day_part_key: snapshot.day_part_key,
      } : undefined,
      strategyReady,
    }, history);
    if (!body) {
      setValidationErrors([{ field: 'message', message: 'Shorten the question or attach fewer files.' }]);
      setTimeout(() => setValidationErrors([]), 5000);
      return;
    }
    const controller = new AbortController();
    controllerRef.current = controller;
    // A first location receipt can restore earlier turns during this request.
    // Update this exact reply even if its index moves.
    let currentReply: ChatMessage = { role: 'assistant', content: '', delivery: 'pending' };
    const writeReply = (content: string, delivery?: ChatMessage['delivery']) => {
      const prior = currentReply;
      currentReply = { role: 'assistant', content, ...(delivery && { delivery }) };
      setMsgs(previous => previous.map(m => m === prior ? currentReply : m));
    };
    onAccepted?.();
    if (!attachmentsOverride) setAttachments([]);
    setMsgs(m => [...m, { role: 'user', content: messageText || '(uploaded files)', attachments: filesToSend },
      currentReply]);
    setIsStreaming(true);
    const panel = messagesEndRef.current?.parentElement;
    if (panel) panel.scrollTop = panel.scrollHeight;

    // Identity fence (2026-09-11): everything after an await checks `stale()`.
    const generation = ++generationRef.current;
    const stale = () => generation !== generationRef.current;
    const token = localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN);

    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }
      // Include the stream body in the deadline. A proxy may return 200
      // without ever delivering the final event.
      const reply = await withRequestDeadline(controller.signal, 195_000, 'coach_timeout', async signal => {
        const res = await fetch(API_ROUTES.CHAT.SEND, {
          method: 'POST', headers, signal, body,
        });
        if (stale() || signal.aborted) return;
        if (!res.ok) {
          const raw = await res.text();
          if (stale() || signal.aborted) return;
          let data: { code?: string; message?: string } = {};
          try { data = JSON.parse(raw); } catch { /* proxy response */ }
          const error = data?.code === 'missing_timezone' ? 'Refresh Coach location to add your local time.'
            : res.status === 413 || data?.code === 'payload_too_large' ? 'Try a smaller photo or fewer attachments.'
              : res.status === 401 ? 'Sign in again to use Coach.'
                : res.status === 429 ? 'Coach is busy. Try again in a minute.'
                  : data?.message ? `Sorry—chat failed: ${data.message}` : 'Coach couldn’t connect. Try again in a moment.';
          return { text: '', completion: { done: true, error } as DonePayloadMeta };
        }

        let text = '';
        let completion: DonePayloadMeta | undefined;
        for await (const event of readCoachEvents(res.body)) {
          if (stale() || signal.aborted || token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
          if (event.error) return { text: '', completion: { ...event, done: true } };
          if (completion) continue;
          if (event.delta) {
            text += event.delta;
            writeReply(text, 'pending');
            setTimeout(scrollToBottom, 10);
            onStreamDelta?.(event.delta);
          }
          if (event.done) completion = event;
        }
        return { text, completion };
      });

      if (stale() || !reply || token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
      const { completion } = reply;
      let displayText = confirmedCoachReply(reply.text, completion);
      if (!completion?.done || completion.error || !displayText.trim()) {
        writeReply(displayText.trim() || 'Coach returned an empty reply. Please try again.', 'failed');
        return;
      }
      const publishReply = () => writeReply(displayText);
      publishReply();
      applyDonePayload(completion, {
        onNotesSaved,
        onActionError: (errors) => {
          setValidationErrors(errors.map(message => ({ field: 'action', message })));
          setTimeout(() => setValidationErrors([]), 8000);
        },
      });
      if (coachRefreshRequested(completion) && onRefreshCoachSnapshot && !controller.signal.aborted &&
          token === localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) {
        try {
          const refreshedId = await onRefreshCoachSnapshot();
          if (stale() || controller.signal.aborted || token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
          if (typeof refreshedId === 'string' && refreshedId) {
            await askCoachBrain({ userId, authToken: token, snapshotId, coachSnapshotId: refreshedId, snapshot,
              conversationId: completion?.conversation_id || conversationIdRef?.current || undefined,
              threadHistory: [...history, { role: 'user', content: messageText || '(uploaded files)', attachments: filesToSend }, { role: 'assistant', content: displayText }],
              signal: controller.signal, source: 'typed', answerOnly: true, contextRefreshContinuation: true,
              onBrainAnswer: answer => {
                if (stale() || controller.signal.aborted || token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
                displayText += `\n\n${answer}`;
                publishReply();
              },
            }, `Use the newly saved Coach snapshot to finish answering this question: ${messageText}`);
          } else if (typeof refreshedId === 'object') {
            displayText += '\n\n' + coachRefreshNotice(refreshedId);
            publishReply();
          }
        } catch {
          if (stale() || controller.signal.aborted || token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
          displayText += '\n\nCoach could not complete the answer with refreshed context. Check the location status and ask again.';
          publishReply();
        }
      }
      if (stale() || controller.signal.aborted || token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
      onStreamComplete?.(displayText, { userMessage: messageText });
      // Refresh setup after publishing the confirmed reply: a new rules version
      // can retire the admitted Strategy and change this Coach's snapshot props.
      if (completion && !stale() && !controller.signal.aborted &&
          token === localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) {
        applyDonePayload(completion, { onOfferRulesSaved });
      }
    } catch (err: unknown) {
      if (stale()) return;
      if (token !== localStorage.getItem(STORAGE_KEYS.AUTH_TOKEN)) return;
      const message = controller.signal.aborted ? 'Reply stopped.'
        : err instanceof Error && err.message === 'coach_timeout' ? 'Coach took too long to reply.' : 'Connection interrupted.';
      writeReply(`${message} Check saved changes before trying again.`, 'failed');
    } finally {
      // Fenced: a stale stream's teardown must not reset a newer stream's flag;
      // the identity-change cleanup already cleared it for the stale one.
      if (!stale()) {
        if (controllerRef.current === controller) controllerRef.current = null;
        setIsStreaming(false);
      }
    }
  }, [
    attachments,
    compressingFiles.size,
    _isChatLoaded,
    isStreaming,
    msgs,
    userId,
    snapshotId,
    coachSnapshotId,
    strategyId,
    snapshot,
    strategyReady,
    setMsgs,
    scrollToBottom,
    onNotesSaved,
    onOfferRulesSaved,
    onRefreshCoachSnapshot,
    onStreamComplete,
    onStreamDelta,
  ]);

  return {
    threadIdentity,
    messages: msgs,
    setMessages: setMsgs,
    isMessagesLoaded: _isChatLoaded,
    isStreaming,
    send,
    abort,
    validationErrors,
    attachments,
    setAttachments,
    fileInputRef,
    folderInputRef,
    cameraInputRef,
    handleFileSelect,
    appendAttachmentFromDataUrl,
    compressingFiles,
    messagesEndRef,
  };
}
