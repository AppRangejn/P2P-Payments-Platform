export function ErrorBox({ message, children }: { message: string; children?: React.ReactNode }) {
  return (
    <div role="alert" style={{ color: '#cf222e', border: '1px solid #cf222e', padding: 8, borderRadius: 6 }}>
      {message}
      {children}
    </div>
  );
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div aria-busy="true" aria-label="Завантаження">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} style={{ height: 14, margin: '8px 0', background: '#eaeef2', borderRadius: 4, width: `${90 - i * 12}%` }} />
      ))}
    </div>
  );
}
