import { Suspense } from "react";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { ReadingColumn } from "@/components/layout/ReadingColumn";
import { SearchContent } from "./SearchContent";
import { SearchSkeleton } from "./SearchSkeleton";

export const metadata = {
  title: "Search",
  description: "Search across your canvases and items",
};

export default async function SearchPage() {
  const session = await auth();

  if (!session?.user) {
    redirect("/auth/login");
  }

  return (
    <ReadingColumn>
      <Suspense fallback={<SearchSkeleton />}>
        <SearchContent />
      </Suspense>
    </ReadingColumn>
  );
}
