"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CalendarIcon } from "@/components/icons";
import { Modal, ModalButton } from "@/components/modal";
import { Select } from "@/components/select";
import { TimePicker } from "@/components/time-picker";
import { showToast } from "@/components/toast";
import { AGENTS, type AgentKey } from "@/lib/agents";
import { relativeTime } from "@/lib/format";
import type { ScheduleRunView, ScheduleView } from "@/lib/schedules";

interface ProjectOption {
  id: string;
  name: string;
  folderStatus: string;
}

const WORKERS: Exclude<AgentKey, "macro">[] = ["mark", "michael", "martin", "max"];

const FREQUENCY_LABEL: Record<string, string> = {
  hourly: "每小时",
  daily: "每天",
  weekly: "每周",
  cron: "Cron",
};

function formatNext(iso: string | null): string {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function describeFrequency(schedule: ScheduleView): string {
  if (schedule.frequency === "hourly") return `每小时第 ${schedule.atTime ?? "0"} 分`;
  if (schedule.frequency === "daily") return `每天 ${schedule.atTime ?? "—"}`;
  if (schedule.frequency === "weekly") return `每周 ${schedule.atTime ?? "—"}`;
  return schedule.cronExpr ?? "Cron";
}

export function SchedulesView({
  initial,
  projects,
}: {
  initial: ScheduleView[];
  projects: ProjectOption[];
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<ScheduleView | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ScheduleView | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const media = window.matchMedia("(max-width: 767px)");
    const update = () => setIsMobile(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("new")) {
      setCreating(true);
    }
  }, []);

  async function toggle(schedule: ScheduleView) {
    setBusyId(schedule.id);
    try {
      const response = await fetch(`/api/schedules/${schedule.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: !schedule.enabled }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        showToast(payload?.error?.message ?? "更新失败");
        return;
      }
      router.refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function runNow(schedule: ScheduleView) {
    setBusyId(schedule.id);
    try {
      const response = await fetch(`/api/schedules/${schedule.id}/run`, { method: "POST" });
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        showToast(payload?.error?.message ?? "执行失败");
        return;
      }
      showToast(
        payload.data.status === "succeeded"
          ? "定时任务已执行"
          : `定时任务执行${payload.data.status === "skipped" ? "被跳过" : "失败"}：${
              payload.data.errorCode ?? ""
            }`,
      );
      router.refresh();
    } finally {
      setBusyId(null);
    }
  }

  async function removeSelected(): Promise<string | null> {
    if (!deleteTarget) return "任务不存在";
    try {
      const response = await fetch(`/api/schedules/${deleteTarget.id}`, { method: "DELETE" });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        return payload?.error?.message ?? "删除失败";
      }
      showToast("定时任务已删除");
      setDeleteTarget(null);
      router.refresh();
      return null;
    } catch {
      return "删除失败，请重试";
    }
  }

  return (
    <div className="mx-auto w-full max-w-[1000px] px-4 py-6 md:px-6">
      <div className="animate-rise flex items-center justify-between gap-4">
        <p className="text-body text-ink-secondary">
          定时任务会在固定周期自动触发同一套多 Agent 流程，支持直接执行与 Macro 拆解两种模式。
        </p>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="press h-9 shrink-0 rounded-m bg-gradient-to-b from-[#5b7bff] to-brand px-3.5 text-body-strong text-white shadow-brand hover:to-brand-hover"
        >
          + 新建任务
        </button>
      </div>

      {initial.length === 0 ? (
        <div className="mt-6 animate-rise rounded-l border-[.5px] border-line-subtle bg-surface-elevated p-10 text-center shadow-card [animation-delay:80ms]">
          <span className="mx-auto grid h-11 w-11 place-items-center rounded-full bg-surface-secondary text-ink-tertiary shadow-rim">
            <CalendarIcon size={20} />
          </span>
          <p className="mt-3 text-body-strong text-ink-primary">还没有定时任务</p>
          <p className="mt-1 text-small text-ink-secondary">创建一个让团队自动开工。</p>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="press mt-4 h-8 rounded-m bg-surface-secondary px-3 text-small font-medium text-ink-primary shadow-rim hover:bg-hover"
          >
            创建第一个定时任务
          </button>
        </div>
      ) : isMobile ? (
        <div className="stagger mt-4 space-y-2" data-testid="schedule-cards">
          {initial.map((schedule) => (
            <article
              key={schedule.id}
              className="hover-lift rounded-l border-[.5px] border-line-subtle bg-surface-elevated p-3 shadow-card hover:shadow-pop"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-body-strong text-ink-primary">{schedule.name}</p>
                  <p className="truncate text-caption text-ink-tertiary">{schedule.inputText}</p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={schedule.enabled}
                  aria-label={`${schedule.enabled ? "关闭" : "开启"}「${schedule.name}」`}
                  onClick={() => void toggle(schedule)}
                  disabled={busyId === schedule.id}
                  className={`press mt-1 inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 shadow-[inset_0_1px_2px_rgba(12,12,12,.12)] ${
                    schedule.enabled ? "bg-brand" : "bg-line-strong"
                  }`}
                >
                  <span
                    className={`h-4 w-4 rounded-full bg-white shadow-card transition-transform duration-200 ease-out-quint ${
                      schedule.enabled ? "translate-x-4" : ""
                    }`}
                  />
                </button>
              </div>
              <p className="mt-2 text-caption text-ink-secondary">
                {schedule.projectName ?? "无项目"} ·{" "}
                {schedule.mode === "decompose" ? "Macro 拆解" : "直接执行"} ·{" "}
                {describeFrequency(schedule)} · 下次 {formatNext(schedule.nextRunAt)}
              </p>
              <div className="mt-2 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => void runNow(schedule)}
                  disabled={busyId === schedule.id}
                  className="press h-8 rounded-m bg-surface-secondary px-2.5 text-caption font-medium text-ink-primary shadow-rim hover:bg-hover disabled:opacity-50"
                >
                  立即执行
                </button>
                <details className="relative">
                  <summary
                    aria-label={`操作「${schedule.name}」`}
                    className="inline-flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-m text-ink-secondary hover:bg-hover [&::-webkit-details-marker]:hidden"
                  >
                    ⋯
                  </summary>
                  <div className="absolute right-0 top-full z-50 mt-1 w-36 origin-top-right animate-pop rounded-l bg-surface-elevated p-1 shadow-float ring-1 ring-line-subtle">
                    <button
                      type="button"
                      onClick={() => setEditing(schedule)}
                      className="flex h-8 w-full items-center rounded-m px-2.5 text-small text-ink-primary hover:bg-hover"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(schedule)}
                      className="flex h-8 w-full items-center rounded-m px-2.5 text-small text-danger hover:bg-hover"
                    >
                      删除
                    </button>
                  </div>
                </details>
              </div>
            </article>
          ))}
        </div>
      ) : (
        <div className="surface-card mt-5 overflow-x-auto rounded-l border-[.5px] border-line-subtle shadow-card">
          <table className="w-full min-w-[720px] border-collapse text-small">
            <thead>
              <tr className="h-10 bg-surface-secondary text-left text-caption font-medium text-ink-secondary">
                <th className="px-4">名称</th>
                <th className="px-3">项目</th>
                <th className="px-3">模式</th>
                <th className="px-3">频率</th>
                <th className="px-3">下次执行</th>
                <th className="px-3">状态</th>
                <th className="px-4 text-right">操作</th>
              </tr>
            </thead>
            <tbody>
              {initial.map((schedule) => (
                <tr key={schedule.id} className="h-[52px] border-t-[.5px] border-line-subtle transition-colors duration-120 hover:bg-hover">
                  <td className="max-w-[220px] px-4">
                    <span className="block truncate text-body-strong text-ink-primary">{schedule.name}</span>
                    <span className="block truncate text-caption text-ink-tertiary">{schedule.inputText}</span>
                  </td>
                  <td className="px-3 text-ink-secondary">{schedule.projectName ?? "无项目"}</td>
                  <td className="px-3">
                    <span
                      className={`rounded-full px-2 py-0.5 text-caption font-medium ${
                        schedule.mode === "decompose"
                          ? "bg-brand-tint8 text-brand-text ring-1 ring-inset ring-brand-tint12"
                          : "bg-surface-tertiary text-ink-secondary ring-1 ring-inset ring-line-subtle"
                      }`}
                    >
                      {schedule.mode === "decompose" ? "Macro 拆解" : "直接执行"}
                    </span>
                  </td>
                  <td className="px-3 text-ink-secondary">{describeFrequency(schedule)}</td>
                  <td className="px-3 text-ink-secondary">{formatNext(schedule.nextRunAt)}</td>
                  <td className="px-3">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={schedule.enabled}
                      aria-label={`${schedule.enabled ? "关闭" : "开启"}「${schedule.name}」`}
                      onClick={() => void toggle(schedule)}
                      disabled={busyId === schedule.id}
                      className={`press inline-flex h-5 w-9 items-center rounded-full p-0.5 shadow-[inset_0_1px_2px_rgba(12,12,12,.12)] ${
                        schedule.enabled ? "bg-brand" : "bg-line-strong"
                      }`}
                    >
                      <span
                        className={`h-4 w-4 rounded-full bg-white shadow-card transition-transform duration-200 ease-out-quint ${
                          schedule.enabled ? "translate-x-4" : ""
                        }`}
                      />
                    </button>
                  </td>
                  <td className="px-4 text-right">
                    <button
                      type="button"
                      onClick={() => void runNow(schedule)}
                      disabled={busyId === schedule.id}
                      className="press rounded-m px-1.5 py-0.5 text-caption text-ink-secondary hover:bg-hover hover:text-ink-primary disabled:opacity-50"
                    >
                      立即执行
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditing(schedule)}
                      className="press ml-1 rounded-m px-1.5 py-0.5 text-caption text-ink-secondary hover:bg-hover hover:text-ink-primary"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(schedule)}
                      className="press ml-1 rounded-m px-1.5 py-0.5 text-caption text-danger hover:bg-danger-tint"
                    >
                      删除
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ScheduleDialog
        open={creating || editing !== null}
        schedule={editing}
        projects={projects}
        onClose={() => {
          setCreating(false);
          setEditing(null);
        }}
        onSaved={() => {
          setCreating(false);
          setEditing(null);
          router.refresh();
        }}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        title={deleteTarget ? `删除定时任务「${deleteTarget.name}」？` : "删除定时任务"}
        description="已产生的任务与产出会保留；删除后不再触发新的执行。"
        confirmLabel="删除"
        destructive
        onConfirm={removeSelected}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}

function ScheduleDialog({
  open,
  schedule,
  projects,
  onClose,
  onSaved,
}: {
  open: boolean;
  schedule: ScheduleView | null;
  projects: ProjectOption[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState<string>("");
  const [mode, setMode] = useState<"direct" | "decompose">("direct");
  const [agent, setAgent] = useState<Exclude<AgentKey, "macro">>("martin");
  const [inputText, setInputText] = useState("");
  const [frequency, setFrequency] = useState<"hourly" | "daily" | "weekly">("daily");
  const [time, setTime] = useState("09:00");
  const [minute, setMinute] = useState("0");
  const [weekday, setWeekday] = useState("1");
  const [enabled, setEnabled] = useState(true);
  const [runs, setRuns] = useState<ScheduleRunView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(schedule?.name ?? "");
    setProjectId(schedule?.projectId ?? "");
    setMode(schedule?.mode ?? "direct");
    setAgent(((schedule?.targetAgentKey as Exclude<AgentKey, "macro">) ?? "martin"));
    setInputText(schedule?.inputText ?? "");
    setFrequency((schedule?.frequency as "hourly" | "daily" | "weekly") ?? "daily");
    const at = schedule?.atTime ?? "09:00";
    if (schedule?.frequency === "hourly") {
      setMinute(at);
      setTime("09:00");
    } else if (schedule?.frequency === "weekly") {
      const [dow, clock] = at.split(",");
      setWeekday(dow ?? "1");
      setTime(clock ?? "09:00");
    } else {
      setTime(at);
      setMinute("0");
    }
    setEnabled(schedule?.enabled ?? true);
    setError(null);
    setSaving(false);
    setRuns([]);
    if (schedule) {
      fetch(`/api/schedules/${schedule.id}`)
        .then(async (response) => {
          const payload = await response.json();
          if (response.ok) setRuns(payload.data.runs ?? []);
        })
        .catch(() => {
          // history is optional
        });
    }
  }, [open, schedule]);

  if (!open) return null;

  const at =
    frequency === "hourly" ? minute : frequency === "weekly" ? `${weekday},${time}` : time;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    const body: Record<string, unknown> = {
      name,
      project_id: projectId || null,
      input_text: inputText,
      frequency,
      at,
      enabled,
      target_agent_key: mode === "direct" ? agent : null,
    };
    if (!schedule) body.mode = mode;
    if (!name.trim() || !inputText.trim()) {
      setError("名称与输入内容必填");
      return;
    }
    setSaving(true);
    try {
      const response = await fetch(
        schedule ? `/api/schedules/${schedule.id}` : "/api/schedules",
        {
          method: schedule ? "PATCH" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const payload = await response.json();
      if (!response.ok) {
        setError(payload?.error?.message ?? "保存失败");
        setSaving(false);
        return;
      }
      showToast(schedule ? "定时任务已更新" : "定时任务已创建");
      onSaved();
    } catch {
      setError("保存失败，请重试");
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={schedule ? "编辑定时任务" : "新建定时任务"}
      widthClassName="max-w-[480px]"
      footer={
        <>
          <ModalButton onClick={onClose}>取消</ModalButton>
          <ModalButton
            type="submit"
            form="schedule-form"
            variant="primary"
            disabled={saving}
          >
            {saving ? "保存中…" : "保存并启用"}
          </ModalButton>
        </>
      }
    >
      <form id="schedule-form" className="space-y-4" onSubmit={submit}>
        <div>
          <label htmlFor="schedule-name" className="text-small font-medium text-ink-primary">名称</label>
          <input
            id="schedule-name"
            value={name}
            maxLength={40}
            onChange={(event) => setName(event.target.value)}
            className="mt-1.5 h-10 w-full rounded-m bg-surface-tertiary px-3 text-body shadow-rim focus:shadow-focus"
          />
        </div>
        <div>
          <label htmlFor="schedule-project" className="text-small font-medium text-ink-primary">项目</label>
          <Select
            id="schedule-project"
            value={projectId}
            onChange={setProjectId}
            className="mt-1.5 w-full text-body"
            options={[
              { value: "", label: "无项目" },
              ...projects.map((project) => ({
                value: project.id,
                label:
                  project.folderStatus === "ok"
                    ? project.name
                    : `${project.name}（文件夹不可用）`,
                disabled: project.folderStatus !== "ok",
              })),
            ]}
          />
        </div>
        <div>
          <span className="text-small font-medium text-ink-primary">执行模式</span>
          <div className="mt-1.5 grid grid-cols-2 gap-1 rounded-m bg-surface-tertiary p-1 shadow-rim">
            {(["direct", "decompose"] as const).map((value) => (
              <button
                key={value}
                type="button"
                disabled={Boolean(schedule)}
                onClick={() => setMode(value)}
                className={`h-8 rounded-s text-small font-medium transition-colors duration-120 ${
                  mode === value ? "bg-surface-elevated text-ink-primary shadow-card" : "text-ink-secondary"
                } ${schedule && mode !== value ? "opacity-50" : ""}`}
              >
                {value === "direct" ? "直接执行" : "Macro 拆解"}
              </button>
            ))}
          </div>
        </div>
        {mode === "direct" ? (
          <div>
            <label htmlFor="schedule-agent" className="text-small font-medium text-ink-primary">执行角色</label>
            <Select
              id="schedule-agent"
              value={agent}
              onChange={(next) => setAgent(next as Exclude<AgentKey, "macro">)}
              className="mt-1.5 w-full"
              options={WORKERS.map((key) => ({
                value: key,
                label: `${AGENTS[key].name} · ${AGENTS[key].role}`,
              }))}
            />
          </div>
        ) : null}
        <div>
          <label htmlFor="schedule-input" className="text-small font-medium text-ink-primary">
            {mode === "direct" ? "输入上下文" : "目标描述"}
          </label>
          <textarea
            id="schedule-input"
            value={inputText}
            rows={3}
            maxLength={2000}
            onChange={(event) => setInputText(event.target.value)}
            className="mt-1.5 w-full resize-none rounded-m bg-surface-tertiary px-3 py-2 text-body shadow-rim focus:shadow-focus"
          />
        </div>
        <div>
          <span className="text-small font-medium text-ink-primary">触发频率</span>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <Select
              ariaLabel="触发频率"
              value={frequency}
              onChange={(next) => setFrequency(next as "hourly" | "daily" | "weekly")}
              className="w-28"
              options={[
                { value: "hourly", label: "每小时" },
                { value: "daily", label: "每天" },
                { value: "weekly", label: "每周" },
              ]}
            />
            {frequency === "hourly" ? (
              <label className="flex items-center gap-1 text-small text-ink-secondary">
                第
                <input
                  aria-label="分钟"
                  type="number"
                  min={0}
                  max={59}
                  value={minute}
                  onChange={(event) => setMinute(event.target.value)}
                  className="h-10 w-16 rounded-m bg-surface-tertiary px-2 text-body shadow-rim focus:shadow-focus"
                />
                分
              </label>
            ) : null}
            {frequency === "weekly" ? (
              <Select
                ariaLabel="星期"
                value={weekday}
                onChange={setWeekday}
                className="w-24"
                options={["周日", "周一", "周二", "周三", "周四", "周五", "周六"].map(
                  (label, index) => ({ value: String(index), label }),
                )}
              />
            ) : null}
            {frequency !== "hourly" ? (
              <TimePicker ariaLabel="时间" value={time} onChange={setTime} />
            ) : null}
          </div>
        </div>
        <label className="flex items-center gap-2 text-small text-ink-primary">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            className="h-4 w-4 accent-[color:var(--brand)]"
          />
          启用
        </label>

        {schedule && runs.length > 0 ? (
          <div>
            <p className="text-small font-medium text-ink-primary">最近执行</p>
            <ul className="mt-1 space-y-1">
              {runs.slice(0, 5).map((run) => (
                <li key={run.id} className="flex items-center justify-between text-caption text-ink-secondary">
                  <span>{new Date(run.scheduledAt).toLocaleString("zh-CN")}</span>
                  <span className={run.status === "succeeded" ? "text-success" : "text-danger"}>
                    {run.status === "succeeded" ? "成功" : run.status === "skipped" ? "跳过" : "失败"}
                    {run.errorCode ? ` · ${run.errorCode}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="rounded-m bg-danger-tint px-3 py-2 text-small text-danger">{error}</p>
        ) : null}
      </form>
    </Modal>
  );
}
