import { useEffect, useRef } from 'react';
import type { BulkMailDeliveryMode, BulkMailPreview } from '../../src/api/client';

type Props = {
  preview: BulkMailPreview;
  submitting: boolean;
  error: string;
  onBack: () => void;
  onConfirm: (mode: BulkMailDeliveryMode) => void;
};

export default function ConfirmationDialog({ preview, submitting, error, onBack, onConfirm }: Props) {
  const mode = preview.delivery_mode;
  const knownMode = mode === 'staging_oci' || mode === 'mock';
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} aria-labelledby="bulk-confirm-title" aria-describedby="bulk-delivery-mode" aria-modal="true"
      onCancel={(event) => { event.preventDefault(); if (!submitting) onBack(); }}
      className="max-h-[90dvh] w-[min(36rem,94vw)] overflow-y-auto rounded-lg p-0 text-slate-900 shadow-xl backdrop:bg-slate-950/60">
      <header className="border-b px-5 py-4">
        <h2 id="bulk-confirm-title" className="text-xl font-semibold">确认群发邮件</h2>
        <p id="bulk-delivery-mode" className="mt-1 font-medium">
          {mode === 'staging_oci' && '本次为真实投递'}
          {mode === 'mock' && '本次为模拟发送'}
          {!knownMode && '无法确认发信模式，请返回后重新预览。'}
        </p>
      </header>
      <div className="space-y-4 px-5 py-4">
        <section>
          <h3 className="font-semibold">收件范围</h3>
          <p className="mt-1">{preview.locations.length} 个地点 · {preview.person_count} 人 · {preview.address_count} 个收件地址</p>
          <ul className="mt-2 divide-y rounded border px-3 text-sm">
            {preview.locations.map((place) => (
              <li key={place.id} className="flex justify-between gap-3 py-2"><span>{place.name}</span><span>{place.count} 人</span></li>
            ))}
          </ul>
        </section>
        <section><h3 className="font-semibold">标题</h3><p className="mt-1 whitespace-pre-wrap break-words">{preview.subject}</p></section>
        <section><h3 className="font-semibold">正文</h3><p className="mt-1 whitespace-pre-wrap break-words">{preview.body}</p></section>
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      </div>
      <footer className="flex justify-end gap-3 border-t p-4">
        <button type="button" autoFocus onClick={onBack} disabled={submitting} className="rounded border px-4 py-2">返回修改</button>
        <button type="button" onClick={() => { if (knownMode) onConfirm(mode); }} disabled={submitting || !knownMode}
          className="rounded bg-emerald-700 px-4 py-2 font-medium text-white disabled:opacity-60">{submitting ? '提交中…' : '提交群发'}</button>
      </footer>
    </dialog>
  );
}
