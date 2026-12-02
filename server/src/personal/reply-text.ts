// Providers can emit protocol in ordinary text even when no tools were sent.
// Keep only the prose preceding it. Do not interpret any of it as an action.
const protocol = /<\||<\/?(?:tool[_-]?calls?|tool[_-]?use|tool[_-]?response|function[_-]?calls?|tool_result|think|analysis|invoke|function)(?=[\s=>/]|$)|\[(?:\/?TOOL_CALLS?|\/?TOOL_RESULTS?|\/?INST|\/?AVAILABLE_TOOLS)\]|(?:^|\n)\s*(?:tool_calls?|function_call|tool_call_id)\s*[:=]|["'](?:tool_calls|function_call|tool_call_id)["']\s*:|\{\s*"(?:name|recipient)"\s*:\s*"[^"\r\n]+"[^{}]{0,512}"arguments"\s*:/im;

export function personalReplyText(raw: string, streaming = false) {
  const marker = raw.search(protocol);
  if (marker >= 0) {
    return raw.slice(0, marker).replace(/(?:\s*\x60{3}[a-z]*|\s*[\[{])\s*$/i, '').trimEnd();
  }
  if (!streaming) return raw;
  // Keep the trailing line until a split marker or JSON envelope can be ruled out.
  return raw.slice(0, Math.max(0, raw.lastIndexOf('\n')));
}

export const citationPattern = () => /\[(?:\d+)\]\(#source-(\d+)\)/g;
export const withoutCitations = (text: string) => text.replace(citationPattern(), '');
