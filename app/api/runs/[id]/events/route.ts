import { getDb } from "@/lib/db";
import { fail } from "@/lib/http";
import { getRun, listRunEvents } from "@/lib/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TERMINAL = new Set(["done", "failed", "cancelled"]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = getDb();
  if (!getRun(db, id)) return fail("run_not_found", "执行不存在", 404);

  const url = new URL(request.url);
  const afterSeq = Number.parseInt(url.searchParams.get("after_seq") ?? "0", 10);
  const lastEventId = Number.parseInt(request.headers.get("last-event-id") ?? "0", 10);
  let last = Math.max(Number.isFinite(afterSeq) ? afterSeq : 0, Number.isFinite(lastEventId) ? lastEventId : 0);

  const encoder = new TextEncoder();
  const startedAt = Date.now();
  let cancelled = false;

  const stream = new ReadableStream({
    async start(controller) {
      try {
        while (!cancelled) {
          const events = listRunEvents(db, id, last);
          for (const event of events) {
            controller.enqueue(
              encoder.encode(
                `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`,
              ),
            );
            last = event.seq;
          }
          const run = getRun(db, id);
          if (!run) break;
          if (TERMINAL.has(run.status) && events.length === 0) break;
          if (Date.now() - startedAt > 5 * 60_000) break;
          await sleep(250);
        }
      } catch {
        // client disconnected or stream closed
      } finally {
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
