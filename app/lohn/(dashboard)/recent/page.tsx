import type { Metadata } from "next";
import { LohnNachreichungPage } from "@/components/lohn/lohn-nachreichung-page";

export const metadata: Metadata = {
  title: "Nachreichung offen | PowerPeople Lohn",
};

type PageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export default async function LohnNachreichungOffenPage({ searchParams }: PageProps) {
  const { page, offen, search } = await searchParams;
  return <LohnNachreichungPage rawPage={page} rawOffenPage={offen} rawSearch={search} />;
}
