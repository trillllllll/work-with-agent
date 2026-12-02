import { useRef, useState, type RefObject } from 'react';
import { Laptop } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { ChoiceList } from '@/components/ui/choice-list.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';

export type DeviceChoice = { id: string; nodeId: string; name: string; computer: string; path: string };

export function PersonalDevicePicker({ choices, busy, expired, error, choose, cancel, dismiss, returnFocus }: {
  choices: DeviceChoice[];
  busy: boolean;
  expired?: boolean;
  error: string;
  choose: (choice: DeviceChoice) => void;
  cancel: () => void;
  dismiss?: () => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('chat');
  const [selection, setSelection] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const choiceKey = (choice: DeviceChoice) => JSON.stringify([choice.nodeId, choice.id]);
  const selected = choices.find((choice) => choiceKey(choice) === selection);
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) (dismiss ?? cancel)(); }}>
    <DialogContent showCloseButton={false} className="max-h-[85dvh] overflow-y-auto"
      onOpenAutoFocus={() => { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }}
      onCloseAutoFocus={(event) => {
        const target = opener.current;
        const focus = target && target !== document.body && target.getClientRects().length && !target.matches(':disabled')
          ? target : returnFocus.current;
        if (focus) { event.preventDefault(); focus.focus({ preventScroll: true }); }
      }}>
      <DialogHeader>
        <DialogTitle>{t('personal.chooseDevice')}</DialogTitle>
        <DialogDescription>{t('personal.chooseDeviceHint')}</DialogDescription>
      </DialogHeader>
      <ChoiceList label={t('personal.availableDevices')} options={choices.map((choice) => ({
        id: choiceKey(choice),
        label: choice.computer,
        description: [t('personal.online'), choice.name, choice.path].join(' · '),
        icon: <Laptop size={18} />,
      }))} value={selection} onChange={setSelection} disabled={busy || expired} />
      {expired && <p role="status">{t('personal.choiceExpired')}</p>}
      {error && <p role="alert">{error}</p>}
      <DialogFooter>
        {dismiss && <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={dismiss}>{t('personal.chooseLater')}</Button>}
        <Button type="button" variant="outline" className="min-h-11" disabled={busy || expired} onClick={cancel}>{t('actions.cancel')}</Button>
        <Button type="button" className="min-h-11" disabled={busy || expired || !selected} onClick={() => { if (selected) choose(selected); }}>{t('personal.continue')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
