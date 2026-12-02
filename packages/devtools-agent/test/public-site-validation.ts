export interface ControlState {
  checked?: boolean;
  disabled?: boolean;
  value?: string;
}
export interface ControlInteraction {
  kind: string;
  text?: string;
  checkboxChecked?: boolean | null;
  checkboxPresent?: boolean;
  inputDisabled?: boolean | null;
  inputValue?: string | null;
}

export function auditControlTask(final: ControlState, interactions: ControlInteraction[]) {
  const clicks = interactions.filter((event) => event.kind === 'click');
  const required = ['Remove', 'Add', 'Enable', 'Disable'];
  let cursor = 0;
  for (const event of clicks) if (event.text === required[cursor]) cursor++;
  const first = (text: string) => clicks.find((event) => event.text === text);
  const checks = {
    requiredClicksInOrder: cursor === 4,
    checkboxCheckedBeforeRemove: first('Remove')?.checkboxChecked === true,
    checkboxAbsentBeforeAdd: first('Add')?.checkboxPresent === false,
    inputDisabledBeforeEnable: first('Enable')?.inputDisabled === true,
    inputFilledBeforeDisable:
      first('Disable')?.inputDisabled === false &&
      first('Disable')?.inputValue === 'monkeyagent-test',
    finalCheckboxChecked: final.checked === true,
    finalInputDisabled: final.disabled === true,
    finalTextPreserved: final.value === 'monkeyagent-test',
  };
  return { passed: Object.values(checks).every(Boolean), checks, final };
}
