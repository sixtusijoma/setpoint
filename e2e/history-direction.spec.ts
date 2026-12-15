import { expect, test } from '@playwright/test';

test.use({ viewport: { width: 390, height: 844 } });

test('shows up and down on the setpoint changes list', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('onboarding-demo').tap();
  await page.getByTestId('calibration-save').tap();

  await page.evaluate(() => {
    const key = 'setpoint.state.v1';
    const state = JSON.parse(localStorage.getItem(key) ?? '{}') as { changes?: unknown[] };
    const start = Date.parse('2026-12-14T23:00:00.000Z');
    const heat = [63, 64, 65, 66, 67, 66, 65];
    const changes: Record<string, unknown>[] = heat.map((setpoint, index) => ({
      at: new Date(start + index * 10 * 60 * 1000).toISOString(),
      setpoint,
      source: 'manual',
      label: `Manual · ${setpoint}°`,
      mode: 'heat',
    }));
    changes.splice(3, 0, {
      at: new Date(start + 25 * 60 * 1000).toISOString(),
      setpoint: null,
      source: 'set-mode',
      label: 'Heat to Cool',
      fromMode: 'heat',
      toMode: 'cool',
    });
    changes.push(
      {
        at: new Date(start + 70 * 60 * 1000).toISOString(),
        setpoint: 70,
        source: 'manual',
        label: 'Manual · 70°',
        mode: 'cool',
      },
      {
        at: new Date(start + 80 * 60 * 1000).toISOString(),
        setpoint: 72,
        source: 'manual',
        label: 'Manual · 72°',
        mode: 'cool',
      },
    );
    state.changes = changes;
    localStorage.setItem(key, JSON.stringify(state));
  });

  await page.reload();
  await page.getByTestId('tab-history').tap();
  const markers = page.getByTestId('history-marker');
  await expect(markers.filter({ hasText: '↑ Up 1°' })).toHaveCount(4);
  await expect(markers.filter({ hasText: '↓ Down 1°' })).toHaveCount(2);
  await expect(markers.filter({ hasText: '↑ Up 2°' })).toHaveCount(1);
  const first = markers.filter({ hasText: 'Manual · 63°' });
  await expect(first).not.toContainText('Up');
  await expect(first).not.toContainText('Down');
  const cool = markers.filter({ hasText: 'Manual · 70° · Cool' });
  await expect(cool).not.toContainText('Up');
  await expect(cool).not.toContainText('Down');
  const mode = markers.filter({ hasText: 'Heat to Cool' });
  await expect(mode).not.toContainText('Up');
  await expect(mode).not.toContainText('Down');

  await mode.scrollIntoViewIfNeeded();
  await expect(markers.filter({ hasText: '↓ Down 1°' }).first()).toBeVisible();
  await expect(markers.filter({ hasText: '↑ Up 1°' }).first()).toBeVisible();
  await page.screenshot({ path: '/opt/cursor/artifacts/history-direction-list.png' });
});
