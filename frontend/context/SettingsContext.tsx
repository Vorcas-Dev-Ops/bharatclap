"use client";

import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { apiClient } from '@/config/api';
import {
  normalizePlatformSettings,
  type NormalizedPlatformSettings,
  type SocialLinks,
  type LegalDocMeta,
} from '@/utils/platformSettings';

// Re-exported so existing `import { SocialLinks, LegalDocMeta } from "@/context/SettingsContext"` keeps working.
export type { SocialLinks, LegalDocMeta };

export interface SupportStatus {
  status: "Available" | "Busy" | "Closed" | "Holiday";
  badge: string;
  textColor: string;
  bgColor: string;
  expectedResponseTime: string;
}

interface SettingsContextType {
  companyName: string;
  platformName: string;
  supportEmail: string;
  businessEmail: string;
  platformLogo: string;
  supportPhone: string;
  companyAddress: string;
  workingHours: string;
  gstNumber: string;
  appVersion: string;
  buildNumber: string;
  emergencyContact: string;
  socialLinks: SocialLinks;
  policiesVersion: string;
  lastUpdated: string;
  legalDocuments: Record<string, LegalDocMeta>;
  supportStatusMode: 'auto' | 'manual';
  manualSupportStatus: 'Open' | 'Busy' | 'Closed' | 'Holiday';
  supportStatus: SupportStatus;
  loading: boolean;
  refreshSettings: () => Promise<void>;
}

// Safe defaults, used when the server fetch produced nothing.
const FALLBACK = normalizePlatformSettings(null);

const computeSupportStatus = (mode: 'auto' | 'manual', manualStatus: 'Open' | 'Busy' | 'Closed' | 'Holiday'): SupportStatus => {
  if (mode === 'manual') {
    switch (manualStatus) {
      case 'Open':
        return {
          status: "Available",
          badge: "🟢 Available Now",
          textColor: "text-emerald-700",
          bgColor: "bg-emerald-100 border-emerald-200",
          expectedResponseTime: "Instant / Under 1 min",
        };
      case 'Busy':
        return {
          status: "Busy",
          badge: "🟡 High Call Volume",
          textColor: "text-amber-700",
          bgColor: "bg-amber-100 border-amber-200",
          expectedResponseTime: "2 to 5 minutes",
        };
      case 'Holiday':
        return {
          status: "Holiday",
          badge: "🏖️ Closed for Holiday",
          textColor: "text-purple-700",
          bgColor: "bg-purple-100 border-purple-200",
          expectedResponseTime: "Reopens next working day",
        };
      case 'Closed':
      default:
        return {
          status: "Closed",
          badge: "🔴 Lines Closed (Emergency Active)",
          textColor: "text-red-700",
          bgColor: "bg-red-100 border-red-200",
          expectedResponseTime: "Reopens at 8:00 AM IST",
        };
    }
  }

  const now = new Date();
  const utcMs = now.getTime() + (now.getTimezoneOffset() * 60000);
  const istTime = new Date(utcMs + (330 * 60000));
  const hour = istTime.getHours();

  if (hour >= 8 && hour < 22) {
    if ((hour >= 10 && hour <= 12) || (hour >= 17 && hour <= 19)) {
      return {
        status: "Busy",
        badge: "🟡 High Call Volume",
        textColor: "text-amber-700",
        bgColor: "bg-amber-100 border-amber-200",
        expectedResponseTime: "2 to 5 minutes",
      };
    }
    return {
      status: "Available",
      badge: "🟢 Available Now",
      textColor: "text-emerald-700",
      bgColor: "bg-emerald-100 border-emerald-200",
      expectedResponseTime: "Instant / Under 1 min",
    };
  }

  return {
    status: "Closed",
    badge: "🔴 Lines Closed (Emergency Active)",
    textColor: "text-red-700",
    bgColor: "bg-red-100 border-red-200",
    expectedResponseTime: "Reopens at 8:00 AM IST",
  };
};

const SettingsContext = createContext<SettingsContextType>({
  ...FALLBACK,
  supportStatus: computeSupportStatus(FALLBACK.supportStatusMode, FALLBACK.manualSupportStatus),
  loading: true,
  refreshSettings: async () => {},
});

export const SettingsProvider = ({
  initialSettings,
  children,
}: {
  initialSettings?: NormalizedPlatformSettings | null;
  children: ReactNode;
}) => {
  // Seed from the server-fetched settings so the first paint (and hydration)
  // already carry the real logo/name. Falls back to defaults if absent.
  const seed = initialSettings ?? FALLBACK;

  const [companyName, setCompanyName] = useState(seed.companyName);
  const [platformName, setPlatformName] = useState(seed.platformName);
  const [supportEmail, setSupportEmail] = useState(seed.supportEmail);
  const [businessEmail, setBusinessEmail] = useState(seed.businessEmail);
  const [platformLogo, setPlatformLogo] = useState(seed.platformLogo);
  const [supportPhone, setSupportPhone] = useState(seed.supportPhone);
  const [companyAddress, setCompanyAddress] = useState(seed.companyAddress);
  const [workingHours, setWorkingHours] = useState(seed.workingHours);
  const [gstNumber, setGstNumber] = useState(seed.gstNumber);
  const [appVersion, setAppVersion] = useState(seed.appVersion);
  const [buildNumber, setBuildNumber] = useState(seed.buildNumber);
  const [emergencyContact, setEmergencyContact] = useState(seed.emergencyContact);
  const [socialLinks, setSocialLinks] = useState<SocialLinks>(seed.socialLinks);
  const [policiesVersion, setPoliciesVersion] = useState(seed.policiesVersion);
  const [lastUpdated, setLastUpdated] = useState(seed.lastUpdated);
  const [legalDocuments, setLegalDocuments] = useState<Record<string, LegalDocMeta>>(seed.legalDocuments);
  const [supportStatusMode, setSupportStatusMode] = useState<'auto' | 'manual'>(seed.supportStatusMode);
  const [manualSupportStatus, setManualSupportStatus] = useState<'Open' | 'Busy' | 'Closed' | 'Holiday'>(seed.manualSupportStatus);
  const [supportStatus, setSupportStatus] = useState<SupportStatus>(computeSupportStatus(seed.supportStatusMode, seed.manualSupportStatus));
  const [loading, setLoading] = useState(false);

  // Client-side refresh keeps live values current after the server render and
  // backs the admin "save" flow (refreshSettings).
  const fetchSettings = async (): Promise<void> => {
    try {
      const res = await apiClient.get('/v1/public/settings', { silent: true });
      const s = normalizePlatformSettings(res.data);

      setCompanyName(s.companyName);
      setPlatformName(s.platformName);
      setSupportEmail(s.supportEmail);
      setBusinessEmail(s.businessEmail);
      setPlatformLogo(s.platformLogo);
      setSupportPhone(s.supportPhone);
      setCompanyAddress(s.companyAddress);
      setWorkingHours(s.workingHours);
      setGstNumber(s.gstNumber);
      setAppVersion(s.appVersion);
      setBuildNumber(s.buildNumber);
      setEmergencyContact(s.emergencyContact);
      setSocialLinks(s.socialLinks);
      setPoliciesVersion(s.policiesVersion);
      setLastUpdated(s.lastUpdated);
      setLegalDocuments(s.legalDocuments);
      setSupportStatusMode(s.supportStatusMode);
      setManualSupportStatus(s.manualSupportStatus);
      setSupportStatus(computeSupportStatus(s.supportStatusMode, s.manualSupportStatus));
    } catch {
      // Keep current platform settings silently on background error
    }
  };

  useEffect(() => {
    fetchSettings();

    const interval = setInterval(() => {
      setSupportStatus(computeSupportStatus(supportStatusMode, manualSupportStatus));
    }, 60000);
    return () => clearInterval(interval);
  }, [supportStatusMode, manualSupportStatus]);

  return (
    <SettingsContext.Provider
      value={{
        companyName,
        platformName,
        supportEmail,
        businessEmail,
        platformLogo,
        supportPhone,
        companyAddress,
        workingHours,
        gstNumber,
        appVersion,
        buildNumber,
        emergencyContact,
        socialLinks,
        policiesVersion,
        lastUpdated,
        legalDocuments,
        supportStatusMode,
        manualSupportStatus,
        supportStatus,
        loading,
        refreshSettings: fetchSettings,
      }}
    >
      {children}
    </SettingsContext.Provider>
  );
};

export const useSettings = () => useContext(SettingsContext);
