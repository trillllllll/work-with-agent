import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CircleAlert, List, LoaderCircle, MessageSquare, Plus } from 'lucide-react';
import { intlLocale } from '@/i18n/index.js';
import { api } from '@/lib/api.js';
import { lastHarnessSession, type HarnessSessionTarget } from '@/lib/harness-navigation.js';
import { harnessKind, harnessNames } from '../../../../server/src/node-agent/harness-protocol.js';
import { harnessItem } from '@/lib/navigation-items.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.js';

/** 菜单只需要列表行里已有的字段；Harness 名称由调用方解析好再传入。 */
export type HarnessMenuSession = {
  id: string;
  title?: string | null;
  projectName: string;
  harnessName: string;
  nodeName: string | null;
  online: boolean;
  status: string;
  activity?: 'approval' | 'running' | null;
  updatedAt: string;
  unread?: boolean;
};

type RecentList = {
  harnesses?: Array<{ id: string; name: string }>;
  sessions: Array<Omit<HarnessMenuSession, 'harnessName'> & { harness?: string; locationId: string; archived?: boolean }>;
};
export type RecentHarnessMenuSession = HarnessMenuSession & { target: HarnessSessionTarget };

/** 跨 Harness 的最近会话（不含归档）。侧栏入口和对话标题共用同一个查询。 */
export function useRecentHarnessSessions() {
  const list = useQuery({
    queryKey: ['harness-sessions', 'recent-entry'],
    queryFn: ({ signal }) => api<RecentList>('/api/v1/harness-sessions?order=recent', { signal }),
    refetchInterval: 15_000,
    retry: false,
  });
  const sessions: RecentHarnessMenuSession[] = (list.data?.sessions ?? [])
    .filter((session) => !session.archived && Number.isFinite(Date.parse(session.updatedAt)))
    .map((session) => {
      const kind = harnessKind.safeParse(session.harness ?? 'codex').data;
      const harnessName = list.data?.harnesses?.find((item) => item.id === session.harness)?.name ?? (kind ? harnessNames[kind] : session.harness ?? harnessNames.codex);
      return { ...session, harnessName, target: { id: session.id, harness: session.harness ?? 'codex', project: session.locationId } };
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  return { sessions, loading: list.isLoading };
}

/** 入口要回到的会话：上次打开的那条；没有记录时取最近更新的一条；都没有时返回 undefined（打开列表）。 */
export function resumeHarnessTarget(sessions: RecentHarnessMenuSession[]): HarnessSessionTarget | undefined {
  return lastHarnessSession() ?? sessions[0]?.target;
}

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 与会话列表同一套状态判断：离线 > 非就绪 > 待确认 > 运行中。 */
export function harnessSessionStatus(session: Pick<HarnessMenuSession, 'online' | 'status' | 'activity'>, t: Translate) {
  if (!session.online) return { tone: 'muted' as const, text: t('harness.status.offline') };
  if (session.status !== 'ready') return { tone: 'muted' as const, text: t('harness.status.' + session.status) };
  if (session.activity === 'approval') return { tone: 'warning' as const, text: t('harness.waitingApproval') };
  if (session.activity === 'running') return { tone: 'running' as const, text: t('harness.turn.inProgress') };
  return null;
}

function SessionIcon({ session }: { session: HarnessMenuSession }) {
  const live = session.online && session.status === 'ready';
  if (live && session.activity === 'approval') return <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />;
  if (live && session.activity === 'running') return <LoaderCircle className="size-4 shrink-0 animate-spin text-brand-link motion-reduce:animate-none" aria-hidden="true" />;
  return <MessageSquare className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

/**
 * 最近 Harness 会话的快速切换菜单。侧栏入口和对话标题共用同一份，
 * 选中一行只打开那条 sessionId；「全部会话」「新建」交给调用方处理。
 */
export function HarnessSessionMenu({ sessions, currentId, onOpen, onOpenList, onCreate, children, align = 'start', side = 'bottom', limit = 6 }: {
  sessions: HarnessMenuSession[];
  currentId?: string | null;
  onOpen: (id: string) => void;
  onOpenList: () => void;
  onCreate?: () => void;
  children: ReactNode;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
  limit?: number;
}) {
  const { t } = useTranslation('workspace');
  const clock = new Intl.DateTimeFormat(intlLocale(), { month: 'short', day: 'numeric' });
  const recent = sessions.slice().sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).slice(0, limit);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
    <DropdownMenuContent align={align} side={side} className="harness-session-menu w-[min(340px,calc(100vw-24px))]">
      <DropdownMenuLabel className="text-xs font-medium text-muted-foreground">{harnessItem.label}</DropdownMenuLabel>
      {recent.map((session) => {
        const status = harnessSessionStatus(session, t);
        const updated = Date.parse(session.updatedAt);
        return <DropdownMenuItem key={session.id} data-session-id={session.id} aria-current={session.id === currentId ? 'true' : undefined}
          data-current={session.id === currentId || undefined} className="items-start gap-2.5 py-2" onSelect={() => onOpen(session.id)}>
          <span className="mt-0.5"><SessionIcon session={session} /></span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-sm font-medium">
              <span className="truncate">{session.title || session.projectName}</span>
              {session.unread && <span className="size-1.5 shrink-0 rounded-full bg-brand-link" aria-label={t('harness.unread')} />}
            </span>
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="truncate">{session.harnessName} · {session.projectName} · {session.nodeName ?? t('harness.unknownComputer')}</span>
              {status && <span className={'shrink-0 ' + (status.tone === 'warning' ? 'text-warning' : '')}>{status.text}</span>}
            </span>
          </span>
          {Number.isFinite(updated) && <time dateTime={session.updatedAt} className="shrink-0 pt-0.5 text-xs text-muted-foreground tabular-nums">{clock.format(new Date(updated))}</time>}
        </DropdownMenuItem>;
      })}
      {!recent.length && <p className="px-2 py-2 text-sm text-muted-foreground">{t('harness.recent.empty')}</p>}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={onOpenList}><List aria-hidden="true" />{t('harness.recent.listFallback')}</DropdownMenuItem>
      {onCreate && <DropdownMenuItem onSelect={onCreate}><Plus aria-hidden="true" />{t('harness.new')}</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>;
}
