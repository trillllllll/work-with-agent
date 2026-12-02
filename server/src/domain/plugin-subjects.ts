export const pluginSubjects = ['workbench', 'work', 'study'] as const;

export function isPluginSubject(value: unknown): value is (typeof pluginSubjects)[number] {
  return pluginSubjects.some(subject => subject === value);
}
