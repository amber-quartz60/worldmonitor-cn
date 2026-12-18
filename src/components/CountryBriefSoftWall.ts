export interface CountryBriefSoftWallOptions {
  country: string;
  code: string;
  onRestoreFocus?: () => void;
  openClerkAuth?: (preferSignUp: boolean) => void;
  subscribeAuth?: (cb: (state: unknown) => void) => () => void;
  isDesktop?: boolean;
}

export interface CountryBriefSoftWallHandle {
  readonly element: HTMLElement;
  destroy(): void;
}

/**
 * Login-gated follow and sign-in prompts are intentionally removed in this
 * self-hosted build. Keep the factory as an empty host for compatibility.
 */
export function createCountryBriefSoftWall(
  _options: CountryBriefSoftWallOptions,
): CountryBriefSoftWallHandle {
  const host = document.createElement('div');
  host.className = 'cdp-soft-wall-host';
  return {
    element: host,
    destroy(): void {
      host.replaceChildren();
    },
  };
}
