import { describe, expect, it } from "vitest";
import {
  buildDateTimeAnswer,
  isDateTimeQuestion,
  isDirectMacroQuestion,
} from "@/lib/direct-answer";

const NOW = new Date(2026, 11, 10, 15, 30, 0);

describe("direct Macro questions", () => {
  it("recognizes date/time questions", () => {
    for (const input of [
      "今天几号",
      "现在几点",
      "今天星期几",
      "现在是什么时间",
      "几月几号",
      "今年是哪一年",
    ]) {
      expect(isDateTimeQuestion(input)).toBe(true);
      expect(isDirectMacroQuestion(input)).toBe(true);
    }
  });

  it("keeps coding requests in the planning path", () => {
    for (const input of [
      "在页面上显示当前时间",
      "现在几点了，登录代码写完了吗",
      "这个方案可行吗？",
      "帮我实现一个时间选择器",
      "给登录页加时间显示",
    ]) {
      expect(isDirectMacroQuestion(input)).toBe(false);
    }
  });

  it("answers short non-coding questions and greetings directly", () => {
    expect(isDirectMacroQuestion("你好")).toBe(true);
    expect(isDirectMacroQuestion("你能做什么")).toBe(true);
    expect(isDirectMacroQuestion("为什么天空是蓝色")).toBe(true);
    expect(isDirectMacroQuestion("这个需求怎么做")).toBe(false);
    expect(isDirectMacroQuestion("帮我改一下登录按钮文案")).toBe(false);
  });

  it("builds an accurate offline date/time answer", () => {
    const date = buildDateTimeAnswer("今天几号", NOW);
    expect(date).toContain("2026");
    expect(date).toContain("12月");
    expect(date).toContain("10");
    expect(date).toContain("星期四");

    const time = buildDateTimeAnswer("现在几点", NOW);
    expect(time).toContain("15:30");
    expect(buildDateTimeAnswer("帮我改代码", NOW)).toBeNull();
  });
});
