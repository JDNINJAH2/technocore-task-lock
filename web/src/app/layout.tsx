import type { Metadata } from "next";
import { Inter, Space_Mono } from "next/font/google";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  display: "swap",
});

const spaceMono = Space_Mono({
  variable: "--font-space-mono",
  subsets: ["latin"],
  weight: ["400", "700"],
  display: "swap",
});

export const metadata: Metadata = {
  title: "Technocore Task Board v1.1",
  description: "Independent open-source community tool for coordinating Technocore tasks without duplicate agent work.",
  applicationName: "Technocore Task Board v1.1",
  authors: [{ name: "JDNINJAH2", url: "https://github.com/JDNINJAH2" }],
  creator: "JDNINJAH2",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body className={`${inter.variable} ${spaceMono.variable}`}>{children}</body>
    </html>
  );
}
