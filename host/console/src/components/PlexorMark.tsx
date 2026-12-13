interface PlexorMarkProps {
  size?: number;
  class?: string;
}

export function PlexorMark(props: PlexorMarkProps) {
  const size = () => props.size ?? 22;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size()}
      height={size()}
      fill="none"
      class={props.class}
      aria-hidden="true"
    >
      <rect x="7" y="7" width="19" height="19" rx="2.5" fill="#E6EAED" />
      <path
        d="M29.5 16.5H43.5Q47.5 16.5 47.5 20.5V28"
        stroke="#E6EAED"
        stroke-width="5.2"
        stroke-linecap="butt"
      />
      <polygon points="47.5,35 40.9,26.2 54.1,26.2" fill="#E6EAED" />
      <rect x="38" y="38" width="19" height="19" rx="2.5" fill="#38BDF8" />
      <path
        d="M34.5 47.5H20.5Q16.5 47.5 16.5 43.5V36"
        stroke="#38BDF8"
        stroke-width="5.2"
        stroke-linecap="butt"
      />
      <polygon points="16.5,29 23.1,37.8 9.9,37.8" fill="#38BDF8" />
    </svg>
  );
}
