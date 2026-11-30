/** 窄图标栏上下箭头区的高度（px），上下各一条。 */
export const COMPACT_NAV_SLOT = 20;

// Windows 缩放下 scrollTop 常带小数，留 1px 容差，避免到底后箭头还残留。
const TOLERANCE = 1;

export type CompactNavEdges = { overflow: boolean; up: boolean; down: boolean };

/**
 * room 是整个滚动区域（含两条箭头区）的高度。是否溢出按 room 判断，
 * 箭头区出现后滚动区变矮也不会反过来改变判断，避免来回闪。
 */
export function compactNavEdges(scrollTop: number, scrollHeight: number, clientHeight: number, room: number): CompactNavEdges {
  const overflow = scrollHeight > room + TOLERANCE;
  const max = scrollHeight - clientHeight;
  return { overflow, up: overflow && scrollTop > TOLERANCE, down: overflow && scrollTop < max - TOLERANCE };
}

/**
 * 点一次箭头翻一组：向下对齐到下一组的顶，向上对齐到上一组的顶。
 * 一组比可视区还高时改按 80% 可视高度翻，避免跳过中间的图标。
 */
export function compactNavStepTarget(scrollTop: number, scrollHeight: number, clientHeight: number, groupTops: readonly number[], direction: 1 | -1) {
  const max = Math.max(0, scrollHeight - clientHeight);
  const tops = [0, ...groupTops].sort((a, b) => a - b);
  let target = direction > 0
    ? (tops.find(top => top > scrollTop + 2) ?? max)
    : ([...tops].reverse().find(top => top < scrollTop - 2) ?? 0);
  if (Math.abs(target - scrollTop) > clientHeight) target = scrollTop + direction * Math.round(clientHeight * 0.8);
  return Math.max(0, Math.min(max, target));
}
