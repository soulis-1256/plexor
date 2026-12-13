import type { JSX } from 'solid-js';

export type TooltipPlacement = 'top' | 'bottom';
export type TooltipAlign = 'start' | 'center' | 'end';

interface TooltipProps {
  text?: string;
  placement?: TooltipPlacement;
  align?: TooltipAlign;
  class?: string;
  children: JSX.Element;
}

export function Tooltip(props: TooltipProps) {
  const placement = () => props.placement ?? 'top';
  const align = () => props.align ?? 'center';
  const tipText = () => (props.text && props.text.length > 0 ? props.text : undefined);

  return (
    <span
      class={`ui-tip ui-tip-${placement()} ui-tip-${align()} ${props.class ?? ''}`.trim()}
      data-tooltip={tipText()}
    >
      {props.children}
    </span>
  );
}
