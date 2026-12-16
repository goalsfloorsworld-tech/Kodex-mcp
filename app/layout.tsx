import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Kodex MCP — Setup & Status",
  description:
    "Self-hosted unified MCP server: GitHub + Vercel previews + a safe database sandbox, on one endpoint.",
  robots: { index: false, follow: false },
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml" }],
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
