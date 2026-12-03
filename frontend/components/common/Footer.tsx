"use client";

import React from "react";
import Link from "next/link";
import { ShieldCheck, Mail, PhoneCall, MapPin } from "lucide-react";
import {
  FacebookFilled,
  TwitterOutlined,
  InstagramOutlined,
  LinkedinFilled,
  YoutubeFilled,
} from "@ant-design/icons";
import { useSettings } from "@/context/SettingsContext";

const exploreLinks = [
  { name: "How it works", href: "/#how-it-works" },
  { name: "About us", href: "/about" },
  { name: "All services", href: "/services" },
  { name: "Service categories", href: "/categories" },
  { name: "Contact us", href: "/contact" },
];

const providerLinks = [
  { name: "Join as a service provider", href: "/join-as-provider" },
  { name: "Provider login", href: "/provider/login" },
  { name: "Provider guidelines", href: "/provider-guidelines" },
  { name: "Community guidelines", href: "/community-guidelines" },
  { name: "Help and FAQs", href: "/help" },
];

const legalLinks = [
  { name: "Privacy policy (DPDP)", href: "/privacy" },
  { name: "Terms and conditions", href: "/terms" },
  { name: "Data rights request", href: "/data-rights" },
  { name: "Refund and cancellation", href: "/refund-policy" },
  { name: "Cookie policy", href: "/cookies" },
];

const LinkColumn = ({
  title,
  links,
}: {
  title: string;
  links: { name: string; href: string }[];
}) => (
  <div className="lg:col-span-2">
    <h3 className="text-[13px] font-medium text-[var(--home-dark-text)]">{title}</h3>
    <ul className="mt-4 space-y-2.5">
      {links.map((link) => (
        <li key={link.name}>
          <Link
            href={link.href}
            className="text-[13px] leading-snug transition-colors hover:text-[var(--home-dark-text)]!"
          >
            {link.name}
          </Link>
        </li>
      ))}
    </ul>
  </div>
);

/**
 * The back cover. Warm ink instead of slate, hairline rules instead of boxes,
 * and one accent left over from the page above: the phone number.
 */
const Footer = () => {
  const {
    companyName,
    platformName,
    supportEmail,
    supportPhone,
    companyAddress,
    workingHours,
    gstNumber,
    appVersion,
    buildNumber,
    socialLinks,
  } = useSettings();

  // ponytail: filter out unconfigured social links instead of rendering dead # hrefs
  const socialMap = [
    { icon: FacebookFilled, href: socialLinks?.facebook, name: "Facebook" },
    { icon: TwitterOutlined, href: socialLinks?.twitter, name: "Twitter" },
    { icon: InstagramOutlined, href: socialLinks?.instagram, name: "Instagram" },
    { icon: LinkedinFilled, href: socialLinks?.linkedin, name: "LinkedIn" },
    { icon: YoutubeFilled, href: socialLinks?.youtube, name: "YouTube" },
  ].filter((s) => s.href && s.href !== "#");

  return (
    <footer className="bg-[var(--home-dark)] pt-16 pb-8 text-[var(--home-dark-mute)]">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <div className="grid gap-x-8 gap-y-12 sm:grid-cols-2 lg:grid-cols-12">
          <div className="sm:col-span-2 lg:col-span-3">
            <Link
              href="/"
              aria-label={`${platformName} home`}
              className="text-[19px] font-semibold tracking-[-0.02em] text-[var(--home-dark-text)]!"
            >
              {platformName}
            </Link>

            <p className="mt-4 max-w-[30ch] text-[13px] leading-relaxed">
              Home repairs, cleaning and installation in Bengaluru, booked with
              verified professionals.
            </p>

            <p className="mt-5 flex items-center gap-2 text-[12.5px] text-[var(--home-dark-text)]">
              <ShieldCheck
                size={14}
                strokeWidth={1.75}
                className="text-[var(--home-dark-mute)]"
                aria-hidden
              />
              Verified professionals, every booking
            </p>

            {socialMap.length > 0 && (
              <div className="mt-6 flex items-center gap-2">
                {socialMap.map((social) => {
                  const Icon = social.icon;
                  return (
                    <a
                      key={social.name}
                      href={social.href!}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={social.name}
                      className="flex h-8 w-8 items-center justify-center rounded-md border border-[var(--home-dark-line)] transition-colors hover:border-[var(--home-dark-mute)] hover:text-[var(--home-dark-text)]!"
                    >
                      <Icon className="text-[13px]" />
                    </a>
                  );
                })}
              </div>
            )}
          </div>

          <LinkColumn title="Explore" links={exploreLinks} />
          <LinkColumn title="For professionals" links={providerLinks} />
          <LinkColumn title="Legal" links={legalLinks} />

          <div className="sm:col-span-2 lg:col-span-3">
            <h3 className="text-[13px] font-medium text-[var(--home-dark-text)]">
              Contact
            </h3>

            <ul className="mt-4 space-y-3 text-[13px]">
              <li>
                {supportPhone && (
                  <a
                    href={`tel:${supportPhone.replace(/[^0-9+]/g, "")}`}
                    aria-label={`Call ${platformName} support`}
                    className="inline-flex items-center gap-2.5 text-[14px] text-[var(--home-dark-text)]! transition-colors hover:text-white!"
                  >
                    <PhoneCall size={14} strokeWidth={1.75} aria-hidden />
                    <span className="home-tnum">{supportPhone}</span>
                  </a>
                )}
                <p className="mt-1.5 pl-[26px] text-[12.5px]">{workingHours}</p>
              </li>
              <li>
                <a
                  href={`mailto:${supportEmail}`}
                  className="inline-flex items-center gap-2.5 transition-colors hover:text-[var(--home-dark-text)]!"
                >
                  <Mail size={14} strokeWidth={1.75} aria-hidden />
                  {supportEmail}
                </a>
              </li>
              {companyAddress && (
                <li className="flex items-start gap-2.5 leading-relaxed">
                  <MapPin size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" aria-hidden />
                  <span>{companyAddress}</span>
                </li>
              )}
              <li className="flex items-start gap-2.5 text-[12.5px]">
                <ShieldCheck size={14} strokeWidth={1.75} className="mt-0.5 shrink-0" aria-hidden />
                <span>
                  Data protection officer{" "}
                  <a
                    href="mailto:dpo@bharatclap.in"
                    className="underline! underline-offset-2 transition-colors hover:text-[var(--home-dark-text)]!"
                  >
                    dpo@bharatclap.in
                  </a>
                </span>
              </li>
              {gstNumber && (
                <li className="home-tnum pl-[26px] text-[11.5px]">GST {gstNumber}</li>
              )}
            </ul>
          </div>
        </div>

        <div className="mt-14 flex flex-col gap-4 border-t border-[var(--home-dark-line)] pt-6 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-[12px]">
            © {new Date().getFullYear()} {companyName}. All rights reserved.
          </p>

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px]">
            <Link href="/privacy" className="transition-colors hover:text-[var(--home-dark-text)]!">
              Privacy
            </Link>
            <Link href="/terms" className="transition-colors hover:text-[var(--home-dark-text)]!">
              Terms
            </Link>
            <Link href="/support" className="transition-colors hover:text-[var(--home-dark-text)]!">
              Support center
            </Link>
            <span className="home-tnum whitespace-nowrap">
              v{appVersion} · build {buildNumber}
            </span>
          </div>
        </div>
      </div>
    </footer>
  );
};

export default Footer;
