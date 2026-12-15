'use client';

import { useEffect, useState } from 'react';
import {
  InvalidPersonCodeError,
  RenderedPersonActionCode,
  createPersonActionCodesZip,
  downloadBlob,
  downloadDataUrl,
  personActionCodesZipFilename,
  renderPersonActionCodes,
} from '../../src/codes/person-action-codes';

type PersonActionCodesDialogProps = {
  personCode: string;
  onClose: () => void;
  renderCodes?: typeof renderPersonActionCodes;
  createZip?: typeof createPersonActionCodesZip;
  saveDataUrl?: typeof downloadDataUrl;
  saveBlob?: typeof downloadBlob;
};

export default function PersonActionCodesDialog({
  personCode,
  onClose,
  renderCodes = renderPersonActionCodes,
  createZip = createPersonActionCodesZip,
  saveDataUrl = downloadDataUrl,
  saveBlob = downloadBlob,
}: PersonActionCodesDialogProps) {
  const [assets, setAssets] = useState<RenderedPersonActionCode[]>([]);
  const [error, setError] = useState('');
  const [zipPending, setZipPending] = useState(false);

  useEffect(() => {
    let active = true;
    setAssets([]);
    setError('');
    renderCodes(personCode)
      .then((rendered) => { if (active) setAssets(rendered); })
      .catch((cause) => {
        if (active) {
          setError(cause instanceof InvalidPersonCodeError
            ? cause.message
            : '入退室コードの画像を作成できませんでした。もう一度お試しください。');
        }
      });
    return () => { active = false; };
  }, [personCode, renderCodes]);

  useEffect(() => {
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  async function downloadZip() {
    setZipPending(true);
    setError('');
    try {
      const blob = await createZip(assets);
      saveBlob(blob, personActionCodesZipFilename(personCode));
    } catch {
      setError('ZIPファイルをダウンロードできませんでした。もう一度お試しください。');
    } finally {
      setZipPending(false);
    }
  }

  return (
    <div
      aria-modal="true"
      aria-labelledby="action-codes-title"
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/60 p-2 sm:items-center sm:p-4"
      onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}
      role="dialog"
    >
      <section className="flex max-h-[calc(100dvh-1rem)] w-full max-w-5xl flex-col overflow-hidden rounded-lg bg-white shadow-xl sm:max-h-[calc(100dvh-2rem)]">
        <header className="flex shrink-0 items-start justify-between gap-4 px-4 pb-4 pt-4 sm:px-5 sm:pt-5">
          <div>
            <h2 id="action-codes-title" className="text-xl font-semibold">利用者の入退室コード</h2>
            <p className="mt-1 font-mono text-sm text-slate-600">{personCode || '利用者コードが未設定です'}</p>
          </div>
          <button aria-label="入退室コードのプレビューを閉じる" className="rounded border px-3 py-1.5" onClick={onClose}>閉じる</button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 sm:px-5 sm:pb-5">
        <p className="mb-4 text-sm text-slate-600">
          画像に含まれるのは入室・退室の区分と利用者コードのみです。氏名やメールアドレスは含まれません。画像はこの端末で作成され、サーバーには送信・保存されません。
        </p>
        {error ? <p className="mb-4 rounded bg-red-50 p-3 text-sm text-red-700" role="alert">{error}</p> : null}
        {!error && assets.length === 0 ? <p className="py-10 text-center text-slate-600">この端末で画像を作成しています…</p> : null}

        {assets.length > 0 ? (
          <>
            <div className="grid gap-4 md:grid-cols-2">
              {assets.map((asset) => (
                <article className="flex min-w-0 flex-col rounded-lg border p-4" key={`${asset.action}-${asset.format}`}>
                  <h3 className="mb-3 font-medium">{asset.title}</h3>
                  <div className="flex min-h-64 grow items-center justify-center overflow-auto rounded bg-slate-50 p-3">
                    <img alt={`${asset.title}のプレビュー`} className="max-h-80 max-w-full" src={asset.dataUrl} />
                  </div>
                  <p className="mt-2 break-all font-mono text-xs text-slate-600">{asset.payload}</p>
                  <button
                    className="mt-3 max-w-full self-start rounded border border-emerald-700 px-3 py-2 text-sm text-emerald-800"
                    onClick={() => saveDataUrl(asset.dataUrl, asset.filename)}
                  >
                    {asset.title}をダウンロード（PNG）
                  </button>
                </article>
              ))}
            </div>
            <div className="mt-5 flex justify-end">
              <button
                className="rounded bg-emerald-700 px-4 py-2 text-white disabled:opacity-60"
                disabled={zipPending}
                onClick={() => void downloadZip()}
              >
                {zipPending ? '圧縮中…' : '画像4枚をまとめてダウンロード（ZIP）'}
              </button>
            </div>
          </>
        ) : null}
        </div>
      </section>
    </div>
  );
}
