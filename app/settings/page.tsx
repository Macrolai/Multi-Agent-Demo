import { AppHeader } from "@/components/header";
import { SettingsView } from "@/components/settings-view";
import { listConversations } from "@/lib/conversations";
import { getDb } from "@/lib/db";

export const dynamic = "force-dynamic";

export default function SettingsPage() {
  const recent = listConversations(getDb(), { limit: 20 });
  return (
    <>
      <AppHeader left={<h2 className="text-h3 text-ink-primary">设置</h2>} recent={recent} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SettingsView />
      </div>
    </>
  );
}
