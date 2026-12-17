import { headers } from 'next/headers';
import './globals.css';
import { BffProvider } from '@/lib/bff-context';
import { ConfigProvider } from '@/lib/config';
import { bffPublicUrl } from '@/lib/server-env';

export const metadata = { title: 'P2P Ledger' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading headers() makes every page dynamic: the BFF address is read from
  // the environment per request (one image, any environment) and the CSP nonce
  // set by middleware can be applied to Next's own scripts.
  headers();
  return (
    <html lang="uk">
      <body>
        <ConfigProvider value={{ bffUrl: bffPublicUrl() }}>
          <BffProvider>{children}</BffProvider>
        </ConfigProvider>
      </body>
    </html>
  );
}
