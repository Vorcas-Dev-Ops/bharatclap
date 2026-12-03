"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from '@/config/api';

export interface FinanceFetchState<T> {
  data: T | null;
  loading: boolean;
  // HTTP status of the last failure (401/403 auth, 503 unavailable, 5xx error).
  errorStatus: number | null;
  errorMessage: string | null;
  refetch: () => void;
}

// Fetches a Finance & Revenue BFF endpoint. The axios instance auto-attaches the
// admin bearer. We keep the HTTP status so a page can tell an authorization
// denial (401/403) apart from an unavailable source or a transient error — an
// auth failure is never rendered as an empty/zero report (acceptance gate 9).
export function useFinanceData<T>(path: string, params: Record<string, string>, enabled = true): FinanceFetchState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const paramsKey = JSON.stringify(params);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const run = useCallback(async () => {
    if (!enabled) return;
    try {
      setLoading(true);
      setErrorStatus(null);
      setErrorMessage(null);
      const res = await apiClient.get(path, { params });
      if (!mounted.current) return;
      setData((res.data?.data ?? null) as T);
    } catch (err: any) {
      if (!mounted.current) return;
      const status = err?.response?.status ?? null;
      setErrorStatus(status);
      setErrorMessage(err?.response?.data?.message || err?.userMessage || 'Failed to load finance data.');
      setData(null);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [path, paramsKey, enabled]);

  useEffect(() => {
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);

  return { data, loading, errorStatus, errorMessage, refetch: run };
}
