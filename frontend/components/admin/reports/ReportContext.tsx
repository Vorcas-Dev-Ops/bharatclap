"use client";

import React, { createContext, useContext, useState, useEffect } from 'react';
import { authFetch } from '@/utils/authFetch';
import { API_URL } from '@/config/api';
import { downloadCsv, type CsvCell } from '@/lib/csv';

interface ReportContextType {
  data: any;
  loading: boolean;
  filters: {
    dateRange: string;
    startDate: string;
    endDate: string;
  };
  setFilters: React.Dispatch<React.SetStateAction<{
    dateRange: string;
    startDate: string;
    endDate: string;
  }>>;
  exportReport: (format: 'pdf' | 'csv') => void;
}

const ReportContext = createContext<ReportContextType | undefined>(undefined);

export const ReportProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [filters, setFilters] = useState({
    dateRange: 'Last 30 Days',
    startDate: '',
    endDate: ''
  });
  
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchReportData = async () => {
      setLoading(true);
      try {
        const params = new URLSearchParams({
          dateRange: filters.dateRange,
          startDate: filters.startDate,
          endDate: filters.endDate
        });

        const res = await authFetch(`${API_URL}/admin/reports?${params}`);
        
        if (!res.ok) throw new Error('Failed to fetch report data');
        
        const result = await res.json();
        setData(result);
      } catch (err) {
        console.error('Error fetching report data:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchReportData();
  }, [filters]);

  const exportReport = (format: 'pdf' | 'csv') => {
    if (!data) return;

    if (format === 'pdf') {
      window.print();
      return;
    }

    if (format === 'csv') {
      const rows: CsvCell[][] = [];
      const addSection = (title: string, metrics: [string, CsvCell][]) => {
        rows.push(
          [title, '', ''],
          ['', 'Metric', 'Value'],
          ...metrics.map(([key, value]) => ['', key, value] as CsvCell[]),
          ['', '', '']
        );
      };

      addSection("REVENUE ANALYTICS", [
        ["Total Revenue", data.revenue?.total || 0],
        ["Commission Earned", data.revenue?.commission || 0],
        ["Provider Earnings", data.revenue?.providerEarnings || 0],
        ["Net Platform Profit", data.revenue?.netProfit || 0],
      ]);
      addSection("BOOKING ANALYTICS", [
        ["Total Bookings", data.booking?.total || 0],
        ["Completed %", (data.booking?.completedPct || 0).toFixed(1)],
        ["Cancelled %", (data.booking?.cancelledPct || 0).toFixed(1)],
        ["Pending %", (data.booking?.pendingPct || 0).toFixed(1)],
      ]);
      addSection("PROVIDER ANALYTICS", [
        ["Top Earning Providers", data.provider?.topEarning?.amount || 0],
        ["Most Booked Providers", data.provider?.mostBooked?.bookings || 0],
        ["Highest Rated Providers", data.provider?.highestRated?.rating || 0],
        ["Inactive Providers", data.provider?.inactiveCount || 0],
      ]);
      addSection("CUSTOMER ANALYTICS", [
        ["New Customers", data.customer?.new || 0],
        ["Repeat Customers", data.customer?.repeat || 0],
        ["Top Spending Customers", data.customer?.topSpender?.amount || 0],
      ]);
      addSection("REFUND ANALYTICS", [
        ["Refund Rate", data.refund?.rate || 0],
        ["Refund Amount", data.refund?.totalAmount || 0],
      ]);
      addSection("COMMISSION ANALYTICS", [["Total Commission Earned", data.commission?.total || 0]]);

      rows.push(['RAW CHART DATA', '', '']);
      rows.push(['REVENUE TREND', '', ''], ['', 'Date', 'Revenue']);
      (data.revenue?.trend || []).forEach((t: any) => rows.push(['', t.name, t.revenue]));
      rows.push(['', '', ''], ['REVENUE BY CATEGORY', '', ''], ['', 'Category', 'Revenue']);
      (data.revenue?.byCategory || []).forEach((c: any) => rows.push(['', c.name, c.value]));
      rows.push(['', '', ''], ['BOOKINGS BY DAY', '', ''], ['', 'Date', 'Bookings']);
      (data.booking?.trend || []).forEach((t: any) => rows.push(['', t.name, t.bookings]));
      rows.push(['', '', ''], ['PEAK BOOKING HOURS', '', ''], ['', 'Hour', 'Bookings']);
      (data.booking?.peakHours || []).forEach((h: any) => rows.push(['', h.hour, h.bookings]));
      rows.push(['', '', ''], ['REFUND AMOUNT TREND', '', ''], ['', 'Date', 'Refund Amount']);
      (data.refund?.trend || []).forEach((t: any) => rows.push(['', t.name, t.amount]));

      downloadCsv(`bharatclap_report_${new Date().toISOString().split('T')[0]}.csv`, ['Section', 'Metric', 'Value'], rows);
    }
  };

  return (
    <ReportContext.Provider value={{ data, loading, filters, setFilters, exportReport }}>
      {children}
    </ReportContext.Provider>
  );
};

export const useReportContext = () => {
  const context = useContext(ReportContext);
  if (context === undefined) {
    throw new Error('useReportContext must be used within a ReportProvider');
  }
  return context;
};
