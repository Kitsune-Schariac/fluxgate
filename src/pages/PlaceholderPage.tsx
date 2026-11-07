import { Construction } from 'lucide-react';

import { PageHeader } from '../components/PageHeader';

interface PlaceholderPageProps {
  title: string;
  summary: string;
}

export function PlaceholderPage({ title, summary }: PlaceholderPageProps) {
  return (
    <>
      <PageHeader title={title} summary={summary} />
      <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-line px-6 py-16 text-fg-muted">
        <Construction aria-hidden size={28} strokeWidth={1.6} />
        <p className="text-sm">此页面开发中</p>
      </div>
    </>
  );
}
