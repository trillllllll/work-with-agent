// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { taskSheetCloseDistance, taskSheetDragTop, taskSheetHalfTop, taskSheetSettle, taskSheetSettleDuration } from './task-sheet-motion.js';

const height = 800;
const half = taskSheetHalfTop(height);

describe('taskSheetHalfTop', () => {
  it('shows three quarters of the viewport', () => {
    expect(half).toBe(200);
  });
});

describe('taskSheetSettle', () => {
  it('snaps to full when released in the upper half of the travel', () => {
    expect(taskSheetSettle(90, height, 0, 'half')).toBe('full');
  });
  it('returns to half when released near it', () => {
    expect(taskSheetSettle(120, height, 0, 'full')).toBe('half');
    expect(taskSheetSettle(half + 40, height, 0, 'half')).toBe('half');
  });
  it('expands on an upward flick even from a short drag', () => {
    expect(taskSheetSettle(180, height, -0.8, 'half')).toBe('full');
  });
  it('a downward flick from full stops at half', () => {
    expect(taskSheetSettle(60, height, 0.9, 'full')).toBe('half');
  });
  it('closes only after the sheet was pulled well below half', () => {
    expect(taskSheetSettle(half + taskSheetCloseDistance(height), height, 0, 'half')).toBe('close');
    expect(taskSheetSettle(half + 10, height, 0.9, 'half')).toBe('half');
    expect(taskSheetSettle(half + 60, height, 0.9, 'half')).toBe('close');
  });
});

describe('taskSheetDragTop', () => {
  it('resists dragging past full and stops at the bottom edge', () => {
    expect(taskSheetDragTop(-100, height)).toBe(-30);
    expect(taskSheetDragTop(900, height)).toBe(height);
    expect(taskSheetDragTop(300, height)).toBe(300);
  });
});

describe('taskSheetSettleDuration', () => {
  it('skips animation when motion is reduced', () => {
    expect(taskSheetSettleDuration(400, 0, true)).toBe(0);
  });
  it('stays within a short range', () => {
    expect(taskSheetSettleDuration(10, 0, false)).toBe(160);
    expect(taskSheetSettleDuration(2000, 0, false)).toBe(320);
  });
});
