import ForgotPasswordForm from '@/components/login/ForgotPasswordForm';
import { App } from 'antd';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Reset Password — BharatClap',
  description: 'Reset your BharatClap account password securely.',
  path: '/forgot-password',
  noIndex: true,
});

export default function ForgotPasswordPage() {
  return (
    <App>
      <ForgotPasswordForm />
    </App>
  );
}
