import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { ReadingColumn } from "@/components/layout/ReadingColumn";
import { NotificationsContent } from "./NotificationsContent";

export const metadata = {
  title: "Notifications",
  description: "Canvas invitations and responses",
};

export default async function NotificationsPage() {
  const session = await auth();

  if (!session?.user) {
    redirect("/auth/login");
  }

  return (
    <ReadingColumn>
      <NotificationsContent />
    </ReadingColumn>
  );
}
