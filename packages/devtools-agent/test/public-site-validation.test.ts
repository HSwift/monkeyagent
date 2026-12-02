import { expect, it } from 'vitest';
import { auditControlTask, type ControlInteraction } from './public-site-validation';

const final = { checked: true, disabled: true, value: 'monkeyagent-test' };
const clicks: ControlInteraction[] = [
  { kind: 'click', text: 'Remove', checkboxChecked: true },
  { kind: 'click', text: 'Add', checkboxPresent: false },
  { kind: 'click', text: 'Enable', inputDisabled: true },
  { kind: 'click', text: 'Disable', inputDisabled: false, inputValue: 'monkeyagent-test' },
];

it('checks the required intermediate states rather than accepting the final state alone', () => {
  expect(auditControlTask(final, clicks).passed).toBe(true);
  const missingInitialCheck = [{ ...clicks[0], checkboxChecked: false }, ...clicks.slice(1)];
  expect(auditControlTask(final, missingInitialCheck)).toMatchObject({
    passed: false,
    checks: { checkboxCheckedBeforeRemove: false, finalCheckboxChecked: true },
  });
  expect(
    auditControlTask(
      final,
      clicks.map(({ kind, text }) => ({ kind, text })),
    ).passed,
  ).toBe(false);
});
