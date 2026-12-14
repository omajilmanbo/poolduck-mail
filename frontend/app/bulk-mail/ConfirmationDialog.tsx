import { useEffect, useRef } from 'react';
import type { BulkMailPreview } from '../../src/api/client';

type Props = {
  preview: BulkMailPreview;
  submitting: boolean;
  error: string;
  onBack: () => void;
  onConfirm: () => void;
};

export default function ConfirmationDialog({ preview, submitting, error, onBack, onConfirm }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="bulk-confirm-title" aria-modal="true"
      onCancel={(event) => { event.preventDefault(); if (!submitting) onBack(); }}
      className="max-h-[90dvh] w-[min(36rem,94vw)] overflow-y-auto rounded-lg p-0 text-slate-900 shadow-xl backdrop:bg-slate-950/60">
      <header className="border-b px-5 py-4">
        <h2 id="bulk-confirm-title" className="text-xl font-semibold">一斉メールの送信確認</h2>
      </header>
      <div className="space-y-4 px-5 py-4">
        <section>
          <h3 className="font-semibold">送信先の内訳</h3>
          <p className="mt-1">{preview.locations.length}拠点・{preview.person_count}人・{preview.address_count}件のメールアドレス</p>
          <ul className="mt-2 divide-y rounded border px-3 text-sm">
            {preview.locations.map((place) => (
              <li key={place.id} className="flex justify-between gap-3 py-2"><span>{place.name}</span><span>{place.count}人</span></li>
            ))}
          </ul>
        </section>
        <section><h3 className="font-semibold">件名</h3><p className="mt-1 whitespace-pre-wrap break-words">{preview.subject}</p></section>
        <section><h3 className="font-semibold">本文</h3><p className="mt-1 whitespace-pre-wrap break-words">{preview.body}</p></section>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      </div>
      <footer className="flex justify-end gap-3 border-t p-4">
        <button type="button" autoFocus onClick={onBack} disabled={submitting} className="rounded border px-4 py-2">編集に戻る</button>
        <button type="button" onClick={onConfirm} disabled={submitting}
          className="rounded bg-emerald-700 px-4 py-2 font-medium text-white disabled:opacity-60">{submitting ? '送信を依頼しています…' : '一斉送信する'}</button>
      </footer>
    </dialog>
  );
}
