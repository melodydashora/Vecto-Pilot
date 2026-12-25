// client/src/pages/auth/ResetPasswordPage.tsx
// Reset password form - handles both token (email) and code (SMS) flows

import { useState, useEffect } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage, FormDescription } from '@/components/ui/form';
import { InputOTP, InputOTPGroup, InputOTPSlot } from '@/components/ui/input-otp';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Loader2, CheckCircle, ArrowLeft } from 'lucide-react';
import { API_ROUTES } from '@/constants/apiRoutes';

const codeSlotClass = 'w-8 min-[380px]:w-10 rounded-md border bg-white border-slate-400 text-slate-900 [&_.animate-caret-blink]:bg-slate-900';

// September 13, 2026: token links omit SMS identity fields; validate only the active flow.
const resetPasswordSchema = (isTokenReset: boolean) => z.object({
  code: isTokenReset ? z.string().optional() : z.string().regex(/^\d{6}$/, 'Enter the 6-digit code'),
  email: isTokenReset ? z.string().optional() : z.string().email('Please enter a valid email'),
  newPassword: z.string()
    .min(8, 'Password must be at least 8 characters')
    .regex(/[A-Z]/, 'Password must contain at least one uppercase letter')
    .regex(/[a-z]/, 'Password must contain at least one lowercase letter')
    .regex(/[0-9]/, 'Password must contain at least one number'),
  confirmPassword: z.string(),
}).refine(data => data.newPassword === data.confirmPassword, {
  message: "Passwords don't match",
  path: ['confirmPassword'],
});

type ResetPasswordFormData = z.infer<ReturnType<typeof resetPasswordSchema>>;

export default function ResetPasswordPage() {
  const _navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token');

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  // Determine if this is a token-based (email) or code-based (SMS) reset
  const isTokenReset = !!token;

  const form = useForm<ResetPasswordFormData>({
    resolver: zodResolver(resetPasswordSchema(isTokenReset)),
    defaultValues: {
      code: '',
      email: '',
      newPassword: '',
      confirmPassword: '',
    },
  });

  // If we have a token, we don't need the code or email
  useEffect(() => {
    if (token) {
      // Optionally validate the token on mount
    }
  }, [token]);

  const onSubmit = async (data: ResetPasswordFormData) => {
    setIsLoading(true);
    setError(null);

    try {
      const body = token
        ? { token, newPassword: data.newPassword }
        : { code: data.code, email: data.email, newPassword: data.newPassword };

      const response = await fetch(API_ROUTES.AUTH.RESET_PASSWORD, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const result = await response.json();

      if (!response.ok) {
        setError(result.message || result.error || 'Failed to reset password');
      } else {
        setSuccess(true);
      }
    } catch (err) {
      console.error('[auth] Reset password error:', err);
      setError('Network error. Please try again.');
    }

    setIsLoading(false);
  };

  if (success) {
    return (
      <div className="min-h-dvh flex flex-col items-center justify-center bg-slate-50 dark:bg-slate-950 p-4 overflow-y-auto">
        <Card className="w-full max-w-md bg-white text-slate-900 border-blue-100 shadow-lg">
          <CardHeader className="text-center">
            <div className="mx-auto mb-4 w-16 h-16 bg-gradient-to-br from-green-700 to-emerald-700 rounded-full flex items-center justify-center">
              <CheckCircle className="w-8 h-8 text-white" />
            </div>
            <CardTitle className="text-2xl text-slate-900">Password Reset!</CardTitle>
            <CardDescription className="text-slate-600">
              Your password has been successfully reset. You can now sign in with your new password.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Link to="/auth/sign-in">
              <Button
                className="w-full bg-gradient-to-br from-blue-600 to-violet-600 hover:from-blue-700 hover:to-violet-700 text-white disabled:bg-none disabled:bg-slate-100 disabled:text-slate-600 disabled:opacity-100"
              >
                Sign In
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-dvh flex flex-col items-center justify-center bg-slate-50 dark:bg-slate-950 p-4 overflow-y-auto">
      <Card className="w-full max-w-md bg-white text-slate-900 border-blue-100 shadow-lg">
        <CardHeader className="text-center">
          <div className="mx-auto mb-4 w-16 h-16 bg-gradient-to-br from-blue-600 to-violet-600 rounded-full flex items-center justify-center">
            <span className="text-2xl font-bold text-white">VP</span>
          </div>
          <CardTitle className="text-2xl text-slate-900">Reset Password</CardTitle>
          <CardDescription className="text-slate-600">
            {isTokenReset
              ? 'Enter your new password below'
              : 'Enter the code sent to your phone and create a new password'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {error && (
            <Alert variant="destructive" className="mb-4">
              <AlertDescription>{error}</AlertDescription>
            </Alert>
          )}

          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
              {/* Only show code/email fields for SMS reset */}
              {!isTokenReset && (
                <>
                  <FormField
                    control={form.control}
                    name="email"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-slate-700">Email</FormLabel>
                        <FormControl>
                          <Input
                            type="email"
                            placeholder="driver@example.com"
                            className="bg-white border-slate-400 text-slate-900 placeholder:text-slate-600"
                            {...field}
                          />
                        </FormControl>
                        <FormMessage className="text-red-700" />
                      </FormItem>
                    )}
                  />

                  <FormField
                    control={form.control}
                    name="code"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel className="text-slate-700">Verification Code</FormLabel>
                        <FormControl>
                          <InputOTP
                            maxLength={6}
                            value={field.value}
                            onChange={field.onChange}
                          >
                            <InputOTPGroup className="gap-1 min-[380px]:gap-2">
                              <InputOTPSlot index={0} className={codeSlotClass} />
                              <InputOTPSlot index={1} className={codeSlotClass} />
                              <InputOTPSlot index={2} className={codeSlotClass} />
                              <InputOTPSlot index={3} className={codeSlotClass} />
                              <InputOTPSlot index={4} className={codeSlotClass} />
                              <InputOTPSlot index={5} className={codeSlotClass} />
                            </InputOTPGroup>
                          </InputOTP>
                        </FormControl>
                        <FormDescription className="text-slate-600 text-xs">
                          Enter the 6-digit code sent to your phone
                        </FormDescription>
                        <FormMessage className="text-red-700" />
                      </FormItem>
                    )}
                  />
                </>
              )}

              <FormField
                control={form.control}
                name="newPassword"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-slate-700">New Password</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        placeholder="Create a new password"
                        className="bg-white border-slate-400 text-slate-900 placeholder:text-slate-600"
                        {...field}
                      />
                    </FormControl>
                    <FormDescription className="text-slate-600 text-xs">
                      Min 8 chars, 1 uppercase, 1 lowercase, 1 number
                    </FormDescription>
                    <FormMessage className="text-red-700" />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="confirmPassword"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel className="text-slate-700">Confirm New Password</FormLabel>
                    <FormControl>
                      <Input
                        type="password"
                        placeholder="Confirm your new password"
                        className="bg-white border-slate-400 text-slate-900 placeholder:text-slate-600"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage className="text-red-700" />
                  </FormItem>
                )}
              />

              <Button
                type="submit"
                className="w-full bg-gradient-to-br from-blue-600 to-violet-600 hover:from-blue-700 hover:to-violet-700 text-white disabled:bg-none disabled:bg-slate-100 disabled:text-slate-600 disabled:opacity-100"
                disabled={isLoading}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Resetting...
                  </>
                ) : (
                  'Reset Password'
                )}
              </Button>
            </form>
          </Form>

          <div className="mt-6 text-center">
            <Link to="/auth/sign-in" className="text-blue-700 hover:text-blue-800 hover:underline text-sm">
              <ArrowLeft className="inline mr-1 h-4 w-4" />
              Back to Sign In
            </Link>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
