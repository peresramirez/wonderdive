import type { Metadata } from "next";
import { headers } from "next/headers";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/jetbrains-mono";
import { ThemeScope } from "@/components/create/ThemeScope";
import "./globals.css";

export const metadata: Metadata = {
  title: {
    default: "Wonderdive · Learning doesn't have to be boring",
    template: "%s · Wonderdive",
  },
  description:
    "Turn any topic, photo, PDF or voice note into an interactive F13 vector video lesson that plays like a game.",
  icons: {
    icon: "/brand/leaf.svg",
  },
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Read the per-request nonce forwarded by middleware (`x-nonce`) so every App Router
  // route renders dynamically per request and Next.js stamps the matching nonce onto
  // its inline bootstrap and RSC flight `<script>` tags.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  void nonce;

  return (
    <html lang="en">
      <body className="min-h-screen bg-fg-paper font-body text-fg-ink antialiased selection:bg-fg-ochre/75 selection:text-fg-forest">
        <ThemeScope>{children}</ThemeScope>
      </body>
    </html>
  );
}
