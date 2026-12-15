import { execFileSync } from 'node:child_process';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import HelpPage, { metadata } from '../app/help/page';
import HomePage from '../app/page';
import manual from '../src/help/content.json';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('HTML user guide', () => {
  it('renders the key sections, role boundaries and accurate mail states without a business request', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<HelpPage />);

    expect(screen.getByRole('heading', { level: 1, name: '利用ガイド' })).not.toBeNull();
    for (const section of manual.sections) {
      expect(screen.getByRole('heading', { level: 2, name: section.title })).not.toBeNull();
    }
    expect(screen.getByText(/オペレーターは管理者が割り当てた拠点/)).not.toBeNull();
    expect(screen.getByText(/管理者だけが.*アカウント管理.*拠点管理.*操作履歴/)).not.toBeNull();
    expect(screen.getByText(/10秒以内.*スキャンと送信を取り消す/)).not.toBeNull();
    expect(screen.getByText(/訂正と手動登録.*新たにメールは送信しません.*送信予定は変わりません/)).not.toBeNull();
    expect(screen.getByText(/送信待ち（取消期間中）.*残り秒数/)).toBeTruthy();
    expect(screen.getByText(/元の記録は履歴に残ります/)).toBeTruthy();
    expect(screen.getByText(/入退室の手動登録.*記録を追加.*記録を保存/)).toBeTruthy();
    expect(screen.getByText(/スキャン履歴をCSV出力.*手動登録は含まれません/)).not.toBeNull();
    expect(screen.getByText(/メール履歴をCSV出力.*作成時点の入退室区分/)).not.toBeNull();
    expect(screen.getByText(/送信内容を確認.*この時点では送信されません/)).not.toBeNull();
    expect(screen.getByText(/受信箱への到着を保証するものではありません/)).not.toBeNull();
    expect(screen.getByText(/成功とも失敗とも判断できません/)).not.toBeNull();
    expect(screen.getByText(/すべての拠点.*権限.*自分が送信/)).not.toBeNull();
    expect(screen.getByText(/期限切れ.*停止中.*履歴/)).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    const main = container.querySelector('main');
    expect(main?.className).toContain('px-4');
    expect(main?.className).toContain('sm:px-6');
    expect(container.querySelector('nav details[open] > summary')?.textContent).toBe('目次');
    expect(container.querySelector('nav ol')?.id).toBe('help-toc');
    expect(container.querySelector('[href*="/platform"]')).toBeNull();
  });

  it('guides administrators through setup before daily work and keeps existing chapter links', () => {
    render(<HelpPage />);
    const contents = screen.getByRole('navigation', { name: '利用ガイドの目次' });
    const chapters = screen.getAllByRole('region');
    const ids = [
      'login', 'roles', 'people', 'scan', 'history', 'adjustments', 'history-export',
      'mail-status', 'bulk-mail', 'audit', 'subscription', 'faq',
    ];
    expect(Array.from(contents.querySelectorAll('a'), link => link.hash)).toEqual(ids.map(id => `#${id}`));
    expect(chapters.map(chapter => chapter.id)).toEqual(ids);

    const [locations, accounts, people, scan] = chapters;
    expect(locations.textContent).toMatch(/管理者はメールアドレス.*オペレーターはユーザー名または登録済みのメールアドレス/);
    expect(locations.textContent).toMatch(/初回ログインと最初の拠点の登録.*「変更して再ログイン」.*「拠点管理」.*「拠点名」.*「拠点を追加」.*「有効」.*「ホームに戻る」/);
    expect(accounts.textContent).toMatch(/オペレーターの追加と担当拠点の設定.*「アカウント管理」.*「ユーザー名」.*「メールアドレス（任意）」.*「初期パスワード」.*「アカウントを追加」/);
    expect(accounts.textContent).toMatch(/「アカウントを追加」.*「拠点を設定」.*チェック.*「アクセス権を保存」.*「拠点のアクセス権」/);
    expect(people.textContent).toMatch(/「利用者管理」.*「追加」.*「入退室コードを表示」.*「閉じる」.*「ホームに戻る」/);
    expect(scan.textContent).toContain('「スキャンを登録」');
    expect(screen.getByText(/担当拠点.*オペレーター.*初期設定を省略/)).toBeTruthy();
    expect(screen.getByText(/作業を終えるとき.*「ログアウト」/)).toBeTruthy();
  });

  it('uses Japanese for the guide, accessible labels and metadata without exposing implementation terms', () => {
    const { container } = render(<HelpPage />);
    expect(metadata.title).toBe('利用ガイド | Poolduck Mail');
    const labels = Array.from(container.querySelectorAll('[aria-label], [title]'), element =>
      [element.getAttribute('aria-label'), element.getAttribute('title')].join(' '));
    const copy = [metadata.title, metadata.description, container.textContent, ...labels].join(' ');
    expect(copy).not.toMatch(/使用手册|扫码|租户|地点权限|群发|邮件|操作记录|订阅|登录|返回|导出|补录/);
    expect(copy).not.toMatch(/\b(?:tenant\w*|person_code|location\w*|operator|platform_admin|manual|mock|OCI|UUID|API|MVP|waiting|queued|processing|sent|failed|canceled|delivery_unknown|entry|exit|unknown|trial|active|expired|suspended)\b/i);
  });

  it('offers keyboard reachable skip, section and return links', () => {
    render(<HelpPage />);
    const skip = screen.getByRole('link', { name: '本文へ移動' });
    const back = screen.getByRole('link', { name: 'ログイン画面またはスキャン画面に戻る' });
    const index = screen.getByRole('navigation', { name: '利用ガイドの目次' });
    const start = document.getElementById('help-top');
    expect(start?.contains(screen.getByRole('heading', { level: 1 }))).toBe(true);
    expect(index.contains(start)).toBe(false);
    expect(skip.getAttribute('href')).toBe('#help-content');
    expect(back.getAttribute('href')).toBe('/');
    expect(index.querySelectorAll('a')).toHaveLength(manual.sections.length);
    for (const [position, { id, title }] of manual.sections.entries()) {
      const link = screen.getByRole('link', { name: title });
      expect(index.contains(link)).toBe(true);
      expect(link.getAttribute('href')).toBe(`#${id}`);
      const section = screen.getByRole('region', { name: title });
      expect(section.id).toBe(id);
      const number = String(position + 1).padStart(2, '0');
      expect(link.querySelector('[aria-hidden]')?.textContent).toBe(number);
      expect(section.querySelector('h2 [aria-hidden]')?.textContent).toBe(number);
      expect(section.querySelector('a')?.getAttribute('href')).toBe('#help-top');
    }
    const returns = screen.getAllByRole('link', { name: 'ページの先頭に戻る' });
    expect(returns).toHaveLength(manual.sections.length);
    for (const link of [skip, back, ...index.querySelectorAll('a'), ...returns]) {
      link.focus();
      expect(document.activeElement).toBe(link);
      const href = link.getAttribute('href');
      if (href?.startsWith('#')) {
        const target = document.getElementById(href.slice(1));
        target?.focus();
        expect(document.activeElement).toBe(target);
      }
    }
  });

  it('keeps the Markdown summary generated from the same content file', () => {
    expect(() => execFileSync(process.execPath, ['scripts/sync-help-guide.mjs', '--check'], {
      cwd: process.cwd(), stdio: 'pipe',
    })).not.toThrow();
  });

  it('shows a new-tab help entry on the login page', () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ code: 'UNAUTHORIZED' }, 401)));
    render(<HomePage />);
    const link = screen.getByRole('link', { name: '利用ガイド（新しいタブで開きます）' });
    expect(link.getAttribute('href')).toBe('/help');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('shows a new-tab help entry after tenant login', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/auth/me')) return json({ user: { role: 'operator', username: 'synthetic-operator', email: null } });
      if (url.endsWith('/api/license/check')) return json({ status: 'active', can_send: true });
      if (url.endsWith('/api/locations')) return json([]);
      throw new Error(`Unexpected URL: ${url}`);
    }));
    render(<HomePage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'ログアウト' })).not.toBeNull());
    const link = screen.getByRole('link', { name: '利用ガイド' });
    expect(link.getAttribute('href')).toBe('/help');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.parentElement?.querySelector('h1')?.textContent).toBe('スキャン');
  });
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
