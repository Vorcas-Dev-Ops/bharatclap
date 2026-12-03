import React from 'react';
import LoginComponent from '@/components/login/login';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Login — BharatClap',
  description: 'Sign in to your BharatClap account to manage bookings and home service requests.',
  path: '/login',
  noIndex: true,
});

const LoginPage = () => {
    return <LoginComponent />;
};

export default LoginPage;
