import type { Metadata } from "next";
import { LohnReviewListPage } from "@/components/lohn/lohn-review-list-page";

export const metadata: Metadata = {
  title: "Aktualisiert | PowerPeople Lohn",
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LohnAktualisiertPage({ searchParams }: PageProps) {
  const { page, search } = await searchParams;
  return <LohnReviewListPage state="recent" rawPage={page} rawSearch={search} />;
}
