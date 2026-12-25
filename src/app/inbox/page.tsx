import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { findInbox } from "@/lib/services/inbox-destination";

/** Opens the signed-in user's Inbox canvas, or the dashboard if they have none. */
export default async function InboxPage() {
  const userId = (await auth())?.user?.id;
  if (!userId) redirect("/auth/login");

  // The recorded Inbox (IMP-162), so a renamed Inbox still opens.
  const inbox = await findInbox(prisma, userId);
  redirect(inbox ? `/canvas/${inbox.id}` : "/dashboard");
}
