import { Skeleton } from '@/components/ErrorBox';

export default function Loading() {
  return (
    <main>
      <Skeleton lines={4} />
    </main>
  );
}
