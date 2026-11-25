import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/contexts/auth-context';

interface LoginRecoveryActionsProps {
  submitting?: boolean;
  onRetry?: () => Promise<void>;
  onCancel?: () => Promise<void>;
}

export function LoginRecoveryActions({ submitting = false, onRetry, onCancel }: LoginRecoveryActionsProps) {
  const { pendingLoginCount, loginRecoveryBusy, loginRecoveryError, loginCancellationPending,
    recoverLogin, cancelPendingLogin } = useAuth();
  const showRecovery = !submitting || loginCancellationPending;
  return <div className="space-y-3 text-sm text-gray-700">
    {showRecovery && <>
      <p className="font-medium text-gray-900">{loginCancellationPending ? 'Finish cancelling sign-in' : 'Check your sign-in'}</p>
      {pendingLoginCount > 1 && <p>{pendingLoginCount} sign-in attempts need checking. Each will be handled separately.</p>}
      {loginRecoveryError && <p role="alert">{loginRecoveryError}</p>}
      {loginRecoveryBusy && <p role="status">Checking your sign-in…</p>}
      <Button type="button" variant="outline" className="w-full" disabled={loginRecoveryBusy} onClick={() => { void (onRetry ?? recoverLogin)(); }}>
        {loginRecoveryBusy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
        {loginRecoveryBusy ? 'Checking…' : 'Try again'}
      </Button>
    </>}
    {!loginCancellationPending && <Button type="button" variant="outline" className="w-full" onClick={() => { void (onCancel ?? cancelPendingLogin)(); }}>Cancel sign-in</Button>}
  </div>;
}
