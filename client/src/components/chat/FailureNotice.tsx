import { useTranslation } from 'react-i18next';
import { Copy } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button.js';
import type { AssistantFailure } from '@/chat.js';

/**
 * Persistent error line on a failed assistant reply. Shows the short error and,
 * when available, a copyable diagnostic ID that matches the server log. Never
 * shows server-side request details. A user stop renders nothing extra.
 */
export function FailureNotice({ failure }: { failure?: AssistantFailure }) {
  const { t } = useTranslation('chat');
  if (failure?.kind === 'stopped') return null;
  const text = failure?.kind === 'error' && failure.message ? failure.message
    : failure?.kind === 'interrupted' ? t('messageItem.failure.interrupted')
      : t('messageItem.failure.fallback');
  const diagnosticId = failure?.kind === 'error' ? failure.diagnosticId : undefined;
  return (
    <div className="mt-1.5 flex flex-col gap-1 text-xs leading-relaxed" data-testid="assistant-failure">
      <p className="text-destructive">{text}</p>
      {diagnosticId ? (
        <p className="flex items-center gap-1 text-muted-foreground">
          <span>{t('messageItem.failure.diagnosticLabel')}</span>
          <code className="font-mono select-all" data-testid="assistant-failure-id">{diagnosticId}</code>
          <Button variant="ghost" size="icon-sm" aria-label={t('messageItem.failure.copyDiagnostic')} title={t('messageItem.failure.copyDiagnostic')} onClick={() => void navigator.clipboard.writeText(diagnosticId).then(() => toast.success(t('messageItem.failure.diagnosticCopied')), () => toast.error(t('clipboard.copyFailed')))}><Copy className="size-3.5" /></Button>
        </p>
      ) : (
        <p className="text-muted-foreground">{t('messageItem.failure.noDiagnostic')}</p>
      )}
    </div>
  );
}
