import { useEffect } from 'react';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/auth-context';

interface LoginRecoveryActionsProps {
  submitting?: boolean;
  onRetry?: () => Promise<void>;
  onCancel?: () => Promise<void>;
}

export function LoginRecoveryActions({ submitting = false, onRetry, onCancel }: LoginRecoveryActionsProps) {
  const { pendingLoginCount, loginRecoveryBusy, autoRecoverLogin, loginRecoveryError, loginCancellationPending,
    recoverLogin, cancelPendingLogin } = useAuth();
  const retry = onRetry ?? recoverLogin;
  useEffect(() => {
    if (!autoRecoverLogin || submitting) return;
    const timer = window.setTimeout(() => { void retry(); }, 750);
    return () => window.clearTimeout(timer);
  }, [autoRecoverLogin, submitting, retry]);
  const showRecovery = !submitting || loginCancellationPending;
  return <div className="space-y-3 text-sm text-slate-700">
    {showRecovery && autoRecoverLogin && <p role="status">Checking your sign-in…</p>}
    {showRecovery && !autoRecoverLogin && <>
      <p className="font-medium text-slate-900">{loginCancellationPending ? 'Finish cancelling sign-in' : 'Check your sign-in'}</p>
      {pendingLoginCount > 1 && <p>{pendingLoginCount} sign-in attempts need checking. Each will be handled separately.</p>}
      {loginRecoveryError && <p role="alert" className="text-red-700">{loginRecoveryError}</p>}
      {loginRecoveryBusy && <p role="status">Checking your sign-in…</p>}
      <Button type="button" variant="outline" className="w-full border-slate-300 bg-white text-slate-800 hover:bg-blue-50 hover:text-blue-800 disabled:bg-slate-100 disabled:text-slate-600 disabled:opacity-100" disabled={loginRecoveryBusy} onClick={() => { void retry(); }}>
        {loginRecoveryBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        {loginRecoveryBusy ? 'Checking…' : 'Try again'}
      </Button>
    </>}
    {!loginCancellationPending && <Button type="button" variant="outline" className="w-full border-slate-300 bg-white text-slate-800 hover:bg-blue-50 hover:text-blue-800 disabled:bg-slate-100 disabled:text-slate-600 disabled:opacity-100" onClick={() => { void (onCancel ?? cancelPendingLogin)(); }}>Cancel sign-in</Button>}
  </div>;
}
