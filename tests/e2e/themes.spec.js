import { test, expect } from '@playwright/test';

// Pigeon colour themes: the picker in Settings, persistence, light/dark, and a
// WCAG 2.2 AA contrast check of every theme in both schemes, measured on the
// colours the browser actually computes.

const THEMES = ['brown', 'blue-bar', 'blue-checker', 'ash-red', 'recessive-red', 'spread-black', 'white-dove'];
const THEME_NAMES = ['Brown', 'Blue bar', 'Blue checker', 'Ash red', 'Recessive red', 'Spread black', 'White dove'];

async function openSettings(page) {
  await page.locator('#settings-btn').click();
  await expect(page.locator('#settings-dialog')).toBeVisible();
}

test('the theme picker lists every colourway as labelled radio buttons', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);

  const group = page.getByRole('group', { name: 'Pigeon colour' });
  await expect(group.getByRole('radio')).toHaveCount(THEMES.length);
  for (const name of THEME_NAMES) {
    await expect(group.getByRole('radio', { name, exact: true })).toBeVisible();
  }
  // Brown is the default, so nothing changes for people who never open it.
  await expect(group.getByRole('radio', { name: 'Brown', exact: true })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'brown');

  // Each choice carries its description for screen readers.
  await expect(group.getByRole('radio', { name: 'White dove', exact: true }))
    .toHaveAttribute('aria-describedby', 'theme-desc-white-dove');

  const appearance = page.getByRole('group', { name: 'Appearance' });
  await expect(appearance.getByRole('radio')).toHaveCount(3);
  await expect(appearance.getByRole('radio', { name: 'Match system' })).toBeChecked();
});

test('choosing a theme applies it at once and keeps it after a reload', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);

  await page.getByRole('radio', { name: 'Blue bar', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'blue-bar');
  await expect(page.locator('.theme-option.is-selected')).toHaveCount(1);
  await expect(page.locator('.theme-option.is-selected .theme-option-name')).toHaveText('Blue bar');
  await expect(page.locator('#live-region')).toContainText('Theme set to Blue bar.');

  // The browser bar colour follows the theme's page background.
  const bg = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-bg').trim());
  await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', bg);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'blue-bar');
  await openSettings(page);
  await expect(page.getByRole('radio', { name: 'Blue bar', exact: true })).toBeChecked();
});

test('the picker works from the keyboard alone', async ({ page }) => {
  await page.goto('/');
  await openSettings(page);

  const brown = page.getByRole('radio', { name: 'Brown', exact: true });
  await brown.focus();
  await expect(brown).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio', { name: 'Blue bar', exact: true })).toBeChecked();
  await expect(page.getByRole('radio', { name: 'Blue bar', exact: true })).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'blue-bar');

  // The focused radio shows a visible focus outline.
  const outline = await page.getByRole('radio', { name: 'Blue bar', exact: true })
    .evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline).not.toBe('none');
});

test('appearance follows the system by default and can be forced', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');

  await openSettings(page);
  await page.getByRole('radio', { name: 'Light', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'light');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'light');

  await openSettings(page);
  await page.getByRole('radio', { name: 'Match system' }).check();
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).toHaveAttribute('data-scheme', 'light');
  await context.close();
});

test('the logo and each swatch take their theme’s bird colours', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('header .logo use')).toHaveAttribute('href', '#pigeon-mark');
  const body = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pigeon-body').trim());
  const brownBody = await body();
  await page.evaluate(() => window.PigeonTheme.setTheme('white-dove'));
  expect(await body()).not.toBe(brownBody);

  await openSettings(page);
  const swatchBodies = await page.locator('.theme-swatch').evaluateAll((els) =>
    els.map((el) => getComputedStyle(el).getPropertyValue('--pigeon-body').trim()));
  expect(new Set(swatchBodies).size).toBe(THEMES.length);
});

// --- Contrast ---------------------------------------------------------------

function parseRgb(value) {
  const m = value.match(/rgba?\(([^)]+)\)/);
  if (!m) throw new Error(`Unexpected colour ${value}`);
  const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
  return { r, g, b, a };
}

function luminance({ r, g, b }) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// color-mix(in srgb, A p%, B)
function mix(a, p, b) {
  return { r: a.r * p + b.r * (1 - p), g: a.g * p + b.g * (1 - p), b: a.b * p + b.b * (1 - p) };
}

const TOKENS = [
  'bg', 'surface', 'tab-bg', 'text', 'text-secondary', 'text-muted', 'primary', 'primary-dark',
  'control-border', 'border', 'error', 'accent-green', 'accent-green-dark', 'accent-green-text',
  'on-accent-green-dark', 'priority-1', 'priority-2', 'priority-3', 'priority-4', 'priority-5',
  'priority-3-text', 'priority-4-text', 'priority-5-text', 'surface-inverse', 'on-surface-inverse',
  'on-surface-inverse-secondary', 'code-bg', 'code-text',
];

for (const scheme of ['light', 'dark']) {
  test(`every theme meets WCAG AA contrast in ${scheme} mode`, async ({ page }) => {
    await page.goto('/');
    const failures = [];
    for (const theme of THEMES) {
      const raw = await page.evaluate(({ theme, scheme, tokens }) => {
        window.PigeonTheme.setTheme(theme);
        window.PigeonTheme.setAppearance(scheme);
        const probe = document.createElement('div');
        document.body.appendChild(probe);
        const out = {};
        for (const t of tokens) {
          probe.style.color = `var(--color-${t})`;
          out[t] = getComputedStyle(probe).color;
        }
        probe.remove();
        return out;
      }, { theme, scheme, tokens: TOKENS });
      const c = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, parseRgb(v)]));

      const pairs = [
        // Text (4.5:1)
        ['text on page', c.text, c.bg, 4.5],
        ['text on card', c.text, c.surface, 4.5],
        ['text on tab', c.text, c['tab-bg'], 4.5],
        ['secondary text on page', c['text-secondary'], c.bg, 4.5],
        ['secondary text on card', c['text-secondary'], c.surface, 4.5],
        ['secondary text on tab', c['text-secondary'], c['tab-bg'], 4.5],
        ['muted text on card', c['text-muted'], c.surface, 4.5],
        ['links and outline buttons on page', c.primary, c.bg, 4.5],
        ['links and outline buttons on card', c.primary, c.surface, 4.5],
        ['active tab text', c.primary, c['tab-bg'], 4.5],
        ['hovered tab text', c.primary, mix(c.primary, 0.12, c['tab-bg']), 4.5],
        ['hovered outline button', c.primary, mix(c.primary, 0.10, c.surface), 4.5],
        ['open add-topic button', c.primary, mix(c.primary, 0.15, c.bg), 4.5],
        ['primary button label', c.bg, c.primary, 4.5],
        ['primary button label (hover)', c.bg, c['primary-dark'], 4.5],
        ['P3 badge', c['priority-3-text'], mix(c['priority-3'], 0.14, c.surface), 4.5],
        ['P4 badge', c['priority-4-text'], mix(c['priority-4'], 0.14, c.surface), 4.5],
        ['P5 badge', c['priority-5-text'], mix(c['priority-5'], 0.14, c.surface), 4.5],
        ['error text on card', c.error, c.surface, 4.5],
        ['error text on page', c.error, c.bg, 4.5],
        ['error toast', c.bg, c.error, 4.5],
        ['push-on button text', c['accent-green-text'], mix(c['accent-green'], 0.15, c.surface), 4.5],
        ['success toast', c['on-accent-green-dark'], c['accent-green-dark'], 4.5],
        ['toast text', c['on-surface-inverse'], c['surface-inverse'], 4.5],
        ['toast secondary text', c['on-surface-inverse-secondary'], c['surface-inverse'], 4.5],
        ['code', c['code-text'], c['code-bg'], 4.5],
        // Controls and graphics (3:1)
        ['text field edge on card', c['control-border'], c.surface, 3],
        ['text field edge on page', c['control-border'], c.bg, 3],
        ['focus ring', c.primary, c.bg, 3],
        ['checkbox edge', c['accent-green'], c.surface, 3],
        ['P1 bar', c['priority-1'], c.surface, 3],
        ['P2 bar', c['priority-2'], c.surface, 3],
        ['P3 bar', c['priority-3'], c.surface, 3],
        ['P4 bar', c['priority-4'], c.surface, 3],
        ['P5 bar', c['priority-5'], c.surface, 3],
      ];
      for (const [what, fg, bg, min] of pairs) {
        const ratio = contrast(fg, bg);
        if (ratio < min) failures.push(`${theme} (${scheme}): ${what} is ${ratio.toFixed(2)}:1, needs ${min}:1`);
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
}
