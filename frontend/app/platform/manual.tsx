import { useEffect, useRef, useState } from 'react';
import { ApiError, type PlatformManual } from '../../src/api/client';

type Props = {
  getManual: () => Promise<PlatformManual>;
  onBack: () => void;
};

function jumpTo(id: string) {
  const target = document.getElementById(id);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'start' });
}

export default function PlatformManualView({ getManual, onBack }: Props) {
  const start = useRef<HTMLElement>(null);
  const contents = useRef<HTMLElement>(null);
  const [manual, setManual] = useState<PlatformManual | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  function returnToTop() {
    if (contents.current) contents.current.scrollTop = 0;
    start.current?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }

  useEffect(() => {
    let generation = 0;
    let timer: number | undefined;
    async function load() {
      // Discard late responses after hiding, leaving or reopening the manual.
      const current = ++generation;
      window.clearTimeout(timer);
      setFailed(false);
      if (document.hidden) {
        setManual(null);
        return;
      }
      try {
        const data = await getManual();
        if (generation !== current) return;
        setManual(data);
        timer = window.setTimeout(load, 60_000);
      } catch (error) {
        if (generation !== current) return;
        setManual(null);
        if (error instanceof ApiError && error.status === 401) {
          window.location.replace('/platform/login');
          return;
        }
        setFailed(true);
      }
    }
    void load();
    document.addEventListener('visibilitychange', load);
    return () => {
      generation++;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', load);
    };
  }, [getManual, attempt]);

  return (
    <main ref={start} tabIndex={-1} className="group mx-auto min-h-screen max-w-5xl px-4 pb-12 sm:px-6">
      <header className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-2 border-b border-slate-700 bg-slate-950 py-3">
        <h1 className="text-xl font-semibold group-focus-visible:outline group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-cyan-300">運用マニュアル</h1>
        <button type="button" autoFocus onClick={onBack}
          className="rounded-md border border-slate-600 px-3 py-2 text-sm hover:bg-slate-800">
          管理画面に戻る
        </button>
      </header>
      {failed ? (
        <div role="alert" className="mt-6">
          <p>運用マニュアルを読み込めませんでした。</p>
          <button type="button" className="mt-3 text-cyan-300 underline" onClick={() => setAttempt(attempt + 1)}>
            再読み込み
          </button>
        </div>
      ) : !manual ? (
        <p role="status" className="mt-6">読み込んでいます…</p>
      ) : (
        <div className="mt-6 grid items-start gap-6 lg:grid-cols-[17rem_1fr]">
          <nav ref={contents} aria-label="目次" className="rounded-lg border border-slate-700 bg-slate-900 p-4 lg:sticky lg:top-24 lg:max-h-[calc(100dvh-7rem)] lg:overflow-y-auto">
            <h2 id="contents" tabIndex={-1} className="mb-2 scroll-mt-32 font-semibold">目次</h2>
            {manual.sections.map(({ title }, index) => (
              <button type="button" key={title} onClick={() => jumpTo(`section-${index}`)}
                className="flex w-full gap-3 py-2.5 text-left text-sm leading-6 text-cyan-300 hover:underline">
                <span aria-hidden="true" className="text-slate-400">{index + 1}</span>{title}
              </button>
            ))}
          </nav>
          <div className="min-w-0 space-y-10">
            {manual.sections.map(({ title, items, caution }, index) => (
              <section key={title} aria-labelledby={`section-${index}`}>
                <h2 id={`section-${index}`} tabIndex={-1} className="scroll-mt-32 text-lg font-semibold">
                  <span aria-hidden="true" className="mr-3 text-cyan-300">{index + 1}</span>{title}
                </h2>
                {caution && (
                  <p className="mt-4 rounded-md border-l-4 border-amber-400 bg-amber-950/50 p-3 leading-7 text-amber-100">
                    <strong className="mr-2">注意</strong>{caution}
                  </p>
                )}
                <ol className="mt-4 list-decimal space-y-3 pl-6 leading-8 text-slate-200 marker:text-slate-400">
                  {items.map(item => <li key={item} className="pl-1">{item}</li>)}
                </ol>
                <button type="button" onClick={returnToTop}
                  className="mt-2 py-2 text-sm text-cyan-300 hover:underline">ページの先頭に戻る</button>
              </section>
            ))}
          </div>
        </div>
      )}
    </main>
  );
}
