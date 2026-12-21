import manual from '../../src/help/content.json';

export const metadata = {
  title: `${manual.title} | Poolduck Mail`,
  description: manual.intro,
};

const focus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700';

export default function HelpPage() {
  return (
    <>
      <a href="#help-content" className={`sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-white focus:px-4 focus:py-2 focus:shadow-lg ${focus}`}>
        本文へ移動
      </a>
      <main className="min-h-screen bg-stone-100 px-4 py-6 text-slate-950 sm:px-6 sm:py-10">
        <div className="mx-auto max-w-6xl">
          <header id="help-top" tabIndex={-1} className={`grid scroll-mt-10 items-center gap-4 rounded-lg border border-slate-200 bg-white p-4 shadow-sm sm:p-7 lg:grid-cols-[1fr_21rem] lg:gap-x-8 lg:gap-y-5 ${focus}`}>
            <div>
              <p className="text-sm font-semibold uppercase tracking-wide text-emerald-700">Poolduck Mail</p>
              <h1 className="mt-2 text-3xl font-semibold sm:text-4xl">{manual.title}</h1>
              <p className="mt-3 text-sm leading-6 text-slate-600 sm:text-base sm:leading-7">{manual.intro}</p>
            </div>
            <div>
              <p className="mb-3 text-sm leading-6 text-slate-600">{manual.privacy}</p>
              <a href="/" className={`inline-block rounded-md border border-emerald-700 px-4 py-2 text-balance text-center text-sm font-medium text-emerald-800 hover:bg-emerald-50 ${focus}`}>
                ログイン画面またはスキャン画面に戻る
              </a>
              <p className="mt-2 text-sm leading-6 text-slate-600">入力途中の画面に戻るには、このタブを閉じて元のタブに切り替えてください。</p>
            </div>
            <dl className="grid gap-3 sm:grid-cols-2 lg:col-span-2">
              {manual.shortcuts.map(({ id, role, description, title }) => (
                <div key={id} className="flex flex-col rounded-lg bg-emerald-50/60 px-3 py-3 sm:px-5 sm:py-4">
                  <dt className="font-semibold text-emerald-900">{role}</dt>
                  <dd className="mt-1 grow text-sm leading-6 text-slate-700">{description}</dd>
                  <dd className="mt-1">
                    <a href={`#${id}`} className={`inline-flex items-center gap-2 rounded py-1 text-sm font-semibold text-emerald-800 underline-offset-4 hover:underline ${focus}`}>
                      {title}<span aria-hidden="true">↓</span>
                    </a>
                  </dd>
                </div>
              ))}
            </dl>
          </header>

          <div className="mt-5 grid items-start gap-5 lg:grid-cols-[21rem_minmax(0,1fr)]">
            <nav aria-label="利用ガイドの目次" className="min-w-0 rounded-lg border border-slate-200 bg-white shadow-sm lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)] lg:overflow-y-auto">
              <details open>
                <summary className={`cursor-pointer rounded-lg px-5 py-4 font-semibold marker:text-emerald-700 hover:bg-emerald-50 ${focus} focus-visible:-outline-offset-4`}>
                  目次
                </summary>
                {/* Keep existing #help-toc links inside details so the browser can reveal the list. */}
                <ol id="help-toc" tabIndex={-1} className="scroll-mt-16 px-2 pb-3 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-emerald-700">
                  {manual.sections.map(({ id, group, title }, index) => (
                    <li key={id}>
                      {group !== manual.sections[index - 1]?.group && (
                        <p className="mx-2 border-t border-slate-200 px-1 pb-1 pt-3 text-sm font-semibold text-emerald-800">{group}</p>
                      )}
                      <a href={`#${id}`} className={`flex gap-3 rounded-md px-3 py-2.5 text-balance text-sm leading-6 text-slate-800 hover:bg-emerald-50 hover:text-emerald-900 ${focus}`}>
                        <span aria-hidden="true" className="font-semibold tabular-nums text-emerald-700">{String(index + 1).padStart(2, '0')}</span>
                        {title}
                      </a>
                    </li>
                  ))}
                </ol>
              </details>
            </nav>

            <div id="help-content" tabIndex={-1} className={`min-w-0 scroll-mt-5 space-y-5 rounded-lg ${focus}`}>
              {manual.sections.map(({ id, group, title, summary, items }, index) => (
                <section key={id} id={id} tabIndex={-1} aria-labelledby={`${id}-title`} aria-describedby={`${id}-group`} className={`scroll-mt-5 rounded-lg border border-slate-200 bg-white p-5 shadow-sm sm:p-8 ${focus}`}>
                  <p id={`${id}-group`} className="mb-2 text-sm font-semibold text-emerald-800">{group}</p>
                  <h2 id={`${id}-title`} className="flex items-baseline gap-3 text-balance text-xl font-semibold sm:text-2xl">
                    <span aria-hidden="true" className="text-emerald-700">{String(index + 1).padStart(2, '0')}</span>
                    {title}
                  </h2>
                  <p className="mt-3 leading-7 text-slate-700">{summary}</p>
                  <ul className="mt-4 list-disc space-y-3 pl-5 leading-7 text-slate-700 marker:text-emerald-700">
                    {items.map((item) => <li key={item} className="break-words">{item}</li>)}
                  </ul>
                  <a href="#help-top" className={`mt-4 inline-flex items-center gap-2 rounded py-2 text-sm font-medium text-emerald-800 hover:underline ${focus}`}>
                    <span aria-hidden="true">↑</span>ページの先頭に戻る
                  </a>
                </section>
              ))}
            </div>
          </div>
        </div>
      </main>
    </>
  );
}
