'use client';

import { ErrorBox } from '@/components/ErrorBox';

// Generic text only: the error message/digest is never rendered (no leaks).
export default function AppError({ reset }: { error: Error; reset: () => void }) {
  return (
    <main>
      <ErrorBox message="Щось пішло не так. Спробуйте ще раз.">
        <p>
          <button type="button" onClick={reset}>
            Повторити
          </button>
        </p>
      </ErrorBox>
    </main>
  );
}
