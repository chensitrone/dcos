import * as React from "react"
import { cn } from "@/lib/utils"

export type SelectOption = {
  label: string
  value: string
}

type SelectProps = React.SelectHTMLAttributes<HTMLSelectElement> & {
  options: SelectOption[]
}

const Select = React.forwardRef<HTMLSelectElement, SelectProps>(({ className, options, ...props }, ref) => (
  <select
    className={cn(
      "flex min-h-11 w-full rounded-md border border-input bg-background px-3 py-2 text-sm outline-none transition-colors motion-reduce:transition-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50 md:min-h-10 [@media(pointer:coarse)]:min-h-11",
      className,
    )}
    ref={ref}
    {...props}
  >
    {options.map((option) => (
      <option key={option.value} value={option.value}>
        {option.label}
      </option>
    ))}
  </select>
))
Select.displayName = "Select"

export { Select }
