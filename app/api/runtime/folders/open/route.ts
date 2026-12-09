import { fail, ok, readJson } from "@/lib/http";
import { openFolder } from "@/lib/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  const body = await readJson(request);
  if (!body) return fail("invalid_body", "请求格式不正确");
  const folderPath = typeof body.path === "string" ? body.path : "";
  if (!folderPath) return fail("folder_required", "请提供文件夹路径", 400);

  const opened = await openFolder(folderPath);
  if (!opened) return fail("open_failed", "无法打开文件夹", 500);
  return ok({ opened: true });
}
