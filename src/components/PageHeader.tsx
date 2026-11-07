interface PageHeaderProps {
  title: string;
  summary: string;
}

export function PageHeader({ title, summary }: PageHeaderProps) {
  return (
    <header className="mb-5">
      <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-1 text-sm text-fg-muted">{summary}</p>
    </header>
  );
}
