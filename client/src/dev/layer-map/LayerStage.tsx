import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { cn } from '@/lib/utils.js';
import './layer-map.css';

// Dev-only shell for layer map demos (see .agents/skills/dovun-layer-map).
// i18n-ignore-file: Chinese design demo, not application UI.
// Each layer is a flat plane placed at translateZ(z * gap) inside a preserve-3d scene; the scene is tilted
// with rotateX (pitch) and rotateZ (turn). Never put overflow/filter/opacity<1 on the scene itself: it flattens the layers.

export type LayerTone = 'slate' | 'amber' | 'blue' | 'teal' | 'violet';

export type LayerSpec = {
  /** 0 = background … 4 = transient overlay. Also the z position. */
  z: number;
  name: string;
  tone: LayerTone;
  content: ReactNode;
};

export const LAYER_VIEW = { pitch: 56, turn: -34, gap: 78, keyStep: 5, maxPitch: 85 } as const;

type View = { pitch: number; turn: number };
const clampPitch = (value: number) => Math.min(LAYER_VIEW.maxPitch, Math.max(0, value));

export function LayerStage({ layers, width, height, exploded, focus, label, className }: {
  layers: LayerSpec[];
  /** Scene size in px, i.e. the mocked screen. */
  width: number;
  height: number;
  exploded: boolean;
  /** z of the isolated layer, or null to show all layers. */
  focus: number | null;
  label: string;
  className?: string;
}) {
  const [view, setView] = useState<View>({ pitch: LAYER_VIEW.pitch, turn: LAYER_VIEW.turn });
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; view: View } | null>(null);

  // Drag right turns the stack clockwise (turn decreases); drag up stands it up (pitch increases).
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!exploded) return;
    drag.current = { x: event.clientX, y: event.clientY, view };
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start) return;
    setView({ turn: start.view.turn - (event.clientX - start.x) * 0.4, pitch: clampPitch(start.view.pitch - (event.clientY - start.y) * 0.3) });
  };
  const endDrag = () => { drag.current = null; setDragging(false); };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!exploded) return;
    const step = LAYER_VIEW.keyStep;
    const delta = ({ ArrowLeft: [0, step], ArrowRight: [0, -step], ArrowUp: [step, 0], ArrowDown: [-step, 0] } as Record<string, [number, number]>)[event.key];
    if (!delta) return;
    event.preventDefault();
    setView((current) => ({ pitch: clampPitch(current.pitch + delta[0]), turn: current.turn + delta[1] }));
  };

  const sceneStyle = {
    width, height,
    '--lm-pitch': `${view.pitch}deg`, '--lm-turn': `${view.turn}deg`, '--lm-gap': `${LAYER_VIEW.gap}px`,
  } as CSSProperties;

  return <div className={cn('lm-root', className)} data-exploded={exploded || undefined} data-dragging={dragging || undefined} data-focusing={focus !== null || undefined}>
    <div className="lm-stage" tabIndex={0} role="group" aria-roledescription="可旋转的层级图" aria-label={`${label}。拆开时可拖动或用方向键旋转。`}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endDrag} onPointerCancel={endDrag} onKeyDown={onKeyDown}>
      <div className="lm-scene" style={sceneStyle} inert>
        {layers.map((layer) => <div key={layer.z} className="lm-layer" data-on={focus === layer.z || undefined}
          style={{ '--lm-i': layer.z, '--lm-tone': `var(--tag-${layer.tone}-fg)` } as CSSProperties}>
          {layer.content}
          <span className="lm-tag" aria-hidden="true">{layer.z} {layer.name}</span>
        </div>)}
      </div>
    </div>
    <div className="lm-readout">
      <span className="tabular-nums">{exploded ? `拖动旋转 · 俯仰 ${Math.round(view.pitch)}° · 转角 ${Math.round(view.turn)}°` : '平面视图'}</span>
      <Button variant="ghost" size="sm" disabled={!exploded} onClick={() => setView({ pitch: LAYER_VIEW.pitch, turn: LAYER_VIEW.turn })}><RotateCcw />复位视角</Button>
    </div>
  </div>;
}
