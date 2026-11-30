import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { chatEvidenceUrl, type ChatEvidenceLink as Citation } from '../../../../server/src/domain/chat-evidence.js';

export function ChatEvidenceLink({ citation }: { citation: Citation }) {
  const { t } = useTranslation('proposals');
  const href = chatEvidenceUrl(citation);
  return href ? <Button asChild variant="link" size="sm"><a href={href} target="_blank" rel="noreferrer">{t('evidence.readSource')}</a></Button> : null;
}
