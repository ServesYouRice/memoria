import React from "react";
import { AppShell } from "@/components/layout/AppShell";

/**
 * The top bar, navigation and footer of every signed-in page. Here rather than
 * in each page, they stay mounted while the next page loads, and `loading.tsx`
 * fills only the space below the bar. Access is still checked in each page: a
 * layout does not run again when the page below it changes.
 */
export default function SignedInLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <AppShell>{children}</AppShell>;
}
