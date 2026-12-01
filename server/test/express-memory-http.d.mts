import type { OutgoingHttpHeaders, RequestListener } from 'node:http';
export function expressMemoryHttp(app: RequestListener, method: string, path: string, body?: unknown, headers?: Record<string,string>): Promise<{
  status: number;
  headers: OutgoingHttpHeaders;
  text: string;
  body: any;
}>;
