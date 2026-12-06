import { readFile } from "node:fs/promises"
import path from "node:path"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { DataTable } from "@/components/data-table"

async function source(...parts: string[]) {
  return readFile(path.join(process.cwd(), ...parts), "utf8")
}

describe("Accessibility landmarks, keyboard-scrollable tables, and form labeling (T3)", () => {
  it("provides a skip link, main landmark target, dvh viewport height, and title template in RootLayout", async () => {
    const layout = await source("app", "layout.tsx")
    expect(layout).toContain('href="#main-content"')
    expect(layout).toContain("跳到主要内容")
    expect(layout).toContain('id="main-content"')
    expect(layout).toContain("min-h-dvh")
    expect(layout).not.toContain("min-h-screen")
    expect(layout).toContain('template: "%s | Digital Court OS"')
  })

  it("marks primary sidebar navigation with aria-label and aria-current page state", async () => {
    const sidebar = await source("components", "app-sidebar.tsx")
    expect(sidebar).toContain('aria-label="主导航"')
    expect(sidebar).toContain('aria-current={isActive ? "page" : undefined}')
  })

  it("removes nested main landmark and provides visible label + current-password autocomplete on remote-access", async () => {
    const remoteAccess = await source("app", "remote-access", "page.tsx")
    expect(remoteAccess).not.toContain("<main")
    expect(remoteAccess).toContain("min-h-dvh")
    expect(remoteAccess).toContain('htmlFor="remote-write-token"')
    expect(remoteAccess).toContain('id="remote-write-token"')
    expect(remoteAccess).toContain('name="token"')
    expect(remoteAccess).toContain('autoComplete="current-password"')
  })

  it("renders keyboard-scrollable table region and scope=col headers in DataTable", () => {
    const html = renderToStaticMarkup(
      React.createElement(DataTable<{ id: string; name: string }>, {
        title: "示例表格",
        rows: [{ id: "1", name: "测试" }],
        getRowKey: (row) => row.id,
        columns: [{ header: "名称", cell: (row) => row.name }],
      }),
    )

    expect(html).toContain('tabindex="0"')
    expect(html).toContain('role="region"')
    expect(html).toContain('aria-label="示例表格"')
    expect(html).toContain('scope="col"')
  })
})
