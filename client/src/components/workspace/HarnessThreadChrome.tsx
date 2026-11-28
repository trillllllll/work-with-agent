import { CircleAlert, LoaderCircle, WifiOff } from 'lucide-react';
import { Badge } from '@/components/ui/badge.js';
import { Button } from '@/components/ui/button.js';
import './harness-thread-chrome.css';

export type HarnessStatusTone = 'ready' | 'running' | 'attention' | 'offline' | 'muted';

const icons = { running: LoaderCircle, attention: CircleAlert, offline: WifiOff } as const;

/**
 * 对话头部的状态胶囊。需要用户处理（attention）时可以点，点了跳到会话流里的确认卡片；
 * 其他状态只是标签，不做成按钮，避免给出不存在的操作。
 */
export function HarnessStatusPill({ tone, label, onClick }: { tone: HarnessStatusTone; label: string; onClick?: () => void }) {
  const Icon = tone in icons ? icons[tone as keyof typeof icons] : null;
  const content = <>
    {Icon ? <Icon className={'size-3.5 shrink-0' + (tone === 'running' ? ' animate-spin motion-reduce:animate-none' : '')} aria-hidden="true" />
      : <span className="harness-status-dot" aria-hidden="true" />}
    <span className="truncate">{label}</span>
  </>;
  if (onClick) return <Button type="button" variant="ghost" size="sm" className="harness-status-pill" data-tone={tone} onClick={onClick}>{content}</Button>;
  return <Badge variant="outline" className="harness-status-pill" data-tone={tone} role="status">{content}</Badge>;
}
