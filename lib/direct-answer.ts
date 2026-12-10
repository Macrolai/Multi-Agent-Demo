const CODING_TERMS =
  /(代码|实现|开发|修复|测试|部署|接口|api|页面|组件|样式|数据库|日志|bug|需求|方案|架构|登录|注册|前端|后端|项目|脚本|函数|报错|性能|重构|配置|上线|版本|路由|按钮|表单|交互|设计|文档|评审|排查|调试)/i;

const DATETIME_TERMS =
  /(今天|明天|昨天|前天|后天|现在|当前|几点|几号|几月|日期|星期|周几|今年|年份|月份|什么时候|何时|时间)/;

const QUESTION_END = /[?？]\s*$|(?:吗|呢|多少|几号|几点|星期几|周几)\s*$/;
const GENERAL_QUESTION = /(什么|谁|哪里|哪儿|为什么|怎么|如何|多少|是不是|能不能|可不可以|要不要)/;
const GREETING = /^(你好|您好|hi|hello|嗨|在吗|你是谁|谢谢|多谢)[!！。.\s]*$/i;

/** 与 coding 无关、适合 Macro 直接回答的日期/时间问题。 */
export function isDateTimeQuestion(input: string): boolean {
  const text = input.trim();
  if (!text || Array.from(text).length > 60) return false;
  if (CODING_TERMS.test(text)) return false;
  return DATETIME_TERMS.test(text);
}

/**
 * 判断是否由 Macro 直接回答：
 * - 日期/时间问题（今天几号、现在几点、星期几…）；
 * - 不含 coding 关键词的短问句/简单常识问题；
 * - 问候语。
 * coding/项目类请求仍返回 false，走 Macro 规划与分工。
 */
export function isDirectMacroQuestion(input: string): boolean {
  const text = input.trim();
  if (!text || Array.from(text).length > 60) return false;
  if (CODING_TERMS.test(text)) return false;
  if (isDateTimeQuestion(text)) return true;
  if (GREETING.test(text)) return true;
  return (
    Array.from(text).length <= 40 &&
    (QUESTION_END.test(text) || GENERAL_QUESTION.test(text))
  );
}

export function formatCurrentDateTime(now: Date = new Date()): string {
  const date = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
    timeZoneName: "short",
  }).format(now);
  const time = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(now);
  return `${date} ${time}`;
}

/** 无 LLM 时也能正确回答日期/时间问题。 */
export function buildDateTimeAnswer(
  input: string,
  now: Date = new Date(),
): string | null {
  if (!isDateTimeQuestion(input)) return null;
  const text = input.trim();
  const wantsTime = /(几点|时间|什么时候|何时)/.test(text);
  const wantsDate = /(几号|几月|日期|今天|明天|昨天|星期|周几|今年|年份|月份)/.test(text);
  const label = wantsTime && wantsDate
    ? "当前日期和时间"
    : wantsTime
      ? "当前时间"
      : "今天的日期";
  return `${label}：${formatCurrentDateTime(now)}。`;
}
