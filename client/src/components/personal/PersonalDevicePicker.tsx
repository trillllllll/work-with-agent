import { useRef, useState, type RefObject } from 'react';
import { Laptop } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { ChoiceList } from '@/components/ui/choice-list.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';

export type DeviceChoice = { id: string; nodeId: string; name: string; computer: string; path: string };

export function PersonalDevicePicker({ choices, busy, error, choose, cancel, returnFocus }: {
  choices: DeviceChoice[];
  busy: boolean;
  error: string;
  choose: (choice: DeviceChoice) => void;
  cancel: () => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('chat');
  const [selection, setSelection] = useState('');
  const opener = useRef<HTMLElement | null>(null);
  const selected = choices.find((choice) => choice.id === selection);
  return <Dialog open onOpenChange={(open) => { if (!open && !busy) cancel(); }}>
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
        id: choice.id,
        label: choice.computer,
        description: [t('personal.online'), choice.name, choice.path].join(' · '),
        icon: <Laptop size={18} />,
      }))} value={selection} onChange={setSelection} disabled={busy} />
      {error && <p role="alert">{error}</p>}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={cancel}>{t('actions.cancel')}</Button>
        <Button type="button" disabled={busy || !selected} onClick={() => { if (selected) choose(selected); }}>{t('personal.continue')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
