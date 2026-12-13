interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  class?: string;
}

export function Switch(props: SwitchProps) {
  return (
    <label class={`ui-switch ${props.class ?? ''}`.trim()}>
      <input
        type="checkbox"
        class="ui-switch-input"
        checked={props.checked}
        onChange={(e) => {
          props.onChange(e.currentTarget.checked);
          e.currentTarget.blur();
        }}
      />
      <span class="ui-switch-track" aria-hidden="true" />
      <span>{props.label}</span>
    </label>
  );
}
