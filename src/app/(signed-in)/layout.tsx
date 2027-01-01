import React from "react";
import { SiteFrame } from "@/components/layout/SiteFrame";

/**
 * The top bar, navigation and footer of every signed-in page. Here rather than
 * in each page, they stay mounted while the next page loads, and `loading.tsx`
 * fills only the space below the bar. Access is still checked in each page: a
 * layout does not run again when the page below it changes. The pages of `(info)`
 * check none: visitors read them too, in a frame of their own.
 */
export default function SignedInLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <SiteFrame>{children}</SiteFrame>;
}
