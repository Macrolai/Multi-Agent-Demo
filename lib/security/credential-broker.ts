/**
 * T7：凭据代理。
 *
 * Agent 只能拿到 handle（cred://name），真实密钥保存在 broker 内，仅在
 * 受控工具真正发起请求时解析；任何进入提示词、审计事件或日志的文本都先脱敏。
 */
export class CredentialBroker {
  private readonly secrets = new Map<string, string>();

  /** 登记密钥并返回 handle；重复登记同名 handle 会覆盖旧值。 */
  issue(name: string, secret: string): string {
    if (!name.trim()) throw new Error("credential name is required");
    if (!secret) throw new Error("credential secret is required");
    const handle = `cred://${name.trim()}`;
    this.secrets.set(handle, secret);
    return handle;
  }

  has(handle: string): boolean {
    return this.secrets.has(handle);
  }

  /** 仅受控工具可调用；返回原始值，调用方不得写入事件、日志或提示词。 */
  resolve(handle: string): string {
    const secret = this.secrets.get(handle);
    if (!secret) throw new Error(`unknown credential handle: ${handle}`);
    return secret;
  }

  handles(): string[] {
    return Array.from(this.secrets.keys());
  }

  redact(text: string): string {
    return redactSecrets(text, this.secrets.values());
  }

  /** 从 ATOMS_CRED_ 前缀的环境变量加载；变量名转为小写 handle。 */
  static fromEnv(env: Record<string, string | undefined> = process.env): CredentialBroker {
    const broker = new CredentialBroker();
    for (const [key, value] of Object.entries(env)) {
      if (!key.startsWith("ATOMS_CRED_") || !value) continue;
      const name = key.slice("ATOMS_CRED_".length).toLowerCase();
      if (!name) continue;
      try {
        broker.issue(name, value);
      } catch {
        // 空值已跳过；非法名称不影响其它凭据。
      }
    }
    return broker;
  }
}

/** 按长度倒序替换，避免短密钥先替换破坏长密钥匹配。 */
export function redactSecrets(text: string, secrets: Iterable<string>): string {
  let result = text;
  const ordered = Array.from(secrets)
    .filter((secret) => secret.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const secret of ordered) {
    result = result.split(secret).join("[redacted]");
  }
  return result;
}

/** 阻止把真实密钥写入审计事件；命中时抛出结构化错误。 */
export function assertNoSecrets(text: string, secrets: Iterable<string>): void {
  for (const secret of secrets) {
    if (secret.length > 0 && text.includes(secret)) {
      throw new Error("secret leaked into audit payload");
    }
  }
}
