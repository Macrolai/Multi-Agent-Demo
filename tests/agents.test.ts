import { describe, expect, it } from "vitest";
import {
  AGENTS,
  AGENT_HINT_ORDER,
  agentHintText,
  directMention,
  planRun,
} from "@/lib/agents";

describe("direct agent mentions", () => {
  it("detects a mention anywhere in the task text", () => {
    expect(directMention("@Mark 帮我整理需求")).toBe("mark");
    expect(directMention("先整理需求，@michael 给出技术方案")).toBe("michael");
    expect(directMention("没有任何提及")).toBeNull();
  });

  it("plans a single direct task for an inline mention", () => {
    const plan = planRun("整理需求，@Martin 执行");

    expect(plan.kind).toBe("direct");
    expect(plan.tasks).toHaveLength(1);
    expect(plan.tasks[0].assigneeKey).toBe("martin");
  });
});

describe("per-agent composer hints", () => {
  it("gives every agent a distinct hint grounded in its role", () => {
    const hints = AGENT_HINT_ORDER.map((key) => AGENTS[key].hint);

    expect(new Set(hints).size).toBe(AGENT_HINT_ORDER.length);
    for (const key of AGENT_HINT_ORDER) {
      expect(AGENTS[key].hint.length).toBeGreaterThan(0);
      expect(AGENTS[key].hint).not.toContain("试试");
    }
  });

  it("mentions worker agents directly while Macro orchestrates without a mention", () => {
    expect(agentHintText("mark")).toBe(`@Mark ${AGENTS.mark.hint}`);
    expect(agentHintText("max")).toBe(`@Max ${AGENTS.max.hint}`);
    expect(agentHintText("macro")).toBe(AGENTS.macro.hint);
    expect(agentHintText("macro")).not.toContain("@");
  });
});
