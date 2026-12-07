import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 } });

test('shows the thermostat mode on a temperature change and its chart card', async ({ page }) => {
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
      changes?: { at: string; label?: string }[];
    };
    const changes = state.changes ?? [];
    const manual = [...changes].reverse().find((change) => change.label?.startsWith('Manual'));
    if (!manual) {
      throw new Error('missing manual change');
    }
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(manual.at));
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    const day = parts.find((part) => part.type === 'day')?.value;
    const today = `${year}-${month}-${day}`;
    const hourInNewYork = (instant: Date) =>
      Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(instant));
    const atHour = (hour: number) => {
      const guess = new Date(`${today}T${String(hour).padStart(2, '0')}:00:00.000Z`);
      return new Date(guess.getTime() + (hour - hourInNewYork(guess)) * 60 * 60 * 1000);
    };
    const afternoon = atHour(15).toISOString();
    const morning = atHour(8).toISOString();
    for (const change of changes) {
      const changeDay = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/New_York',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date(change.at));
      change.at = change === manual ? afternoon : changeDay === today ? morning : change.at;
    }
    localStorage.setItem(key, JSON.stringify(state));
  });

  await page.reload();
  await page.getByTestId('tab-history').tap();
  const chart = page.getByTestId('history-chart');
  await chart.scrollIntoViewIfNeeded();
  await expect(chart).toBeVisible();
  const box = await chart.boundingBox();
  if (!box) {
    throw new Error('chart has no box');
  }
  const plotLeft = 4;
  const plotRight = box.width - 48;
  await page.touchscreen.tap(box.x + plotLeft + (15 / 24) * (plotRight - plotLeft), box.y + box.height / 2);
  const detail = page.getByTestId('history-chart-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('Manual · 71° · Heat');
  await expect(detail).toContainText(/PM ET/);
  await page.screenshot({ path: '/opt/cursor/artifacts/history-entry-detail.png' });

  const row = page.getByText('Manual · 71° · Heat').last();
  await row.scrollIntoViewIfNeeded();
  await expect(row).toBeVisible();
  await expect(page.getByText('Calibrated · 70°', { exact: true })).toBeVisible();
  await expect(page.getByText('Unknown to Heat')).toBeVisible();
  await page.screenshot({ path: '/opt/cursor/artifacts/history-entry-list.png' });
});
