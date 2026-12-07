import { expect, test, type Page } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 } });

test('shows the mode on schedule, calibrated, and manual history rows', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('onboarding-demo').tap();
  await page.getByTestId('calibration-save').tap();

  await page.getByTestId('recalibrate').tap();
  await page.getByTestId('recalibrate-mode-heat').tap();
  await page.getByTestId('recalibrate-save').tap();
  await expect(page.getByTestId('setpoint-value')).toHaveText('70');

  await page.getByTestId('press-up').tap();
  await expect(page.getByTestId('setpoint-value')).toHaveText('71', { timeout: 15_000 });

  await page.evaluate(() => {
    const key = 'setpoint.state.v1';
    const state = JSON.parse(localStorage.getItem(key) ?? '{}') as {
      changes?: { at: string; label?: string; mode?: string }[];
    };
    const wake = [...(state.changes ?? [])].reverse().find((change) => change.label === 'Wake');
    if (!wake?.at) {
      throw new Error('missing Wake');
    }
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(wake.at));
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    const noon = new Date(`${year}-${month}-${day}T17:00:00.000Z`);
    const easternHour = Number(
      new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(noon),
    );
    wake.at = new Date(noon.getTime() + (3 - easternHour) * 60 * 60 * 1000).toISOString();
    localStorage.setItem(key, JSON.stringify(state));
  });

  await page.reload();
  await page.getByTestId('tab-history').tap();
  await expect(page.getByText('Wake · Heat').first()).toBeVisible();
  await expect(page.getByText('Sleep · Heat').first()).toBeVisible();
  await expect(page.getByText('Calibrated · 70° · Heat').first()).toBeVisible();
  await expect(page.getByText('Manual · 71° · Heat').first()).toBeVisible();
  await expect(page.getByText('Unknown to Heat').first()).toBeVisible();

  const chart = page.getByTestId('history-chart');
  await chart.scrollIntoViewIfNeeded();
  await tapFraction(page, 3 / 24);
  const detail = page.getByTestId('history-chart-detail');
  await expect(detail).toContainText('Wake · Heat');
  await expect(detail).toContainText(/AM ET|PM ET/);
  await page.screenshot({ path: '/opt/cursor/artifacts/history-entry-detail.png' });

  const calibratedFraction = await page.evaluate(() => {
    const state = JSON.parse(localStorage.getItem('setpoint.state.v1') ?? '{}') as {
      changes?: { at: string; label?: string }[];
    };
    const row = [...(state.changes ?? [])].reverse().find((change) => change.label === 'Calibrated · 70°');
    if (!row) {
      throw new Error('missing calibrated row');
    }
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: 'numeric',
      minute: 'numeric',
      hourCycle: 'h23',
    }).formatToParts(new Date(row.at));
    const hour = Number(parts.find((part) => part.type === 'hour')?.value);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value);
    return (hour + minute / 60) / 24;
  });
  await chart.scrollIntoViewIfNeeded();
  await tapFraction(page, calibratedFraction);
  await expect(detail).toContainText('Calibrated · 70° · Heat');
  await page.screenshot({ path: '/opt/cursor/artifacts/history-entry-calibrated.png' });

  const sleep = page.getByTestId('history-marker').filter({ hasText: 'Sleep · Heat' }).first();
  await sleep.scrollIntoViewIfNeeded();
  await expect(page.getByTestId('history-marker').filter({ hasText: 'Wake · Heat' }).first()).toBeVisible();
  await expect(page.getByTestId('history-marker').filter({ hasText: 'Calibrated · 70° · Heat' }).first()).toBeVisible();
  await expect(sleep).toBeVisible();
  await page.screenshot({ path: '/opt/cursor/artifacts/history-entry-list.png' });
});

async function tapFraction(page: Page, fraction: number) {
  const chart = page.getByTestId('history-chart');
  const box = await chart.boundingBox();
  if (!box) {
    throw new Error('chart has no box');
  }
  const plotLeft = 4;
  const plotRight = box.width - 48;
  await page.touchscreen.tap(box.x + plotLeft + fraction * (plotRight - plotLeft), box.y + box.height / 2);
}
