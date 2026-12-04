import { Surface } from '@/components/ui/surface.js';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Square } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { isCompositionKey } from '@/lib/todo.js';
import { Textarea } from '@/components/ui/textarea.js';

const LINE_HEIGHT = 20;
const INPUT_PAD = 8;
const EXPANDED_LINES = 4;
const MAX_LINES = 8;

type ChatComposerProps = {
  input: string;
  busy: boolean;
  /** An approval the next message adjusts; focusing the input when it changes. */
  reference?: { id: string; title: string } | null;
  onChange: (value: string) => void;
  onSend: (event: FormEvent) => void;
  /** The conversation's input tools trigger (ComposerToolsButton), always visible next to the input. */
  tools?: ReactNode;
  /** The context usage trigger (ContextUsageButton); omit when the conversation cannot report usage. */
  contextUsage?: ReactNode;
  onStop?: () => void;
  stopping?: boolean;
  placeholder?: string;
  maxLength?: number;
  actionsDisabled?: boolean;
  sendDisabled?: boolean;
  allowSendWhileBusy?: boolean;
  listenForAssistantFocus?: boolean;
  labels?: { input?: string; send?: string; stop?: string };
  /** separate：运行中停止与发送各一个按钮；merged：同一个位置，有内容时发送，没有内容时停止。 */
  submitMode?: 'separate' | 'merged';
  /** inline：现有桌面单行排列；mobile：⋯/输入/用量/发送一行，展开后输入在上、控件在底行。 */
  arrangement?: 'inline' | 'mobile';
  /** Controlled expansion for the mobile arrangement; omit to keep the focus/content-driven behavior. */
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
};

export function ChatComposer({
  input, busy, reference, onChange, onSend, tools, contextUsage, onStop, stopping,
  placeholder, maxLength, actionsDisabled, sendDisabled, allowSendWhileBusy, labels, submitMode = 'separate', listenForAssistantFocus = true,
  arrangement = 'inline', expanded: expandedProp, onExpandedChange,
}: ChatComposerProps) {
  const { t } = useTranslation('chat');
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const composing = useRef(false);
  const [focused, setFocused] = useState(false);
  const [justSent, setJustSent] = useState(false);
  const autoExpanded = (focused || input.trim().length > 0) && !justSent;
  const expanded = expandedProp ?? autoExpanded;
  // Collapsing on blur resizes the thread. When a pointer press caused the blur, wait until it is
  // released so the press and release land on the same control and its click is not lost.
  const pointerDown = useRef(false);
  const cancelCollapse = useRef(() => {});
  useEffect(() => {
    const down = () => { pointerDown.current = true; };
    const up = () => { pointerDown.current = false; };
    // A native context menu or the window losing focus can swallow the release; do not stay "pressed".
    // Element blurs also reach a window capture listener, so only the window's own blur counts.
    const windowBlur = (event: FocusEvent) => { if (event.target === window) up(); };
    const reset = ['pointerup', 'pointercancel', 'contextmenu'] as const;
    window.addEventListener('pointerdown', down, true);
    for (const type of reset) window.addEventListener(type, up, true);
    window.addEventListener('blur', windowBlur);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      for (const type of reset) window.removeEventListener(type, up, true);
      window.removeEventListener('blur', windowBlur);
      cancelCollapse.current();
    };
  }, []);
  const collapse = () => {
    setFocused(false);
    // Keep a draft open; an empty composer returns to the resting single line.
    if (!input.trim()) onExpandedChange?.(false);
  };
  const handleBlur = () => {
    cancelCollapse.current();
    if (!pointerDown.current) { collapse(); return; }
    let timer = 0;
    const stopListening = () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
    };
    function release() {
      stopListening();
      timer = window.setTimeout(() => { if (document.activeElement !== textareaRef.current) collapse(); }, 0);
    }
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    cancelCollapse.current = () => { stopListening(); window.clearTimeout(timer); };
  };
  useEffect(() => {
    if (!listenForAssistantFocus) return;
    const focus = () => textareaRef.current?.focus();
    window.addEventListener('dovun-focus-assistant', focus);
    return () => window.removeEventListener('dovun-focus-assistant', focus);
  }, [listenForAssistantFocus]);
  useEffect(() => { if (reference) textareaRef.current?.focus(); }, [reference?.id]);
  const resize = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const min = (expanded ? EXPANDED_LINES : 1) * LINE_HEIGHT + INPUT_PAD;
    const max = MAX_LINES * LINE_HEIGHT + INPUT_PAD;
    // The phone's resting row stays one line even when it keeps a draft; expanding reveals the rest.
    const height = arrangement === 'mobile' && !expanded ? min : Math.max(min, Math.min(el.scrollHeight, max));
    el.style.height = `${height}px`;
    el.style.overflowY = expanded && el.scrollHeight > max ? 'auto' : 'hidden';
  };
  useEffect(resize, [input, expanded, arrangement]);
  const showSend = !busy || allowSendWhileBusy;
  const canSend = showSend && !actionsDisabled && !sendDisabled && !!input.trim();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !composing.current && !isCompositionKey(event.nativeEvent)) {
      event.preventDefault();
      if (canSend) handleSubmit(event);
    }
  };
  const handleSubmit = (event: FormEvent) => {
    if (actionsDisabled || sendDisabled) { event.preventDefault(); return; }
    if (canSend) { setJustSent(true); onExpandedChange?.(false); }
    onSend(event);
  };
  const merged = submitMode === 'merged' && busy && !!onStop;
  const submitClass = arrangement === 'mobile' ? 'composer-submit size-11 rounded-full' : 'size-8 rounded-full';
  const submitControls = merged ? (input.trim()
    ? <Button type="submit" size="icon" className={submitClass} disabled={!canSend} aria-label={labels?.send ?? t('composer.send')} title={labels?.send}><ArrowUp /></Button>
    : <Button type="button" size="icon" className={submitClass} onClick={onStop} disabled={stopping || actionsDisabled} aria-label={labels?.stop ?? t('composer.stop')} title={labels?.stop}><Square className="size-3 fill-current" /></Button>) : <>
            {busy && <Button type="button" size="icon" className={submitClass} onClick={onStop} disabled={stopping || actionsDisabled} aria-label={labels?.stop ?? t('composer.stop')} title={labels?.stop}><Square className="size-3 fill-current" /></Button>}
            {showSend && <Button type="submit" size="icon" className={submitClass} disabled={!canSend} aria-label={labels?.send ?? t('composer.send')} title={labels?.send}><ArrowUp /></Button>}
  </>;
  const textarea = <Textarea variant="inline"
    ref={textareaRef}
    aria-label={labels?.input ?? t('composer.askAi')}
    value={input}
    rows={1}
    maxLength={maxLength}
    placeholder={placeholder ?? t('composer.placeholder')}
    className="min-w-0 flex-1 resize-none px-1 py-1 text-[13px] leading-5 transition-[height] duration-[240ms] ease-[cubic-bezier(0.23,1,0.32,1)]"
    onFocus={() => {
      cancelCollapse.current(); setFocused(true); setJustSent(false);
      if (arrangement === 'mobile') onExpandedChange?.(true);
    }}
    onBlur={handleBlur}
    onChange={(event) => {
      setJustSent(false);
      if (arrangement === 'mobile') onExpandedChange?.(true);
      onChange(event.target.value);
    }}
    onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => { composing.current = false; }}
    onKeyDown={onKeyDown}
  />;
  return (
    <form className="assistant-composer flex shrink-0 flex-col gap-2 px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-2" onSubmit={handleSubmit}>
      <Surface as="div" tone="input" className="assistant-input-box" data-compact-composer data-arrangement={arrangement} data-expanded={expanded ? 'true' : 'false'} data-tools={expanded || busy ? 'open' : 'folded'}>
        {arrangement === 'mobile' ? <div className="composer-field" data-layout="mobile">
          {textarea}
          <div className="composer-tool-slot">{tools}</div>
          <div className="composer-action-slot">{contextUsage}{submitControls}</div>
        </div> : <div className="composer-field">
          {textarea}
          {tools}
          {contextUsage}
          {submitControls}
        </div>}
      </Surface>
      {stopping && <p className="text-center text-[10px] text-muted-foreground">{t('composer.stopping')}</p>}
    </form>
  );
}
