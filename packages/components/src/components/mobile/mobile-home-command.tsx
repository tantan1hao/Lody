export function MobileHomeCommandBar({
  value,
  disabled = false,
  placeholder,
  onChange,
  onSubmit,
}: {
  value: string;
  disabled?: boolean;
  placeholder: string;
  onChange: (value: string) => void;
  onSubmit: (text: string) => void;
}) {
  return (
    <form
      className="mobile-home-command fixed inset-x-6 bottom-[calc(4.75rem+var(--k-safe-area-bottom,0px))] z-40 flex h-9 items-center rounded-full border border-black/10 bg-white/60 px-3.5 shadow-none"
      data-mobile-home-command=""
      onSubmit={(event) => {
        event.preventDefault();
        const text = value.trim();
        if (!text || disabled) return;
        onSubmit(text);
      }}
    >
      <input
        type="text"
        enterKeyHint="send"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-0 w-full bg-transparent text-left text-base text-foreground outline-none"
      />
    </form>
  );
}
