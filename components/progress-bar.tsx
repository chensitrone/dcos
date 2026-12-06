import { cn } from "@/lib/utils"

type ProgressBarProps = {
  label: string
  value: number
  className?: string
}

export function ProgressBar({ label, value, className }: ProgressBarProps) {
  const normalizedValue = Math.max(0, Math.min(100, value))

  return (
    <div className={cn("grid gap-2", className)}>
      <div className="flex items-center justify-between gap-4 text-sm">
        <span className="font-medium">{label}</span>
        <span className="tabular-nums text-muted-foreground">{normalizedValue}%</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: `${normalizedValue}%` }} />
      </div>
    </div>
  )
}
