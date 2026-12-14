"use client"

import type { Session } from "next-auth"
import { SessionProvider } from "next-auth/react"

export function AuthProvider({
  session,
  children,
}: {
  session: Session | null
  children: React.ReactNode
}) {
  return (
    <SessionProvider session={session} refetchOnWindowFocus refetchInterval={5 * 60}>
      {children}
    </SessionProvider>
  )
}
