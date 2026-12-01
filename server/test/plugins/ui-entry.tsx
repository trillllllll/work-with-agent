import React from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ConnectionsPage } from '../../../client/src/components/workspace/ConnectionsPage.js';
import { setCsrfToken } from '../../../client/src/lib/api.js';
import '../../../client/src/i18n/index.js';
setCsrfToken(document.querySelector('meta[name=csrf]')!.getAttribute('content')!);
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <ConnectionsPage topics={[]} />
  </QueryClientProvider>,
);
