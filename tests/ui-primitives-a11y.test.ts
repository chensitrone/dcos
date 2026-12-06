import { readFile } from "node:fs/promises"
import path from "node:path"

import { describe, expect, it } from "vitest"

import { buttonVariants } from "@/components/ui/button"

async function source(...parts: string[]) {
  return readFile(path.join(process.cwd(), ...parts), "utf8")
}

describe("Shared UI primitives touch targets, focus rings, and reduced motion (T1)", () => {
  it("enforces >=44px mobile/coarse and >=40px desktop targets across all Button sizes", () => {
    for (const size of ["default", "sm", "icon"] as const) {
      const classes = buttonVariants({ size })
      expect(classes).toContain("min-h-11")
      expect(classes).toContain("md:min-h-10")
      expect(classes).toContain("[@media(pointer:coarse)]:min-h-11")
      expect(classes).not.toMatch(/\bh-9\b/)
    }

    const iconClasses = buttonVariants({ size: "icon" })
    expect(iconClasses).toContain("min-w-11")
    expect(iconClasses).toContain("md:min-w-10")
    expect(iconClasses).toContain("[@media(pointer:coarse)]:min-w-11")
  })

  it("uses native focus-visible outline with offset and reduced-motion-safe press feedback on Button", () => {
    const classes = buttonVariants()
    expect(classes).toContain("focus-visible:outline")
    expect(classes).toContain("focus-visible:outline-2")
    expect(classes).toContain("focus-visible:outline-offset-2")
    expect(classes).toContain("focus-visible:outline-ring")
    expect(classes).toContain("active:scale-[0.96]")
    expect(classes).toContain("motion-reduce:transition-none")
    expect(classes).toContain("motion-reduce:active:scale-100")
    expect(classes).not.toContain("transition-all")
  })

  it("uses native focus-visible outline and reduced-motion-safe transitions on Select, Input, and Textarea", async () => {
    for (const file of ["select.tsx", "input.tsx", "textarea.tsx"]) {
      const text = await source("components", "ui", file)
      expect(text).toContain("focus-visible:outline")
      expect(text).toContain("focus-visible:outline-2")
      expect(text).toContain("focus-visible:outline-offset-2")
      expect(text).toContain("focus-visible:outline-ring")
      expect(text).toContain("motion-reduce:transition-none")
      expect(text).not.toContain("focus-visible:ring-2")
    }

    for (const file of ["select.tsx", "input.tsx"]) {
      const text = await source("components", "ui", file)
      expect(text).toContain("min-h-11")
      expect(text).toContain("md:min-h-10")
      expect(text).toContain("[@media(pointer:coarse)]:min-h-11")
    }
  })
})
