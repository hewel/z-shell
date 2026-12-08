import { M3IconButton } from "@z-shell/sdk/primitives";
import { ShellIcon } from "../../icons.tsx";

export interface SettingsCloseButtonProps {
  readonly onClose: () => void;
  readonly testId?: string | undefined;
}

export function SettingsCloseButton(props: SettingsCloseButtonProps) {
  return (
    <M3IconButton
      ariaLabel="Close settings"
      variant="standard"
      testId={props.testId ?? "settings-window-close"}
      onClick={props.onClose}
    >
      <ShellIcon name="close" size={16} color="var(--color-on-surface-variant)" />
    </M3IconButton>
  );
}
