"use client";

import React from 'react';
import Badge from '../common/Badge';

interface StatusBadgeProps {
  status: string;
}

const StatusBadge: React.FC<StatusBadgeProps> = ({ status = '' }) => {
  const s = status.toLowerCase();
  
  const variants: Record<string, 'info' | 'warning' | 'success' | 'danger'> = {
    pending: 'warning',
    provider_searching: 'warning',
    slot_hold: 'warning',
    payment_pending: 'warning',
    assigned: 'info',
    accepted: 'info',
    confirmed: 'info',
    in_progress: 'info',
    waiting_start_otp: 'warning',
    waiting_end_otp: 'warning',
    service_completed: 'warning',
    completed: 'success',
    cancelled: 'danger',
    rejected: 'danger',
    payment_failed: 'danger',
    no_availability: 'danger',
    unassigned_timeout: 'danger',
    expired: 'danger',
  };

  const labels: Record<string, string> = {
    pending: 'Pending',
    provider_searching: 'Searching Partner',
    slot_hold: 'Slot Reserved',
    payment_pending: 'Payment In Progress',
    assigned: 'Assigned',
    accepted: 'Accepted',
    confirmed: 'Confirmed',
    in_progress: 'In Progress',
    waiting_start_otp: 'Waiting Start OTP',
    waiting_end_otp: 'Waiting End OTP',
    service_completed: 'Payment Pending',
    completed: 'Completed',
    cancelled: 'Cancelled',
    rejected: 'Rejected',
    payment_failed: 'Payment Failed',
    no_availability: 'No Availability',
    unassigned_timeout: 'No Partner Found',
    expired: 'Expired',
  };

  return (
    <Badge variant={variants[s] || 'info'} size="sm" rounded>
      {labels[s] || status}
    </Badge>
  );
};

export default StatusBadge;
