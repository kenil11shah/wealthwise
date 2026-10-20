import { Suspense } from 'react';
import { AuthForm } from './auth-form';

export default function AuthPage() {
  return (
    <Suspense>
      <AuthForm googleEnabled={!!process.env.GOOGLE_CLIENT_ID} />
    </Suspense>
  );
}
