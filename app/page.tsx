import { AppHeader } from "@/components/header";
import { HomeStart } from "@/components/home-start";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function HomePage() {
  const recent = listConversations(getDb(), { limit: 20 });
  return (
    <>
      <AppHeader left={null} recent={recent} />
      <HomeStart />
    </>
  );
}
