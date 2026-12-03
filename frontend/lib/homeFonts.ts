import { Fraunces, Instrument_Sans } from "next/font/google";

/**
 * The two faces of the `.home-world` surface defined in app/globals.css. They are
 * loaded here instead of in the root layout so cart, booking, provider and admin
 * screens keep the Geist stack they were designed around, and shared between the
 * marketing home page and the customer services index so the two cannot drift.
 */
export const homeDisplay = Fraunces({
  subsets: ["latin"],
  axes: ["SOFT", "WONK", "opsz"],
  display: "swap",
  variable: "--font-home-display",
});

export const homeText = Instrument_Sans({
  subsets: ["latin"],
  display: "swap",
  variable: "--font-home-text",
});

/**
 * Bind both variables on the same element that carries `.home-world`. A function
 * rather than a module constant, so the class names are read from the font objects
 * at render time.
 */
export const homeFontClass = (): string => `${homeDisplay.variable} ${homeText.variable}`;
