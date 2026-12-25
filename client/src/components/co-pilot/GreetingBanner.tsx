import { useAuth } from '@/contexts/auth-context';

export function GreetingBanner({ holiday }: { holiday?: string | null }) {
  const { profile } = useAuth();
  const name = profile?.nickname || profile?.firstName;
  const hasHoliday = holiday && holiday !== 'none';
  if (!hasHoliday && !name) return null;
  return (
    <p className="mb-2 break-words text-sm font-medium text-slate-600 dark:text-slate-300" data-testid={hasHoliday ? 'holiday-banner' : 'greeting-banner'}>
      {hasHoliday ? `Happy ${holiday}` : 'Welcome'}{name && `, ${name}`}
    </p>
  );
}

export default GreetingBanner;
