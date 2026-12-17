'use client';

import { createContext, useContext } from 'react';

/** Values the browser needs, injected by the root layout at REQUEST time. */
export interface ClientConfig {
  bffUrl: string;
}

const Ctx = createContext<ClientConfig | null>(null);

export function ConfigProvider({
  value,
  children,
}: {
  value: ClientConfig;
  children: React.ReactNode;
}) {
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useConfig(): ClientConfig {
  const v = useContext(Ctx);
  if (!v) throw new Error('ConfigProvider missing');
  return v;
}
