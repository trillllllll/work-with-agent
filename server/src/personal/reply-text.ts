export const citationPattern = () => /\[(?:\d+)\]\(#source-(\d+)\)/g;
export const withoutCitations = (text: string) => text.replace(citationPattern(), '');
