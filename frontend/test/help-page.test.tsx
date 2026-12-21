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
    expect(screen.getByText(/オペレーターは管理者が割り当てた教室/)).not.toBeNull();
    expect(screen.getByText(/管理者だけが.*アカウント管理.*教室管理.*操作履歴/)).not.toBeNull();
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
    expect(screen.getByText(/すべての教室.*権限.*自分が送信/)).not.toBeNull();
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
      'login', 'roles', 'people', 'scan', 'history', 'mail-status', 'bulk-mail',
      'adjustments', 'history-export', 'audit', 'subscription', 'faq',
    ];
    expect(Array.from(contents.querySelectorAll('a'), link => link.hash)).toEqual(ids.map(id => `#${id}`));
    expect(chapters.map(chapter => chapter.id)).toEqual(ids);

    const [locations, accounts, people, scan] = chapters;
    expect(locations.textContent).toMatch(/10文字のテナントコード.*メールアドレス.*パスワード/);
    expect(locations.textContent).toContain('塾名');
    expect(scan.textContent).toMatch(/オペレーターはテナントコード、ユーザー名または登録済みのメールアドレス/);
    expect(locations.textContent).toMatch(/初回ログインと最初の教室の登録.*「変更して再ログイン」.*「教室管理」.*「教室名」.*「教室を追加」.*「有効」.*「ホームに戻る」/);
    expect(accounts.textContent).toMatch(/オペレーターの追加と担当教室の設定.*「アカウント管理」.*「ユーザー名」.*「メールアドレス（任意）」.*「初期パスワード」.*「アカウントを追加」/);
    expect(accounts.textContent).toMatch(/「アカウントを追加」.*「教室を設定」.*チェック.*「アクセス権を保存」.*「教室のアクセス権」/);
    expect(people.textContent).toMatch(/「生徒名簿」.*通知先メールアドレス.*「生徒を追加」.*「入退室コードを表示」.*「閉じる」.*「ホームに戻る」/);
    expect(scan.textContent).toContain('「スキャンを登録」');
    expect(scan.textContent).toMatch(/担当教室.*オペレーター.*受付/);
    expect(screen.getByText(/作業を終えるとき.*「ログアウト」/)).toBeTruthy();
  });

  it('explains the school workflow and separates staff tasks from administrator-only actions', () => {
    render(<HelpPage />);
    const header = document.getElementById('help-top');
    expect(header?.textContent).toMatch(/塾.*生徒.*入室.*退室.*保護者.*登録.*メール.*履歴.*一斉メール/);
    expect(header?.textContent).toMatch(/ログイン前.*生徒の情報.*表示されません/);
    const roles = header?.querySelector('dl');
    expect(header?.textContent).toMatch(/入室・退室.*管理者.*オペレーターの受付手順へ/);
    expect(roles?.querySelectorAll('dt').length).toBe(2);
    expect(roles?.textContent).toMatch(/管理者.*塾全体.*担当教室.*訂正・手動登録.*CSV出力.*管理者の初期設定へ/);
    expect(roles?.textContent).toMatch(/オペレーター.*受付.*割り当てられた教室.*生徒名簿.*スキャン.*履歴.*オペレーターの受付手順へ/);
    expect(screen.getByRole('link', { name: '管理者の初期設定へ' }).getAttribute('href')).toBe('#login');
    expect(screen.getByRole('link', { name: 'オペレーターの受付手順へ' }).getAttribute('href')).toBe('#scan');

    const contents = screen.getByRole('navigation', { name: '利用ガイドの目次' });
    const groups = [
      ['管理者の初期設定', ['login', 'roles']],
      ['オペレーター・管理者の日常業務', ['people', 'scan', 'history', 'mail-status', 'bulk-mail']],
      ['管理者専用の履歴管理', ['adjustments', 'history-export', 'audit']],
      ['共通のご案内', ['subscription', 'faq']],
    ] as const;
    for (const [group, ids] of groups) {
      expect(contents.querySelector(`a[href="#${ids[0]}"]`)?.closest('li')?.textContent).toContain(group);
      for (const id of ids) expect(document.getElementById(id)?.textContent).toContain(group);
    }
    expect(document.getElementById('history')?.textContent).toMatch(/訂正や追加.*管理者に依頼/);
    expect(document.getElementById('bulk-mail')?.textContent).toContain('一斉メールが利用できる場合は');
    expect(document.getElementById('adjustments')?.textContent).toMatch(/オペレーターも担当教室.*確認.*管理者だけ/);
  });

  it('uses Japanese for the guide, accessible labels and metadata without exposing implementation terms', () => {
    const { container } = render(<HelpPage />);
    expect(metadata.title).toBe('利用ガイド | Poolduck Mail');
    const labels = Array.from(container.querySelectorAll('[aria-label], [title]'), element =>
      [element.getAttribute('aria-label'), element.getAttribute('title')].join(' '));
    const copy = [metadata.title, metadata.description, container.textContent, ...labels].join(' ');
    expect(copy).not.toMatch(/利用者|拠点|組織/);
    expect(copy).not.toContain('塾コード');
    expect(copy.replaceAll('テナントコード', '')).not.toContain('テナント');
    expect(document.getElementById('faq')?.textContent).toContain('テナントコード');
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
