'use client';

import { createContext, useContext, useMemo } from 'react';
import { BffClient } from './bff-client';
import { useConfig } from './config';

const Ctx = createContext<BffClient | null>(null);

/** One BffClient per page load so parallel 401s share a single refresh. */
export function BffProvider({ children }: { children: React.ReactNode }) {
  const { bffUrl } = useConfig();
  const client = useMemo(
    () =>
      new BffClient(
        bffUrl,
        (...a) => fetch(...a),
        () => {
          // Session cannot be renewed: go to login and come back afterwards.
          const here = window.location.pathname + window.location.search;
          window.location.assign(`/login?next=${encodeURIComponent(here)}`);
        },
      ),
    [bffUrl],
  );
  return <Ctx.Provider value={client}>{children}</Ctx.Provider>;
}

export function useBff(): BffClient {
  const v = useContext(Ctx);
  if (!v) throw new Error('BffProvider missing');
  return v;
}
