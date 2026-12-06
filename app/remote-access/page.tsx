"use client"

import Link from "next/link"
import { FormEvent, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"

export default function RemoteAccessPage() {
  const [token, setToken] = useState("")
  const [status, setStatus] = useState<"idle" | "pending" | "success" | "error">("idle")
  const [message, setMessage] = useState("")

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (status === "pending") return
    setStatus("pending")
    setMessage("")
    let tokenAccepted = false

    try {
      const response = await fetch("/api/remote-auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, diagnostics: true }),
      })
      if (!response.ok) {
        setStatus("error")
        setMessage("授权失败，请核对写入令牌。")
        return
      }
      tokenAccepted = true
      const result = (await response.json()) as { transport?: {
        http?: boolean; cookieSecure?: boolean; originPresent?: boolean; originMatchesHost?: boolean
      } }
      const verification = await fetch("/api/remote-auth", {
        credentials: "same-origin", cache: "no-store",
      })
      const session = (await verification.json()) as { authenticated?: boolean }
      if (verification.ok && session.authenticated === true) {
        setStatus("success")
      } else {
        setStatus("error")
        let hint = "请在同一浏览器、同一网址继续操作，并确认浏览器允许登录 Cookie。"
        if (result.transport?.http === true && result.transport.cookieSecure === true) {
          hint = result.transport.originPresent === false || result.transport.originMatchesHost === false
            ? "登录请求未保留匹配的同源信息。请保持同一网址，或使用能正常传递同源请求的浏览器。"
            : "当前 HTTP 入口要求安全 Cookie，浏览器可能已拦截。请使用安全连接或核对本机开发服务入口。"
        }
        setMessage(`令牌已通过校验，但当前浏览器未建立登录会话。${hint}`)
      }
    } catch {
      setStatus("error")
      setMessage(tokenAccepted
        ? "令牌已通过校验，但登录会话回证失败。请检查服务连接后重新确认会话。"
        : "授权请求未完成，请检查服务连接。")
    } finally {
      setToken("")
    }
  }

  return (
    <section className="mx-auto flex min-h-dvh max-w-md items-center px-6">
      <form className="w-full space-y-4" onSubmit={handleSubmit}>
        <h1 className="text-xl font-semibold">远程写入授权</h1>
        <div className="space-y-2">
          <label htmlFor="remote-write-token" className="block text-sm font-medium">
            写入令牌
          </label>
          <Input
            id="remote-write-token"
            name="token"
            autoComplete="current-password"
            onChange={(event) => setToken(event.target.value)}
            required
            disabled={status === "pending"}
            type="password"
            value={token}
          />
        </div>
        <Button type="submit" disabled={status === "pending"}>
          {status === "pending" ? "正在确认会话…" : "授权"}
        </Button>
        {status === "success" && <p role="status">授权成功，浏览器登录会话已确认。<Link href="/court-board" className="ml-2 underline">前往议事厅</Link></p>}
        {status === "error" && <p role="alert">{message}</p>}
      </form>
    </section>
  )
}
