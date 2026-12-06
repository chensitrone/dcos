import type { Metadata, Viewport } from "next"
import { AppSidebar } from "@/components/app-sidebar"
import "./globals.css"

export const metadata: Metadata = {
  title: {
    default: "Digital Court OS",
    template: "%s | Digital Court OS",
  },
  description: "Local Agent OS prototype for projects, tasks, decisions, and merit records.",
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
}

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body>
        <a
          href="#main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-ring"
        >
          跳到主要内容
        </a>
        <AppSidebar />
        <main id="main-content" tabIndex={-1} className="min-h-dvh px-4 py-6 outline-none md:ml-64 md:px-8 lg:px-10">
          <div className="mx-auto flex w-full max-w-[1800px] flex-col gap-6">{children}</div>
        </main>
      </body>
    </html>
  )
}
