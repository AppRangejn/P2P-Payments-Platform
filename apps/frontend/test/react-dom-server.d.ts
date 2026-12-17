// @types/react-dom is not installed; the tests only need renderToString.
declare module 'react-dom/server' {
  export function renderToString(element: unknown): string;
}
