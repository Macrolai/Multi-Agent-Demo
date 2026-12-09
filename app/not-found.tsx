import Link from "next/link";

export default function NotFound() {
  return (
    <div className="mx-auto flex w-full max-w-[740px] flex-col items-start px-6 py-16">
      <h1 className="text-h1 text-ink-primary">页面不存在</h1>
      <p className="mt-2 text-body text-ink-secondary">这个项目或任务可能已被删除。</p>
      <Link href="/" className="mt-6 text-body-strong text-brand-text hover:underline">
        回到首页
      </Link>
    </div>
  );
}
