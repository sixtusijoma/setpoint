import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 } });

test('shows a Heat to Off change on the history chart and list', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('onboarding-demo').tap();
  await page.getByTestId('calibration-save').tap();

  await page.getByTestId('recalibrate').tap();
  await page.getByTestId('recalibrate-mode-heat').tap();
  await page.getByTestId('recalibrate-save').tap();
  await expect(page.getByTestId('setpoint-value')).toHaveText('70');

  await page.getByTestId('tab-settings').tap();
  await page.getByTestId('mode-step-1').scrollIntoViewIfNeeded();
  await page.getByTestId('mode-step-1').tap();

  await page.getByTestId('tab-home').tap();
  await page.getByTestId('system-off').tap();
  await expect(page.getByTestId('setpoint-value')).toHaveText('Off', { timeout: 15_000 });

  await page.getByTestId('tab-history').tap();
  const chart = page.getByTestId('history-chart');
  await chart.scrollIntoViewIfNeeded();
  await expect(chart).toBeVisible();
  await page.screenshot({ path: '/opt/cursor/artifacts/history-mode-chart.png' });

  const off = page.getByText('Heat to Off').first();
  await off.scrollIntoViewIfNeeded();
  await expect(off).toBeVisible();
  await expect(page.getByText(/AM ET|PM ET/).first()).toBeVisible();
  await page.screenshot({ path: '/opt/cursor/artifacts/history-mode-list.png' });
});
