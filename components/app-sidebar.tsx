"use client"

import Link from "next/link"
import { usePathname } from "next/navigation"
import { Award, ClipboardCheck, ClipboardList, FileClock, GitPullRequestDraft, LayoutDashboard, MessagesSquare, ScanSearch, ScrollText, Sparkles, Users } from "lucide-react"
import { cn } from "@/lib/utils"

const primaryNavItems = [
  { href: "/collab", label: "工作台", icon: GitPullRequestDraft },
  { href: "/human-intent", label: "提新需求", icon: Sparkles },
  { href: "/court-board", label: "工单明细", icon: MessagesSquare },
]

const archiveNavItems = [
  { href: "/overview", label: "朝廷总览", icon: LayoutDashboard },
  { href: "/projects", label: "项目管理", icon: FileClock },
  { href: "/officials", label: "官员管理", icon: Users },
  { href: "/tasks", label: "任务中心", icon: ClipboardList },
  { href: "/executions", label: "执行解释", icon: ScanSearch },
  { href: "/reviews", label: "复盘中心", icon: ClipboardCheck },
  { href: "/decisions", label: "决策录", icon: ScrollText },
  { href: "/merit", label: "功劳簿", icon: Award },
]

export function AppSidebar() {
  const pathname = usePathname()

  return (
    <aside className="border-b bg-card md:fixed md:inset-y-0 md:left-0 md:w-64 md:border-b-0 md:border-r">
      <div className="flex h-full flex-col gap-6 p-4 pb-14">
        <Link
          href="/collab"
          className="flex items-center gap-3 rounded-md px-2 py-1.5 outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary text-sm font-semibold text-primary-foreground">
            DC
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold">Digital Court OS</div>
          </div>
        </Link>
        <div className="flex flex-1 flex-col gap-4">
          <nav aria-label="主导航" className="grid grid-cols-1 gap-1 md:flex md:flex-col">
            {primaryNavItems.map((item) => {
              const Icon = item.icon
              const isActive = pathname.startsWith(item.href)

              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "flex min-w-0 items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:bg-secondary hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring md:shrink-0",
                    isActive && "bg-secondary text-foreground",
                  )}
                >
                  <Icon aria-hidden="true" className="size-4 shrink-0" />
                  <span className="min-w-0">{item.label}</span>
                </Link>
              )
            })}
          </nav>
          <details className="mt-auto rounded-md border px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              系统档案与历史 (8)
            </summary>
            <nav aria-label="系统档案与历史" className="mt-2 grid gap-1">
              {archiveNavItems.map((item) => {
                const Icon = item.icon
                const isActive = pathname.startsWith(item.href)

                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    aria-current={isActive ? "page" : undefined}
                    className={cn(
                      "flex min-w-0 items-center gap-2 rounded-md px-3 py-2 text-sm font-medium text-muted-foreground outline-none transition-colors motion-reduce:transition-none hover:bg-secondary hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                      isActive && "bg-secondary text-foreground",
                    )}
                  >
                    <Icon aria-hidden="true" className="size-4 shrink-0" />
                    <span className="min-w-0">{item.label}</span>
                  </Link>
                )
              })}
            </nav>
          </details>
        </div>
      </div>
    </aside>
  )
}
